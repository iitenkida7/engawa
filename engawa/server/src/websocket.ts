import type { ServerWebSocket, WebSocketHandler } from 'bun';
import { type EntryClaims, entryAuth, verifyEntryToken } from './entry';
import { createEventRecorderFromEnv, type EventRecorder } from './events';
import {
  clampPosition,
  computeProximityGroups,
  type GroupMember,
  generateSpawn,
  isAllowedReaction,
  isSpawnClear,
  isValidCamReceipt,
  isValidStreamMetaKind,
  normalizeAnnotation,
  normalizeBool,
  normalizeBusyReason,
  normalizeClientId,
  normalizeName,
  normalizeOccludedIds,
  normalizePlayerStatus,
  normalizeResumeToken,
  normalizeSfuPromoteAt,
  normalizeSfuTracks,
  normalizeStreamId,
  normalizeTranscriptAt,
  normalizeTranscriptText,
  normalizeVelocity,
  normalizeWorkspace,
  PROXIMITY_DISCONNECT_RADIUS,
  PROXIMITY_STILL_MS,
  type ProximityGroup,
  parseGroupMembers,
  sanitizeAvatarImage,
  sanitizeOutfit,
  sfuLatchSeeds,
  verifyAccessPassword,
} from './logic';
import { type MapWorld, OFFICE_WORLD } from './map';
import { setting, settingsEnv } from './settings';
import { isSfuEnabled } from './sfu';
import type { ClientMessage, Player, ServerMessage, WsData } from './types';

// Minimum gap (ms) between proximity-group recomputes triggered by one socket's
// `move` messages. The client sends moves at ~20Hz, so a legitimate mover always
// clears this; it only caps a single connection that floods moves at wire speed
// (the O(n²) recompute is the expensive part). Position updates and player-moved
// relays are never throttled, so movement stays fully responsive and the group
// hysteresis tolerates the ≤33ms lag.
const GROUP_RECOMPUTE_MIN_INTERVAL_MS = 33;

// How long after a joined socket closes its leave stays un-finalized (issue
// #187): within this window a reconnect presenting the connection's resume
// token adopts the same userId/position/group, so peers never see a leave and
// live calls survive a signaling blip. Client-side dead-socket detection (the
// 12s heartbeat pong timeout) plus one reconnect round-trip fits inside it.
export const RESUME_GRACE_MS = 15_000;

// Per-workspace transient grouping state, memory-only, reset on restart
// (stateless invariant #2):
//  - prevSfuMemberSets: the previous tick's open-floor SFU member sets, so a
//    shrinking cluster keeps SFU (one-way latch).
//  - prevGroupMemberSets: the previous tick's group memberships (all groups), so
//    an open-floor edge survives out to the disconnect radius (hysteresis).
type GroupState = Map<string, { prevSfuMemberSets: string[][]; prevGroupMemberSets: string[][] }>;

function send(ws: ServerWebSocket<WsData>, msg: ServerMessage) {
  ws.send(JSON.stringify(msg));
}

function broadcast(
  clients: Map<string, ServerWebSocket<WsData>>,
  workspace: string,
  msg: ServerMessage,
  exceptUserId?: string,
) {
  const str = JSON.stringify(msg);
  for (const [id, c] of clients) {
    if (id === exceptUserId) continue;
    if (!c.data.joined) continue;
    if (c.data.workspace !== workspace) continue;
    c.send(str);
  }
}

// Tell a client that just got its welcome the current status (mute / camera /
// push-to-talk) of everyone already here. Status is only relayed on change, so
// without this a late joiner sees every existing peer as unmuted until they
// next toggle something. Same audience as the welcome's player list.
function sendKnownStatuses(
  ws: ServerWebSocket<WsData>,
  clients: Map<string, ServerWebSocket<WsData>>,
) {
  for (const [id, c] of clients) {
    if (id === ws.data.userId || !c.data.joined || c.data.away) continue;
    if (c.data.workspace !== ws.data.workspace || !c.data.lastStatus) continue;
    send(ws, { type: 'player-status', userId: id, ...c.data.lastStatus });
  }
}

function playerFromWs(ws: ServerWebSocket<WsData>): Player {
  return {
    userId: ws.data.userId,
    name: ws.data.name,
    x: ws.data.x,
    y: ws.data.y,
    outfit: ws.data.outfit,
    avatarImage: ws.data.avatarImage,
  };
}

