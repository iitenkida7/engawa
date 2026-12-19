// Pure, side-effect-free logic extracted from the WS handler so it can be
// unit-tested in isolation. Behaviour must stay identical to the inline code
// that previously lived in websocket.ts.

import type {
  BusyReason,
  CamReceipt,
  GroupMethod,
  Outfit,
  PlayerStatus,
  SfuTrack,
  StreamKind,
} from './types';

/** A pixel rect (map coordinates). */
export type PixelRect = { x: number; y: number; w: number; h: number };

/**
 * Whether an access password is configured (a non-empty ACCESS_PASSWORD). When
 * false the space is open and no password is ever requested.
 */
export function isPasswordRequired(configured: string | undefined): boolean {
  return typeof configured === 'string' && configured.length > 0;
}

/**
 * Validate the single access password. Returns true when access is allowed:
 * - no password is configured (open space), or
 * - the supplied password exactly matches the configured one.
 */
export function verifyAccessPassword(
  input: string | undefined,
  configured: string | undefined,
): boolean {
  if (!isPasswordRequired(configured)) return true;
  return input === configured;
}

/**
 * Validate the preset reason on a declined knock. Accepts `unknown` because it
 * comes straight off the wire; anything outside the whitelist is dropped
 * (undefined), so the receiver falls back to the plain "tied up" message.
 */
export function normalizeBusyReason(reason: unknown): BusyReason | undefined {
  return reason === 'wait5' || reason === 'wait10' || reason === 'later' ? reason : undefined;
}

/**
 * Normalize a workspace name: default fallback and length cap. Accepts `unknown`
 * so a non-string wire value (e.g. `{"type":"join","workspace":{}}`) can't throw
 * on `.slice` inside the join handler — it falls back to 'default' like every
 * other normalizer in this module.
 */
export function normalizeWorkspace(workspace: unknown): string {
  return (typeof workspace === 'string' && workspace ? workspace : 'default').slice(0, 64);
}

/**
 * Normalize a player name: default fallback and length cap. Accepts `unknown` for
 * the same reason as normalizeWorkspace — a numeric/object `name` on the wire must
 * degrade to 'anon', not crash the handler.
 */
export function normalizeName(name: unknown): string {
  return (typeof name === 'string' && name ? name : 'anon').slice(0, 24);
}

/**
 * Valid player statuses. Mirrors PlayerStatus in types.ts. Used to enum-check
 * an incoming status so a malformed value can't propagate to peers.
 */
export const PLAYER_STATUSES = ['online', 'away'] as const;

/**
 * Normalize an incoming player status: keep it only when it's one of the known
 * enum values, otherwise fall back to 'online'. Guards against arbitrary strings
 * (or non-strings) reaching peers as a status. The retired 'busy' status from
 * older clients also lands on 'online'.
 */
export function normalizePlayerStatus(raw: unknown): PlayerStatus {
  return typeof raw === 'string' && (PLAYER_STATUSES as readonly string[]).includes(raw)
    ? (raw as PlayerStatus)
    : 'online';
}

/**
 * Coerce an incoming flag (isMuted / isVideoOn) to a strict boolean. Only a
 * literal `true` is truthy; everything else (undefined, 1, 'true', null) is
 * false, so peers always receive a clean boolean.
 */
export function normalizeBool(raw: unknown): boolean {
  return raw === true;
}

/**
 * Max absolute velocity (px/s) accepted on a move. A generous bound — well above
 * any legitimate movement speed (PLAYER_SPEED 210 × click-move multiplier 3) —
 * that still rejects Infinity and absurd magnitudes.
 */
export const MAX_VELOCITY = 2000;

/**
 * Normalize a reported velocity component: a finite number clamped to
 * ±MAX_VELOCITY. Non-finite input (NaN / Infinity) collapses to 0. Stricter than
 * the prior `Number(v) || 0`, which let Infinity and huge values pass through.
 */