// Recompute one workspace's proximity groups and notify every client whose
// group membership changed. Returns userId → group so callers can look up a
// member's current group. Both mesh and SFU groups are signaled via
// `group-update`: the server is the single source of truth for who is in a
// call, so a mesh client connects to every member of its connected component
// (not just peers inside its own radius). This is what makes a latecomer who
// joins the edge of an existing cluster reach everyone, exactly like a meeting
// room. A message is only sent when a client's (method + member set) actually
// changes, so volume stays bounded by real topology changes.
function broadcastGroups(
  clients: Map<string, ServerWebSocket<WsData>>,
  workspace: string,
  groupState: GroupState,
  nowMs: number,
  events: EventRecorder | null,
): Map<string, ProximityGroup> {
  const members: GroupMember[] = [];
  const wsClients: ServerWebSocket<WsData>[] = [];
  for (const c of clients.values()) {
    if (!c.data.joined || c.data.workspace !== workspace) continue;
    // Away clients are hidden from grouping (#220): no one connects to them.
    if (c.data.away) continue;
    members.push({
      userId: c.data.userId,
      x: c.data.x,
      y: c.data.y,
      zoneId: c.data.zoneId,
      seated: c.data.seated,
      moving: nowMs - c.data.lastMoveAt < PROXIMITY_STILL_MS,
      blocked: c.data.occluded,
    });
    wsClients.push(c);
  }

  const state = groupState.get(workspace) ?? { prevSfuMemberSets: [], prevGroupMemberSets: [] };
  const groups = computeProximityGroups(members, {
    sfuEnabled: isSfuEnabled(),
    prevSfuMemberSets: state.prevSfuMemberSets,
    prevGroupMemberSets: state.prevGroupMemberSets,
    disconnectRadius: PROXIMITY_DISCONNECT_RADIUS,
    // Open-floor cluster size that switches a group from mesh to SFU. Read from
    // env per recompute (like isSfuEnabled) rather than cached at module load,
    // so the setting is testable; unset keeps the default of 2, i.e. every
    // multi-person group uses the SFU.
    promoteAt: normalizeSfuPromoteAt(setting('SFU_PROMOTE_AT')),
  });

  const byUser = new Map<string, ProximityGroup>();
  for (const g of groups) for (const id of g.memberIds) byUser.set(id, g);

  if (events) {
    const zoneOf = new Map(members.map((m) => [m.userId, m.zoneId]));
    events.groupsChanged(
      workspace,
      groups.map((g) => ({
        memberIds: g.memberIds,
        method: g.method,
        zone: g.isMeeting ? (zoneOf.get(g.memberIds[0]) ?? null) : null,
      })),
    );
  }

  for (const c of wsClients) {
    const g = byUser.get(c.data.userId);
    if (!g) continue;
    // Signature of the group as last sent to this client. A mesh→sfu (or the
    // reverse), or any change in the member set, flips this and re-notifies.
    const key = `${g.method}:${g.memberIds.join(',')}`;
    if (c.data.groupKey === key) continue;
    c.data.groupKey = key;
    send(c, { type: 'group-update', method: g.method, members: g.memberIds });
    if (g.method !== 'sfu') {
      // Off the SFU: the client closes its session on this update, so the
      // directory it announced is dead. Kept, it was handed to the members of
      // the NEXT SFU group this client joined (before it had published there),
      // and every one of them tried, and kept retrying, to pull tracks that no
      // longer exist.
      c.data.sfuSessionId = null;
      c.data.sfuTracks = [];
    }
    if (g.method === 'sfu') {
      // Hand this client the current track directory of the group's other
      // already-published members so it can pull them. When a member (re)joins
      // the group every member's key changes, so the reverse direction — telling
      // existing members about the newcomer's tracks — is covered by their own
      // re-send here too.
      for (const other of wsClients) {
        if (other.data.userId === c.data.userId) continue;
        if (!g.memberIds.includes(other.data.userId)) continue;
        if (!other.data.sfuSessionId) continue;
        send(c, {
          type: 'sfu-peer-tracks',
          userId: other.data.userId,
          sessionId: other.data.sfuSessionId,
          tracks: other.data.sfuTracks,
        });
      }
    }
  }

  // Drop the transient state for a workspace once everyone has left, so
  // creating and abandoning many workspaces does not grow `groupState`
  // unbounded (invariant #2: signaling server holds no lasting state).
  if (wsClients.length === 0) {
    groupState.delete(workspace);
    return byUser;
  }

  state.prevSfuMemberSets = sfuLatchSeeds(groups);
  state.prevGroupMemberSets = groups.map((g) => g.memberIds);
  groupState.set(workspace, state);
  return byUser;
}