export function normalizeVelocity(raw: unknown): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return 0;
  return Math.max(-MAX_VELOCITY, Math.min(MAX_VELOCITY, n));
}

/** Max length (chars) of a single SFU trackName. Cloudflare track ids are short. */
export const SFU_TRACK_NAME_MAX_LENGTH = 128;

/** Max number of tracks one client may announce (mic/cam/screen → 3, plus slack). */
export const SFU_MAX_TRACKS = 8;

/**
 * Validate an incoming SFU track directory (`sfu-publish`). Keeps only
 * well-formed entries — `kind` is a known StreamKind and `trackName` is a
 * non-empty string within the length cap — and bounds the total count. The
 * server relays this directory verbatim to group peers, so malformed or
 * oversized entries are dropped here before they propagate.
 */
export function normalizeSfuTracks(raw: unknown): SfuTrack[] {
  if (!Array.isArray(raw)) return [];
  const out: SfuTrack[] = [];
  for (const t of raw) {
    if (!t || typeof t !== 'object') continue;
    const { kind, trackName } = t as { kind?: unknown; trackName?: unknown };
    if (kind !== 'mic' && kind !== 'cam' && kind !== 'screen') continue;
    if (typeof trackName !== 'string' || trackName.length === 0) continue;
    if (trackName.length > SFU_TRACK_NAME_MAX_LENGTH) continue;
    out.push({ kind, trackName });
    if (out.length >= SFU_MAX_TRACKS) break;
  }
  return out;
}

/** Max length (chars) of a relayed `stream-meta` streamId. */
export const STREAM_ID_MAX_LENGTH = 128;

/**
 * True when `kind` is a valid `stream-meta` kind — a StreamKind or the 'removed'
 * sentinel. The server relays stream-meta verbatim to a peer, so an unknown kind
 * (or non-string) must be dropped here rather than propagated.
 */
export function isValidStreamMetaKind(kind: unknown): kind is StreamKind | 'removed' {
  return kind === 'mic' || kind === 'cam' || kind === 'screen' || kind === 'removed';
}

/** True for a known `cam-receipt` value; anything else is dropped, not relayed. */
export function isValidCamReceipt(receipt: unknown): receipt is CamReceipt {
  return receipt === 'seen' || receipt === 'missing' || receipt === 'unknown';
}

/**
 * Validate a relayed `stream-meta` streamId: a non-empty string within the length
 * cap, else null (the caller drops the message). Mirrors the normalize-everything
 * convention the rest of this module follows for relayed fields.
 */
export function normalizeStreamId(raw: unknown): string | null {
  return typeof raw === 'string' && raw.length > 0 && raw.length <= STREAM_ID_MAX_LENGTH
    ? raw
    : null;
}

/**
 * Validate a client-supplied session-resume token (issue #187). The server
 * mints them as UUIDs, so anything but a short token-safe string is rejected
 * before it is used as a Map key.
 */
export function normalizeResumeToken(raw: unknown): string | null {
  return typeof raw === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(raw) ? raw : null;
}

/**
 * Validate a client-supplied per-browser id (the client mints it with
 * crypto.randomUUID and keeps it in localStorage). Used only to spot a second
 * tab of the same browser joining, so anything but a short token-safe string
 * is treated as "no id" (no duplicate-tab handling).
 */
export function normalizeClientId(raw: unknown): string | null {
  return typeof raw === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(raw) ? raw : null;
}

/**
 * Allowed emoji reactions. The server validates against this list so a client
 * can only ever broadcast one of these (no arbitrary text). Must stay in sync
 * with the client's REACTION_EMOJIS in client/src/core/types.ts.
 */
export const REACTION_EMOJIS = ['👋', '👍', '❤️', '😂', '🎉', '🙏'] as const;

/** True when `emoji` is one of the whitelisted reaction emojis. */
export function isAllowedReaction(emoji: unknown): boolean {
  return typeof emoji === 'string' && (REACTION_EMOJIS as readonly string[]).includes(emoji);
}

/**
 * Upper bound on any avatar-outfit category index. The server doesn't know the
 * client's exact part counts (it stays decoupled from the asset set), so it only
 * bounds indices to a generous non-negative integer range; the client re-clamps
 * to its real per-category counts on receipt. Keeps a crafted message from
 * carrying absurd values to peers.
 */
export const OUTFIT_MAX_INDEX = 255;

/** The keys of an Outfit, in a fixed order. Mirrors the client's categories. */
export const OUTFIT_KEYS = [
  'sex',
  'skin',
  'hair',
  'hairColor',
  'top',
  'topColor',
  'bottom',
  'bottomColor',
  'shoes',
  'hat',
  'glasses',
] as const;

/** The default outfit, used before a client announces one (mirrors the client). */
export const DEFAULT_OUTFIT: Outfit = {
  sex: 0,
  skin: 0,
  hair: 1,
  hairColor: 0,
  top: 0,
  topColor: 4,
  bottom: 0,
  bottomColor: 2,
  shoes: 1,
  hat: 0,
  glasses: 0,
};

/** Clamp one outfit index to an integer in [0, OUTFIT_MAX_INDEX]; junk → 0. */
function sanitizeIndex(v: unknown): number {
  const n = Math.trunc(Number(v));
  if (!Number.isFinite(n) || n < 0) return 0;
  return n > OUTFIT_MAX_INDEX ? OUTFIT_MAX_INDEX : n;
}

/**
 * Validate an incoming avatar outfit: produce an object with exactly the known
 * category keys, each a bounded non-negative integer. Missing / non-object /
 * garbage input yields the default outfit. The server relays this to peers, so
 * sanitizing here keeps malformed indices from propagating.
 */
export function sanitizeOutfit(raw: unknown): Outfit {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_OUTFIT };
  const o = raw as Record<string, unknown>;
  return {
    sex: sanitizeIndex(o.sex),
    skin: sanitizeIndex(o.skin),
    hair: sanitizeIndex(o.hair),
    hairColor: sanitizeIndex(o.hairColor),
    top: sanitizeIndex(o.top),
    topColor: sanitizeIndex(o.topColor),
    bottom: sanitizeIndex(o.bottom),
    bottomColor: sanitizeIndex(o.bottomColor),
    shoes: sanitizeIndex(o.shoes),
    hat: sanitizeIndex(o.hat),
    glasses: sanitizeIndex(o.glasses),
  };
}

// Max length of a relayed profile-picture data URL. The client sends a 128px
// square compressed to well under this; the cap stops a client from pushing a
// huge payload the server would fan out to the whole room. ~64KB of base64 ≈ a
// 48KB image, far above a small square thumbnail needs.
export const MAX_AVATAR_IMAGE_LEN = 64 * 1024;

/**
 * Validate a relayed profile picture. Accepts only a reasonably small
 * `data:image/...` URL; anything else (wrong type, wrong scheme, too big)
 * becomes null, so a peer never renders an arbitrary/oversized payload. The
 * server treats the bytes as opaque — it never decodes the image.
 */
export function sanitizeAvatarImage(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  if (raw.length > MAX_AVATAR_IMAGE_LEN) return null;
  if (!raw.startsWith('data:image/')) return null;
  return raw;
}

/**
 * Clamp a coordinate pair into the map bounds (w×h px, from the map: map.ts
 * mapWorld). Non-finite inputs collapse to 0, matching the original
 * `Number(v) || 0` behaviour.
 */
export function clampPosition(
  x: number,
  y: number,
  w: number,
  h: number,
): { x: number; y: number } {
  return {
    x: Math.max(0, Math.min(w, Number(x) || 0)),
    y: Math.max(0, Math.min(h, Number(y) || 0)),
  };
}