export function createWebSocketHandler(
  clients: Map<string, ServerWebSocket<WsData>>,
  // Explicit access password, for tests. Left undefined (as production does) it
  // is resolved per join from settings.ts, so a control plane can change it
  // without a restart — which matters because a restart drops every socket.
  accessPassword: string | undefined = undefined,
  // Unique per server process start. Sent in every `welcome`; the client reloads
  // when it sees a different id after reconnecting (see client reload.ts).
  bootId: string = 'dev',
  // Valid media tokens (see WsData.mediaToken). Shared with the HTTP layer
  // (index.ts) so /api/turn-credentials and /api/sfu/* can require one. Defaults
  // to a private set so unit tests need not pass it. Transient (invariant #2).
  mediaTokens: Set<string> = new Set(),
  // Injectable clock for the per-connection move throttle, so tests are
  // deterministic. Production uses Date.now.
  now: () => number = Date.now,
  // Leave-grace window (issue #187); injectable so tests don't wait 15s.
  leaveGraceMs: number = RESUME_GRACE_MS,
  // Outbound event webhook (docs/webhook.md); null when EVENT_WEBHOOK_URL is unset.
  events: EventRecorder | null = createEventRecorderFromEnv(settingsEnv()),
  // The running map's bounds and spawn area (index.ts loads it; see map.ts).
  world: MapWorld = OFFICE_WORLD,
): WebSocketHandler<WsData> {
  // Per-workspace SFU latch state. Lives for the handler's lifetime (one server
  // process); reset on restart, never persisted (invariant #2).
  const groupState: GroupState = new Map();

  // One pending regroup per connection, fired just after its still window ends
  // (PROXIMITY_STILL_MS), so two people who both stopped actually get connected.
  // Restarted on every position change; short-lived and memory-only.
  const stillTimers = new Map<string, ReturnType<typeof setTimeout>>();
  function scheduleStillRegroup(ws: ServerWebSocket<WsData>) {
    const userId = ws.data.userId;
    const prev = stillTimers.get(userId);
    if (prev) clearTimeout(prev);
    stillTimers.set(
      userId,
      setTimeout(() => {
        stillTimers.delete(userId);
        // Gone or replaced meanwhile: nothing to regroup around.
        if (clients.get(userId) !== ws || !ws.data.joined || ws.data.away) return;
        broadcastGroups(clients, ws.data.workspace, groupState, now(), events);
      }, PROXIMITY_STILL_MS + 20),
    );
  }

  // Leaves awaiting finalization, keyed by resume token (issue #187). The
  // closed socket stays in `clients` (holding its position/group presence)
  // until the timer fires; a resume cancels the timer and adopts the identity.
  // Memory-only and self-cleaning — expired entries finalize themselves.
  const pendingLeave = new Map<string, { userId: string; timer: ReturnType<typeof setTimeout> }>();

  // The previous connection a resume token refers to: a socket waiting out its
  // leave grace, or — when the server never noticed the drop (half-open) — the
  // still-registered live socket carrying that token. Returns null for unknown
  // tokens, and never matches `exclude` (the socket trying to resume).
  function findResumable(
    token: string,
    exclude: ServerWebSocket<WsData>,
  ): ServerWebSocket<WsData> | null {
    const pending = pendingLeave.get(token);
    if (pending) {
      const ws = clients.get(pending.userId);
      if (ws && ws !== exclude && ws.data.resumeToken === token) return ws;
      return null;
    }
    for (const c of clients.values()) {
      if (c !== exclude && c.data.joined && c.data.resumeToken === token) return c;
    }
    return null;
  }

  // Finalize a leave: forget the connection, invalidate its media token, and
  // tell the workspace. Runs when the grace timer fires without a resume.
  function finalizeLeave(token: string, ws: ServerWebSocket<WsData>) {
    pendingLeave.delete(token);
    if (clients.get(ws.data.userId) !== ws) return; // resumed / replaced meanwhile
    if (ws.data.mediaToken) {
      mediaTokens.delete(ws.data.mediaToken);
      ws.data.mediaToken = null;
    }
    clients.delete(ws.data.userId);
    events?.presenceEnded(ws.data.userId);
    broadcast(clients, ws.data.workspace, { type: 'player-left', userId: ws.data.userId });
    broadcastGroups(clients, ws.data.workspace, groupState, now(), events);
    console.log(`[ws] leave finalized ${ws.data.userId} (clients=${clients.size})`);
  }

  // A newer tab of the same browser joined: tell the old connection why, then
  // drop it right away (no leave grace — it must not be resumed, and peers see
  // an ordinary leave). Also covers an old tab already waiting out its grace.
  function evictReplacedTab(old: ServerWebSocket<WsData>) {
    const token = old.data.resumeToken;
    const pending = token ? pendingLeave.get(token) : undefined;
    if (token && pending) {
      clearTimeout(pending.timer);
      pendingLeave.delete(token);
    }
    old.data.resumeToken = null;
    if (old.data.mediaToken) {
      mediaTokens.delete(old.data.mediaToken);
      old.data.mediaToken = null;
    }
    // Remove from the map first so its close handler takes the stale path.
    clients.delete(old.data.userId);
    events?.presenceEnded(old.data.userId);
    broadcast(clients, old.data.workspace, { type: 'player-left', userId: old.data.userId });
    send(old, { type: 'replaced-by-new-tab' });
    try {
      old.close(4003, 'replaced by a new tab');
    } catch {
      /* already closed */
    }
    console.log(`[ws] replaced ${old.data.userId} by a new tab`);
  }

  return {
    // Dead-peer detection (issue #183). Explicit rather than Bun's defaults so
    // ghost avatars from silently-dead clients are bounded: the client heartbeats
    // every 5s, so 30s of silence (protocol pings unanswered, no messages) means
    // the peer is gone and the close handler should run.
    idleTimeout: 30,
    sendPings: true,

    open(ws) {
      clients.set(ws.data.userId, ws);
      console.log(`[ws] open ${ws.data.userId} (clients=${clients.size})`);
    },

    message(ws, raw) {
      let msg: ClientMessage;
      try {
        msg = JSON.parse(typeof raw === 'string' ? raw : raw.toString());
      } catch {
        return;
      }
      // JSON.parse succeeds for `null`, `123`, `"x"` etc.; the switch below would
      // then throw on property access. Require an object with a string `type`.
      if (typeof msg !== 'object' || msg === null || typeof msg.type !== 'string') return;

      switch (msg.type) {
        case 'ping': {
          // Heartbeat (issue #183). Answered pre-join too: the client's dead-
          // socket detection must work while the join handshake is in flight.
          send(ws, { type: 'pong' });
          break;
        }

        case 'join': {
          // One socket joins exactly once (the client sends join once per
          // connection; a reconnect uses a fresh socket). Without this guard a
          // non-standard client could re-join with a different workspace, leaving
          // ghost avatars in the old one and leaking per-workspace group state.
          if (ws.data.joined) return;

          const workspace = normalizeWorkspace(msg.workspace);
          // The entry gate. Exactly one of the two is in force (entry.ts):
          //  - `token`: a control plane decides who may enter and signs a ticket
          //    saying so. The password is not consulted at all in this mode.
          //  - `password` (the default, and what a self-hosted office does): the
          //    single shared ACCESS_PASSWORD, unchanged.
          // Either way this is the authoritative check — the pre-join HTTP
          // endpoints are only there so the browser can show the right screen.
          const entry = entryAuth();
          let entryClaims: EntryClaims | null = null;
          if (entry.mode === 'token') {
            const verdict = verifyEntryToken(msg.entryToken, entry.secret, now());
            if (!verdict.ok) {
              // The reason stays here: the browser is told to go get a new
              // ticket, and which of "expired" or "forged" it was is not its
              // business. Nothing about the ticket or the key is logged.
              console.warn(`[ws] entry ticket rejected (${verdict.reason})`);
              send(ws, { type: 'auth-error', message: '入室券が無効です' });
              ws.close(4001, 'auth failed');
              return;
            }
            entryClaims = verdict.claims;
          } else if (
            !verifyAccessPassword(msg.password, accessPassword ?? setting('ACCESS_PASSWORD'))
          ) {
            send(ws, { type: 'auth-error', message: 'パスワードが正しくありません' });
            ws.close(4001, 'auth failed');
            return;
          }

          // In entry-token mode the display name is the control plane's, not the
          // client's: it is covered by the signature, so it cannot be spoofed —
          // which is what makes a transcript or a recording a record of who was
          // actually in the room.
          const entryName = entryClaims ? normalizeName(entryClaims.name) : null;

          // Session resume (issue #187): a valid token identifying a connection
          // in its leave-grace window (or a half-open predecessor the server
          // hasn't noticed dying) adopts that identity — same userId, position,
          // group — so peers never see a leave/join and live calls survive.
          ws.data.clientId = normalizeClientId(msg.clientId);
          const resumeToken = normalizeResumeToken(msg.resumeToken);
          const prev = resumeToken ? findResumable(resumeToken, ws) : null;
          if (resumeToken && prev) {
            const pending = pendingLeave.get(resumeToken);
            if (pending) {
              clearTimeout(pending.timer);
              pendingLeave.delete(resumeToken);
            }
            // The predecessor's tokens die with it.
            if (prev.data.mediaToken) {
              mediaTokens.delete(prev.data.mediaToken);
              prev.data.mediaToken = null;
            }
            prev.data.resumeToken = null;
            // Drop the fresh id minted at upgrade and adopt the previous one.
            // The map is re-pointed at the NEW socket BEFORE the half-open
            // predecessor is closed: Bun runs the close handler synchronously
            // inside close(), and if the map still held `prev` at that moment
            // the handler would take the immediate-leave branch and broadcast a
            // spurious player-left for the identity we are resuming.
            clients.delete(ws.data.userId);
            ws.data.userId = prev.data.userId;
            ws.data.name = entryName ?? prev.data.name;
            ws.data.workspace = prev.data.workspace;
            ws.data.x = prev.data.x;
            ws.data.y = prev.data.y;
            ws.data.zoneId = prev.data.zoneId;
            ws.data.seated = prev.data.seated;
            ws.data.outfit = sanitizeOutfit(msg.outfit);
            ws.data.avatarImage = sanitizeAvatarImage(msg.avatarImage);
            // groupKey stays null (not prev's): the topology may match, but the
            // client missed everything relayed during the outage (group-updates,
            // sfu-peer-tracks). A null key makes broadcastGroups below treat the
            // group as changed and re-send both, resyncing the client.
            ws.data.sfuSessionId = prev.data.sfuSessionId;
            ws.data.sfuTracks = prev.data.sfuTracks;
            ws.data.joined = true;
            clients.set(ws.data.userId, ws);
            try {
              prev.close(4002, 'resumed by a new connection');
            } catch {
              /* already closed */
            }

            const mediaToken = crypto.randomUUID();
            ws.data.mediaToken = mediaToken;
            mediaTokens.add(mediaToken);
            // Single-use: rotate the resume token on every welcome.
            ws.data.resumeToken = crypto.randomUUID();

            const others: Player[] = [];
            for (const [id, c] of clients) {
              if (id === ws.data.userId || !c.data.joined || c.data.away) continue;
              if (c.data.workspace !== ws.data.workspace) continue;
              others.push(playerFromWs(c));
            }
            send(ws, {
              type: 'welcome',
              self: playerFromWs(ws),
              players: others,
              bootId,
              sfuEnabled: isSfuEnabled(),
              token: mediaToken,
              resumeToken: ws.data.resumeToken,
              resumed: true,
            });
            sendKnownStatuses(ws, clients);
            // No player-joined broadcast — peers never saw us leave. Groups are
            // recomputed in case topology changed during the gap.
            broadcastGroups(clients, ws.data.workspace, groupState, now(), events);
            console.log(`[ws] resumed ${ws.data.userId} as "${ws.data.name}"`);
            break;
          }

          // Same browser, another tab (fresh join, same clientId): the newest
          // tab wins. A resume above is the same tab reconnecting, so it never
          // gets here. Different clientIds (other people / devices) are untouched.
          if (ws.data.clientId) {
            for (const c of [...clients.values()]) {
              if (c === ws || !c.data.joined || c.data.workspace !== workspace) continue;
              if (c.data.clientId === ws.data.clientId) evictReplacedTab(c);
            }
          }

          ws.data.name = entryName ?? normalizeName(msg.name);
          ws.data.workspace = workspace;
          ws.data.outfit = sanitizeOutfit(msg.outfit);
          ws.data.avatarImage = sanitizeAvatarImage(msg.avatarImage);
          // Spawn in the map's spawn area (the office's center aisle), and
          // clear of people already here so logging in doesn't land you in a
          // stranger's call (nor fire their enter chime).
          const occupied: { x: number; y: number }[] = [];
          for (const c of clients.values()) {
            if (c.data.userId === ws.data.userId) continue;
            if (!c.data.joined || c.data.workspace !== workspace || c.data.away) continue;
            occupied.push({ x: c.data.x, y: c.data.y });
          }
          // Prefer the client's saved last position ("your usual spot") when it's
          // still clear of everyone; otherwise fall back to the normal spawn.
          let spawn: { x: number; y: number } | null = null;
          if (msg.spawn && Number.isFinite(msg.spawn.x) && Number.isFinite(msg.spawn.y)) {
            const preferred = clampPosition(msg.spawn.x, msg.spawn.y, world.width, world.height);
            if (isSpawnClear(preferred, occupied)) spawn = preferred;
          }
          if (!spawn) spawn = generateSpawn(world.spawn, Math.random, occupied);
          ws.data.x = spawn.x;
          ws.data.y = spawn.y;
          ws.data.joined = true;
          // Mint the short-lived media token now that auth passed, register it as
          // valid, and hand it to the client in `welcome`. It gates the billable
          // Cloudflare HTTP endpoints to live joined sessions; dropped when the
          // leave finalizes. The resume token pairs with it (issue #187).
          const mediaToken = crypto.randomUUID();
          ws.data.mediaToken = mediaToken;
          mediaTokens.add(mediaToken);
          ws.data.resumeToken = crypto.randomUUID();

          const existing: Player[] = [];
          for (const [id, c] of clients) {
            if (id === ws.data.userId) continue;
            if (!c.data.joined || c.data.away) continue;
            if (c.data.workspace !== ws.data.workspace) continue;
            existing.push(playerFromWs(c));
          }

          send(ws, {
            type: 'welcome',
            self: playerFromWs(ws),
            players: existing,
            bootId,
            sfuEnabled: isSfuEnabled(),
            token: mediaToken,
            resumeToken: ws.data.resumeToken,
          });
          sendKnownStatuses(ws, clients);

          broadcast(
            clients,
            ws.data.workspace,
            { type: 'player-joined', player: playerFromWs(ws) },
            ws.data.userId,
          );
          events?.presenceStarted(ws.data.userId, ws.data.name);
          broadcastGroups(clients, ws.data.workspace, groupState, now(), events);
          console.log(`[ws] joined ${ws.data.userId} as "${ws.data.name}"`);
          break;
        }

        case 'status': {
          if (!ws.data.joined) return;
          const status = normalizePlayerStatus(msg.status);
          const nowAway = status === 'away';
          const wasAway = ws.data.away;

          // Away toggles visibility (#220): going away is broadcast as a leave so
          // peers drop our tile and call; returning is a fresh join. We stay
          // connected and keep receiving the whole time (joined is untouched).
          if (nowAway && !wasAway) {
            ws.data.away = true;
            // Going away closes the client's SFU session (see broadcastGroups).
            ws.data.sfuSessionId = null;
            ws.data.sfuTracks = [];
            // Except the sender: they stay connected and must keep their own
            // avatar — only peers drop them from view (#220).
            broadcast(
              clients,
              ws.data.workspace,
              { type: 'player-left', userId: ws.data.userId },
              ws.data.userId,
            );
            broadcastGroups(clients, ws.data.workspace, groupState, now(), events);
            break;
          }
          if (!nowAway && wasAway) {
            ws.data.away = false;
            broadcast(
              clients,
              ws.data.workspace,
              { type: 'player-joined', player: playerFromWs(ws) },
              ws.data.userId,
            );
          }

          ws.data.lastStatus = {
            status,
            isMuted: normalizeBool(msg.isMuted),
            isVideoOn: normalizeBool(msg.isVideoOn),
            ptt: normalizeBool(msg.ptt),
          };
          broadcast(
            clients,
            ws.data.workspace,
            { type: 'player-status', userId: ws.data.userId, ...ws.data.lastStatus },
            ws.data.userId,
          );
          if (!nowAway && wasAway)
            broadcastGroups(clients, ws.data.workspace, groupState, now(), events);
          break;
        }

        case 'outfit-update': {
          if (!ws.data.joined) return;
          // Sanitize then relay to the workspace (peers re-render; the sender
          // updated its own avatar locally). Server keeps it only in transient
          // ws.data so a reconnecting peer's join re-announces it (invariant #2).
          const outfit = sanitizeOutfit(msg.outfit);
          ws.data.outfit = outfit;
          broadcast(
            clients,
            ws.data.workspace,
            { type: 'outfit-update', userId: ws.data.userId, outfit },
            ws.data.userId,
          );
          break;
        }

        case 'avatar-image-update': {
          if (!ws.data.joined) return;
          // Same pattern as outfit-update: size-cap then relay, keep only in
          // transient ws.data (invariant #2). null clears the picture.
          const avatarImage = sanitizeAvatarImage(msg.avatarImage);
          ws.data.avatarImage = avatarImage;
          broadcast(
            clients,
            ws.data.workspace,
            { type: 'avatar-image-update', userId: ws.data.userId, avatarImage },
            ws.data.userId,
          );
          break;
        }

        case 'move': {
          if (!ws.data.joined) return;
          const { x, y } = clampPosition(msg.x, msg.y, world.width, world.height);
          const vx = normalizeVelocity(msg.vx);
          const vy = normalizeVelocity(msg.vy);
          const moved = x !== ws.data.x || y !== ws.data.y;
          ws.data.x = x;
          ws.data.y = y;
          if (moved) ws.data.lastMoveAt = now();
          ws.data.zoneId = msg.zoneId ?? null;
          ws.data.seated = msg.seated ?? false;
          // Away clients are invisible (#220): keep their position current for
          // when they return, but don't relay movement or regroup around them.
          if (ws.data.away) break;
          broadcast(
            clients,
            ws.data.workspace,
            { type: 'player-moved', userId: ws.data.userId, x, y, vx, vy },
            ws.data.userId,
          );
          // Throttle only the expensive O(n²) group recompute per connection; the
          // position update and player-moved relay above always run so movement
          // stays responsive. The group hysteresis absorbs the ≤33ms lag.
          const t = now();
          if (t - ws.data.lastGroupAt >= GROUP_RECOMPUTE_MIN_INTERVAL_MS) {
            ws.data.lastGroupAt = t;
            broadcastGroups(clients, ws.data.workspace, groupState, now(), events);
          }
          // Standing still forms a conversation, but no further `move` arrives
          // once someone stops — so regroup right after the still window ends.
          if (moved) scheduleStillRegroup(ws);
          break;
        }

        case 'signal': {
          if (!ws.data.joined) return;
          const target = clients.get(msg.to);
          // Same-workspace guard (mirrors knock): signaling must not cross the
          // workspace isolation boundary to a userId learned elsewhere.
          if (!target?.data.joined || target.data.workspace !== ws.data.workspace) return;
          send(target, {
            type: 'signal',
            from: ws.data.userId,
            data: msg.data,
          });
          break;
        }

        case 'rtc-restart': {
          if (!ws.data.joined) return;
          // Same-workspace 1:1 relay, mirroring signal: a mesh-recovery nudge
          // must not cross the workspace boundary either (issue #184).
          const target = clients.get(msg.to);
          if (!target?.data.joined || target.data.workspace !== ws.data.workspace) return;
          send(target, { type: 'rtc-restart', from: ws.data.userId });
          break;
        }

        case 'cam-receipt': {
          if (!ws.data.joined) return;
          const target = clients.get(msg.to);
          if (!target?.data.joined || target.data.workspace !== ws.data.workspace) return;
          if (!isValidCamReceipt(msg.receipt)) return;
          send(target, { type: 'cam-receipt', from: ws.data.userId, receipt: msg.receipt });
          break;
        }

        case 'stream-meta': {
          if (!ws.data.joined) return;
          const target = clients.get(msg.to);
          if (!target?.data.joined || target.data.workspace !== ws.data.workspace) return;
          // Validate the relayed fields (the server forwards them verbatim): an
          // unknown kind or an oversized/empty streamId is dropped rather than
          // propagated to the peer.
          if (!isValidStreamMetaKind(msg.kind)) return;
          const streamId = normalizeStreamId(msg.streamId);
          if (streamId === null) return;
          send(target, {
            type: 'stream-meta',
            from: ws.data.userId,
            streamId,
            kind: msg.kind,
          });
          break;
        }

        case 'reaction': {
          if (!ws.data.joined) return;
          // Whitelist-validate so a client can't broadcast arbitrary text. The
          // reaction goes to the whole workspace including the sender, so their
          // own avatar shows the bubble too (no separate local echo needed).
          if (!isAllowedReaction(msg.emoji)) return;
          broadcast(clients, ws.data.workspace, {
            type: 'reaction',
            userId: ws.data.userId,
            emoji: msg.emoji,
          });
          break;
        }

        case 'annotate': {
          if (!ws.data.joined) return;
          const a = normalizeAnnotation(msg);
          if (!a) return;
          // Only to the sender's own call, like the transcript: what is drawn on a
          // share belongs to the people watching it, not the whole floor. The
          // sender draws its own marks locally, so it is not echoed.
          const members = parseGroupMembers(ws.data.groupKey);
          if (members.length === 0) return;
          for (const c of clients.values()) {
            if (c.data.userId === ws.data.userId) continue;
            if (!c.data.joined || c.data.workspace !== ws.data.workspace) continue;
            if (!members.includes(c.data.userId)) continue;
            send(c, { type: 'annotate', from: ws.data.userId, ...a });
          }
          break;
        }

        case 'occluded': {
          if (!ws.data.joined) return;
          const ids = normalizeOccludedIds(msg.ids);
          // Only a change matters; the client already de-duplicates, but a repeat
          // must not trigger another O(n²) regroup.
          const prev = ws.data.occluded;
          if (ids.length === prev.length && ids.every((id, i) => id === prev[i])) break;
          ws.data.occluded = ids;
          if (!ws.data.away) {
            broadcastGroups(clients, ws.data.workspace, groupState, now(), events);
          }
          break;
        }

        case 'speaking': {
          if (!ws.data.joined) return;
          // Broadcast to the whole workspace so even people out of this client's
          // call can show a speech bubble over them on the map.
          broadcast(
            clients,
            ws.data.workspace,
            { type: 'player-speaking', userId: ws.data.userId, speaking: !!msg.speaking },
            ws.data.userId,
          );
          break;
        }

        case 'recording': {
          if (!ws.data.joined) return;
          // Tell the rest of the workspace; the client only surfaces it for peers
          // currently in its call (privacy: everyone being recorded is notified).
          broadcast(
            clients,
            ws.data.workspace,
            {
              type: 'player-recording',
              userId: ws.data.userId,
              name: ws.data.name,
              recording: !!msg.recording,
            },
            ws.data.userId,
          );
          break;
        }

        case 'knock': {
          if (!ws.data.joined) return;
          const target = clients.get(msg.to);
          if (!target?.data.joined || target.data.workspace !== ws.data.workspace) return;
          send(target, { type: 'knock', from: ws.data.userId, name: ws.data.name });
          break;
        }

        case 'knock-reply': {
          if (!ws.data.joined) return;
          const target = clients.get(msg.to);
          if (!target?.data.joined || target.data.workspace !== ws.data.workspace) return;
          send(target, {
            type: 'knock-reply',
            from: ws.data.userId,
            name: ws.data.name,
            accept: !!msg.accept,
            // Only a decline carries a reason; unknown values are dropped.
            ...(msg.accept ? {} : { reason: normalizeBusyReason(msg.reason) }),
          });
          break;
        }

        case 'transcript': {
          if (!ws.data.joined) return;
          const text = normalizeTranscriptText(msg.text);
          if (!text) return;
          // Relayed only to the sender's own call, never the whole workspace:
          // what was said belongs to that conversation, not the floor.
          const members = parseGroupMembers(ws.data.groupKey);
          if (members.length === 0) return;
          // The line is about `speakerId`, which is usually a peer — one client
          // transcribes the whole group. Fall back to the sender for a line
          // about someone who is no longer connected.
          const speakerId = typeof msg.speakerId === 'string' ? msg.speakerId : ws.data.userId;
          const speakerName = clients.get(speakerId)?.data.name ?? '';
          const at = normalizeTranscriptAt(msg.at, now());
          for (const c of clients.values()) {
            if (c.data.userId === ws.data.userId) continue;
            if (!c.data.joined || c.data.workspace !== ws.data.workspace) continue;
            if (!members.includes(c.data.userId)) continue;
            send(c, { type: 'transcript', speakerId, speakerName, text, at });
          }
          break;
        }

        case 'transcribing': {
          if (!ws.data.joined) return;
          // Same privacy notice as `recording`: everyone whose voice may be sent
          // to a transcription service is told, and the client surfaces it only
          // for peers actually in its call.
          broadcast(
            clients,
            ws.data.workspace,
            {
              type: 'player-transcribing',
              userId: ws.data.userId,
              name: ws.data.name,
              transcribing: !!msg.transcribing,
            },
            ws.data.userId,
          );
          break;
        }

        case 'sfu-publish': {
          if (!ws.data.joined) return;
          // Reject a malformed session id (it is forwarded to Cloudflare via
          // peers' pulls). We can't fully prove ownership — sessions are created
          // over the HTTP proxy, which isn't tied to this socket — but the peer
          // userId in the relayed directory is set by us, so a client can only
          // ever mis-announce its OWN tracks, never impersonate another user.
          if (typeof msg.sessionId !== 'string' || !/^[A-Za-z0-9_-]+$/.test(msg.sessionId)) return;
          // Validate the announced track directory (drop malformed/oversized
          // entries) before recording or relaying it — the server forwards it
          // verbatim to group peers.
          const tracks = normalizeSfuTracks(msg.tracks);
          // Record this client's published directory and relay it to the current
          // SFU group's members. A publish does not change membership, so we do
          // not recompute groups — the members are read straight off the last
          // group signature sent to this client (groupKey = "sfu:id1,id2,...").
          ws.data.sfuSessionId = msg.sessionId;
          ws.data.sfuTracks = tracks;
          if (ws.data.groupKey?.startsWith('sfu:')) {
            const members = ws.data.groupKey.slice('sfu:'.length).split(',');
            for (const c of clients.values()) {
              if (c.data.userId === ws.data.userId) continue;
              if (!c.data.joined || c.data.workspace !== ws.data.workspace) continue;
              if (!members.includes(c.data.userId)) continue;
              send(c, {
                type: 'sfu-peer-tracks',
                userId: ws.data.userId,
                sessionId: msg.sessionId,
                tracks,
              });
            }
          }
          break;
        }
      }
    },

    close(ws, code) {
      // Identity check: a resume/reconnect may have already replaced this entry
      // in the map. A stale close must not evict the live connection — it only
      // cleans up its own media token (normally already invalidated on resume).
      const isCurrent = clients.get(ws.data.userId) === ws;
      if (!isCurrent) {
        if (ws.data.mediaToken) {
          mediaTokens.delete(ws.data.mediaToken);
          ws.data.mediaToken = null;
        }
        console.log(`[ws] close (stale) ${ws.data.userId} (clients=${clients.size})`);
        return;
      }
      // Leave grace (issue #187): a joined connection's presence — map entry,
      // position, group membership, media token — survives for leaveGraceMs so
      // a resume can adopt it without peers ever seeing a leave. The socket is
      // dead, so broadcasts to it silently no-op until then.
      //
      // Only for ABNORMAL closes, though: 1000/1001 mean the user deliberately
      // left (tab close, page reload — and a reload starts with a fresh memory-
      // only resume token, so nothing ever resumes the old identity). Granting
      // those the grace kept a ghost avatar around for 15s and made every
      // reload show a duplicate. The client's own heartbeat force-close uses a
      // private 4xxx code precisely so it keeps the grace when its close frame
      // happens to reach us.
      const deliberateLeave = code === 1000 || code === 1001;
      if (ws.data.joined && ws.data.resumeToken && !deliberateLeave) {
        const token = ws.data.resumeToken;
        const timer = setTimeout(() => finalizeLeave(token, ws), leaveGraceMs);
        pendingLeave.set(token, { userId: ws.data.userId, timer });
        console.log(`[ws] close ${ws.data.userId} (leave grace ${leaveGraceMs}ms)`);
        return;
      }
      // Never joined (or no resume token): clean up immediately, as before.
      if (ws.data.mediaToken) {
        mediaTokens.delete(ws.data.mediaToken);
        ws.data.mediaToken = null;
      }
      clients.delete(ws.data.userId);
      if (ws.data.joined) {
        events?.presenceEnded(ws.data.userId);
        broadcast(clients, ws.data.workspace, { type: 'player-left', userId: ws.data.userId });
        broadcastGroups(clients, ws.data.workspace, groupState, now(), events);
      }
      console.log(`[ws] close ${ws.data.userId} (clients=${clients.size})`);
    },
  };
}