/**
 * Generate a spawn position in the map's spawn area (map.ts mapWorld; the
 * office's is its center aisle, clear of walls/desks). The random source is
 * injectable so spawns can be made deterministic in tests.
 */
export function generateSpawn(
  area: PixelRect,
  rand: () => number = Math.random,
  // Positions of people already here. The spawn tries to land clear of everyone's
  // proximity bubble so logging in doesn't drop you into a stranger's call (and
  // doesn't fire their enter chime). Best-effort: in a packed aisle it returns the
  // roomiest candidate it found.
  occupied: { x: number; y: number }[] = [],
): { x: number; y: number } {
  // The client snaps this to the nearest walkable tile, so landing near a desk
  // is fine.
  const pick = () => ({ x: area.x + rand() * area.w, y: area.y + rand() * area.h });
  const minDist = (p: { x: number; y: number }) =>
    occupied.length === 0
      ? Number.POSITIVE_INFINITY
      : Math.min(...occupied.map((o) => Math.hypot(p.x - o.x, p.y - o.y)));

  let best = pick();
  let bestDist = minDist(best);
  // Already clear (or nobody here) → done.
  if (bestDist >= SPAWN_CLEARANCE) return best;
  // Otherwise sample a few more and keep the roomiest.
  for (let i = 0; i < 24; i++) {
    const cand = pick();
    const d = minDist(cand);
    if (d >= SPAWN_CLEARANCE) return cand;
    if (d > bestDist) {
      best = cand;
      bestDist = d;
    }
  }
  return best;
}

/**
 * Normalize an `iceServers` value into the array shape RTCPeerConnection
 * requires. Cloudflare's credentials endpoint returns a single object
 * ({ urls, username, credential }), but the browser rejects a non-array
 * `iceServers` ("must have a callable @@iterator property"), so a bare object
 * is wrapped in a one-element array. Arrays pass through unchanged; anything
 * else (null/undefined/primitive) yields an empty array.
 */
export function normalizeIceServers(iceServers: unknown): unknown[] {
  if (Array.isArray(iceServers)) return iceServers;
  if (iceServers && typeof iceServers === 'object') return [iceServers];
  return [];
}

// ─── Server-driven proximity grouping (SFU hybrid, issues #77/#78) ──────────
//
// The server is the single source of truth for which transport each proximity
// group uses. It computes connected components from positions + reported zone
// ids and assigns each group a method:
//   - meeting-room groups → always SFU (membership decides, distance ignored);
//   - open-floor clusters → mesh until they reach the promote threshold, then
//     they promote to SFU and *latch*: a cluster that shares any member with a
//     previous open-floor SFU group stays SFU even as it shrinks. A cluster that
//     fully disperses and reforms starts fresh as mesh. The threshold defaults
//     to 2 (every multi-person group is SFU) and is set by SFU_PROMOTE_AT.
// When SFU is disabled (no Cloudflare app configured) every group is mesh, so
// the pre-SFU behaviour is preserved exactly.

// Default open-floor cluster size at which a group promotes to SFU (one-way
// latch). 2 means every group with a peer in it takes the SFU path: one
// RTCPeerConnection per member has proven steadier in practice than a mesh,
// where each extra pair adds its own ICE negotiation that can fail on a single
// leg while the rest of the group connects fine.
// Override with the SFU_PROMOTE_AT env var (see normalizeSfuPromoteAt): 4 keeps
// 2-3 person chats on the direct P2P path, which has one hop less of latency
// and costs no SFU bandwidth — mesh stays affordable up to 3 because the
// client's CAM_THROTTLE_MIN_PEERS (rtc/cam-bitrate.ts) only starts degrading
// camera bitrate/fps/resolution at 3 peers, i.e. a 4-member cluster.
// Irrelevant when no Cloudflare app is configured: every group is then mesh.
export const SFU_PROMOTE_AT = 2;

/** Lower bound on the promote threshold: a solo group has no peer to talk to,
 * so promoting it would only open an idle SFU session. */
export const SFU_PROMOTE_AT_MIN = 2;

/** Upper bound on the promote threshold. Past this a mesh is never the right
 * transport anyway, so a larger configured value would be meaningless. */
export const SFU_PROMOTE_AT_MAX = 32;

/**
 * Normalize the SFU_PROMOTE_AT env value: an integer clamped to
 * [SFU_PROMOTE_AT_MIN, SFU_PROMOTE_AT_MAX]. Unset, empty or unparseable input
 * ('', 'four', NaN) falls back to the SFU_PROMOTE_AT default.
 */
export function normalizeSfuPromoteAt(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return SFU_PROMOTE_AT;
  const n = Number(raw);
  if (!Number.isFinite(n)) return SFU_PROMOTE_AT;
  return Math.max(SFU_PROMOTE_AT_MIN, Math.min(SFU_PROMOTE_AT_MAX, Math.round(n)));
}

// Connect radius (px) for the open-floor proximity graph. Mirrors the client's
// CONNECT_RADIUS so the server's grouping matches what users see on the map.
export const PROXIMITY_CONNECT_RADIUS = 120;
// Disconnect radius (px) for the open-floor proximity graph. Hysteresis is
// applied at the GROUP level (not per-pair): an edge survives out to this larger
// distance when the two members were in the same group last tick, so members
// near the boundary don't flap in and out of a group. New edges still only form
// at the connect radius. NOTE this is group-scoped, so it differs subtly from a
// per-pair rule — a pair that was only ever *transitively* connected (a chain
// A–B–C, never A–C directly) can keep an A–C edge out to this radius once they
// remain co-grouped. That is intentional under the "whole group meshes" model
// (a latecomer connects to every member, not just nearby ones).
export const PROXIMITY_DISCONNECT_RADIUS = 150;

// A member counts as "moving" until this long after their last position change.
// A NEW open-floor conversation only forms when both sides are still (not moving),
// so someone walking past a person who is working at their spot doesn't ring them
// or open a call; it starts once the walker actually stops nearby. Existing
// groups are unaffected (they follow the disconnect-radius hysteresis).
export const PROXIMITY_STILL_MS = 700;

// Clear of everyone's bubble = beyond the disconnect radius (+ a small margin).
export const SPAWN_CLEARANCE = PROXIMITY_DISCONNECT_RADIUS + 20;

// True when `p` is far enough from everyone already here to spawn without landing
// in a stranger's call. Used to decide whether to honour a returning user's saved
// position before falling back to the normal spawn.
export function isSpawnClear(
  p: { x: number; y: number },
  occupied: { x: number; y: number }[],
): boolean {
  return occupied.every((o) => Math.hypot(p.x - o.x, p.y - o.y) >= SPAWN_CLEARANCE);
}

// Proximity radii while seated at an open-office desk (#263 follow-up): a desk
// seat is a private one-person spot, so only the 8 adjacent tiles (diagonal ≈
// 71px) connect — never a passer-by two tiles away (orthogonal 100px). Applied
// when EITHER member is seated. Mirrors the client's SEAT_CONNECT_RADIUS.
export const SEAT_CONNECT_RADIUS = 80;
// Must stay BELOW two tiles orthogonally (100px) so a seat's bubble never
// persists past the adjacent ring: a person straight up/down/left two tiles away
// should drop, same as the diagonal already does (diagonal-2 ≈ 141px). Small
// hysteresis over the 80px connect radius (diagonal-1 ≈ 71px stays connected).
export const SEAT_DISCONNECT_RADIUS = 90;

export type GroupMember = {
  userId: string;
  x: number;
  y: number;
  // Meeting-room zone id, or null when standing on the open floor.
  zoneId: string | null;
  // On an open-office desk seat: privatises this member's proximity bubble.
  seated?: boolean;
  // Position changed within the last PROXIMITY_STILL_MS (see there). Only gates
  // forming a NEW open-floor edge.
  moving?: boolean;
  // userIds this member reports a wall between itself and. Either side's report
  // keeps the pair apart on the open floor, however close they stand.
  blocked?: readonly string[];
};

export type ProximityGroup = {
  // Deterministic id (sorted member ids joined). Used only to detect change;
  // SFU-latch continuity is decided by member overlap, not by this id.
  groupId: string;
  memberIds: string[];
  method: GroupMethod;
  // True for meeting-room groups. These are NOT fed back as latch seeds, so
  // leaving a room starts a fresh open-floor mesh instead of inheriting SFU.
  isMeeting: boolean;
};

function sharesAnyMember(ids: string[], set: Set<string>): boolean {
  return ids.some((id) => set.has(id));
}

/**
 * Partition members into proximity groups and assign each a transport method.
 * Pure: identical input (including `prevSfuMemberSets`) yields identical output.
 *
 * @param members all joined members of one workspace, with positions + zone ids
 * @param opts.sfuEnabled false → every group is mesh (no Cloudflare app)
 * @param opts.prevSfuMemberSets member-id lists of the previous tick's
 *   *open-floor* SFU groups, used to latch promotion (shrinking keeps SFU).
 *   Meeting-room groups must NOT be passed here (use sfuLatchSeeds()).
 * @param opts.disconnectRadius open-floor hysteresis distance. Defaults to
 *   connectRadius (no hysteresis); pass PROXIMITY_DISCONNECT_RADIUS together
 *   with prevGroupMemberSets to keep an already-grouped pair connected out to it.
 * @param opts.prevGroupMemberSets member-id lists of the previous tick's groups
 *   (all of them), used so an existing open-floor edge survives out to
 *   disconnectRadius instead of breaking the instant a member drifts past
 *   connectRadius.
 */
export function computeProximityGroups(
  members: GroupMember[],
  opts: {
    sfuEnabled: boolean;
    prevSfuMemberSets?: string[][];
    connectRadius?: number;
    disconnectRadius?: number;
    promoteAt?: number;
    prevGroupMemberSets?: string[][];
  },
): ProximityGroup[] {
  const connectRadius = opts.connectRadius ?? PROXIMITY_CONNECT_RADIUS;
  const disconnectRadius = opts.disconnectRadius ?? connectRadius;
  const promoteAt = opts.promoteAt ?? SFU_PROMOTE_AT;
  const prevSfu = (opts.prevSfuMemberSets ?? []).map((set) => new Set(set));

  // Map each member to the index of the group it was in last tick, so an
  // open-floor edge can apply hysteresis: a pair that was already together stays
  // connected out to disconnectRadius (prevents flapping at the boundary).
  const prevGroupOf = new Map<string, number>();
  (opts.prevGroupMemberSets ?? []).forEach((ids, i) => {
    for (const id of ids) prevGroupOf.set(id, i);
  });
  const wereTogether = (aId: string, bId: string): boolean => {
    const ga = prevGroupOf.get(aId);
    return ga !== undefined && ga === prevGroupOf.get(bId);
  };

  // Two members share a proximity-graph edge iff: both stand in the same meeting
  // room (distance ignored), or both are on the open floor within the connect
  // radius — or within the (larger) disconnect radius if they were already in
  // the same group last tick. Room-vs-floor and different-room pairs never connect.
  const membersConnected = (a: GroupMember, b: GroupMember): boolean => {
    if (a.zoneId !== null || b.zoneId !== null) {
      return a.zoneId !== null && a.zoneId === b.zoneId;
    }
    // A wall between two people: close on the map, but not in the same room.
    if (a.blocked?.includes(b.userId) || b.blocked?.includes(a.userId)) return false;
    const d = Math.hypot(b.x - a.x, b.y - a.y);
    // A desk seat is private: when either is seated, only an adjacent tile
    // connects (never a passer-by two tiles away).
    const seated = a.seated || b.seated;
    const cR = seated ? SEAT_CONNECT_RADIUS : connectRadius;
    const dR = seated ? SEAT_DISCONNECT_RADIUS : disconnectRadius;
    // Already together: keep the edge out to the disconnect radius, moving or not.
    if (wereTogether(a.userId, b.userId)) return d <= dR;
    // A new edge needs both sides standing still, so passing by doesn't connect.
    if (a.moving || b.moving) return false;
    return d <= cR;
  };

  // Union-find over the proximity graph.
  const n = members.length;
  const parent = members.map((_, i) => i);
  const find = (i: number): number => {
    let root = i;
    while (parent[root] !== root) root = parent[root];
    while (parent[i] !== root) {
      const next = parent[i];
      parent[i] = root;
      i = next;
    }
    return root;
  };
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      if (membersConnected(members[i], members[j])) {
        parent[find(i)] = find(j);
      }
    }
  }

  // Bucket members by component root.
  const buckets = new Map<number, GroupMember[]>();
  for (let i = 0; i < n; i++) {
    const root = find(i);
    const bucket = buckets.get(root);
    if (bucket) bucket.push(members[i]);
    else buckets.set(root, [members[i]]);
  }

  const groups: ProximityGroup[] = [];
  for (const bucket of buckets.values()) {
    const memberIds = bucket.map((mem) => mem.userId).sort();
    const isMeeting = bucket[0].zoneId !== null;
    // Only 2+ member groups can latch: a fully-dispersed cluster (everyone ends
    // up solo) must reset to mesh, so a lone member never inherits SFU — it has
    // no peer to talk to anyway. Symmetric with sfuLatchSeeds, which only seeds
    // 2+ groups.
    const latched =
      !isMeeting && memberIds.length >= 2 && prevSfu.some((set) => sharesAnyMember(memberIds, set));
    const method: GroupMethod = !opts.sfuEnabled
      ? 'mesh'
      : isMeeting || memberIds.length >= promoteAt || latched
        ? 'sfu'
        : 'mesh';
    groups.push({ groupId: memberIds.join(','), memberIds, method, isMeeting });
  }
  return groups;
}

/**
 * Latch seeds for the next tick: the member-id lists of the current *open-floor*
 * SFU groups. Meeting-room groups are excluded so leaving a room starts a fresh
 * mesh cluster instead of inheriting the room's SFU.
 */
export function sfuLatchSeeds(groups: ProximityGroup[]): string[][] {
  // Only 2+ member groups seed the latch: a cluster that fully disperses (every
  // member ends up alone) drops its seeds, so a later reformation starts fresh
  // as mesh rather than silently inheriting SFU.
  return groups
    .filter((g) => g.method === 'sfu' && !g.isMeeting && g.memberIds.length >= 2)
    .map((g) => g.memberIds);
}

// Max characters in one shared transcript line. Whisper returns a sentence or
// two per utterance; anything near this is a malformed or hostile client.
export const TRANSCRIPT_MAX_LENGTH = 2_000;

/**
 * Validate one transcript line before relaying it to the rest of the call.
 * Control characters become spaces (the text is rendered as a DOM text node, so
 * this is about layout, not injection: a stray newline would break the log's
 * one-line-per-utterance shape), and anything empty or over-long is dropped by
 * returning null.
 */
export function normalizeTranscriptText(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: replacing them is the point
  const text = raw.replace(/[\x00-\x1f\x7f]/g, ' ').trim();
  if (!text || text.length > TRANSCRIPT_MAX_LENGTH) return null;
  return text;
}

/**
 * Member ids out of a group signature ("mesh:id1,id2" / "sfu:id1,id2"), for
 * relaying something to exactly the people in a client's current call. Returns
 * an empty list when the client isn't in a group yet.
 */
export function parseGroupMembers(groupKey: string | null | undefined): string[] {
  if (!groupKey) return [];
  const colon = groupKey.indexOf(':');
  if (colon < 0) return [];
  const rest = groupKey.slice(colon + 1);
  if (!rest) return [];
  return rest.split(',').filter((id) => id.length > 0);
}

// ── Share annotation (pointer / pen over a screenshare) ─────────────────────
export const ANNOTATE_MAX_POINTS = 60; // points per stroke message
const ANNOTATE_ID_RE = /^[A-Za-z0-9_-]{1,16}$/;

export type NormalizedAnnotation = {
  shareId: string;
  kind: 'pointer' | 'stroke';
  x?: number;
  y?: number;
  off?: boolean;
  id?: string;
  pts?: number[];
  end?: boolean;
};

// A coordinate as a 0–1 fraction rounded to 4 decimals (a 10000-px frame is
// finer than anyone can aim); null for anything that is not a finite number.
function unitCoord(v: unknown): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  return Math.round(Math.min(1, Math.max(0, v)) * 10000) / 10000;
}

/**
 * Validate a client `annotate` message and return only the fields the relay
 * forwards, or null when it is malformed. The server forwards these verbatim to
 * the sender's call, so every field is bounded here (ids, point counts,
 * coordinates) and nothing else is passed along.
 */
export function normalizeAnnotation(msg: unknown): NormalizedAnnotation | null {
  if (!msg || typeof msg !== 'object') return null;
  const m = msg as Record<string, unknown>;
  if (typeof m.shareId !== 'string' || m.shareId.length === 0 || m.shareId.length > 64) {
    return null;
  }
  const shareId = m.shareId;
  if (m.kind === 'pointer') {
    if (m.off === true) return { shareId, kind: 'pointer', off: true };
    const x = unitCoord(m.x);
    const y = unitCoord(m.y);
    if (x === null || y === null) return null;
    return { shareId, kind: 'pointer', x, y };
  }
  if (m.kind === 'stroke') {
    if (typeof m.id !== 'string' || !ANNOTATE_ID_RE.test(m.id)) return null;
    if (!Array.isArray(m.pts) || m.pts.length === 0) return null;
    if (m.pts.length % 2 !== 0 || m.pts.length > ANNOTATE_MAX_POINTS * 2) return null;
    const pts: number[] = [];
    for (const v of m.pts) {
      const c = unitCoord(v);
      if (c === null) return null;
      pts.push(c);
    }
    return { shareId, kind: 'stroke', id: m.id, pts, end: m.end === true };
  }
  return null;
}

// Upper bound on the ids one `occluded` report may carry: only people within about
// one proximity radius can be in it, so a crowd of this size is already absurd.
export const OCCLUDED_MAX_IDS = 64;
const OCCLUDED_ID_MAX_LENGTH = 64;

/**
 * Validate a client `occluded` list: an array of short strings, de-duplicated and
 * capped. Anything else yields an empty list (the safe reading: nobody blocked).
 */
export function normalizeOccludedIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const ids = new Set<string>();
  for (const v of raw) {
    if (typeof v !== 'string' || v.length === 0 || v.length > OCCLUDED_ID_MAX_LENGTH) continue;
    ids.add(v);
    if (ids.size >= OCCLUDED_MAX_IDS) break;
  }
  return [...ids];
}

// How far a client-supplied transcript timestamp may sit from the server's own
// clock before we stop trusting it. Lines are stamped when the utterance
// *started*, a few seconds back, so the window is generous; beyond it the
// sender's clock is simply wrong and would scramble the log's order.
export const TRANSCRIPT_CLOCK_SKEW_MS = 60_000;

/** Clamp a client transcript timestamp to something plausible. */
export function normalizeTranscriptAt(raw: unknown, now: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return now;
  if (Math.abs(raw - now) > TRANSCRIPT_CLOCK_SKEW_MS) return now;
  return raw;
}
