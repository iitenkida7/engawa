import { mediaAuthHeaders } from '@/core/media-auth';
import { logNet } from '@/core/netlog';
import type { SfuTrack, StreamKind } from '@/core/types';
import {
  SFU_CAM_DEFAULT_RID,
  SFU_CAM_LAYERS,
  SFU_SCREEN_MAX_BITRATE,
  SFU_SCREEN_MAX_FRAMERATE,
  type SimulcastLayer,
  sfuCamSimulcast,
} from '@/rtc/cam-bitrate';
import { fetchIceServers } from '@/rtc/ice';
import { hasTurnServer, RelayFallback } from '@/rtc/relay-fallback';
import {
  diffRtcStats,
  type RtcConn,
  type RtcSnapshot,
  type RtcStreamRate,
  summarizeRtcStats,
} from '@/rtc/rtcstats';
import { transformSdpForLowLatency } from '@/rtc/sdp';
import {
  chainOp,
  isRetryableSfuHttp,
  isSfuTransportFailed,
  matchPullResults,
  reconcilePeerTracks,
  remoteKey,
  SFU_API_MAX_ATTEMPTS,
  SFU_API_TIMEOUT_MS,
  SFU_STALE_STREAM_GRACE_MS,
  sfuApiRetryDelayMs,
  sfuErrorMessage,
  sfuPullRetryDelayMs,
  sfuSessionError,
} from '@/rtc/sfu-logic';
import { silentAudioTrack } from '@/rtc/silence';
import { JITTER_BUFFER_TARGET_MS, tuneReceiver, tuneSfuSender } from '@/rtc/tune';

// Sentinel conn ids for the debug console. The SFU is one PC, so our published
// tracks aren't per-peer: they go to one synthetic "upstream" conn. Received
// tracks whose trackId we can't map back to a peer fall into a generic one.
export const SFU_UPSTREAM_ID = '__sfu_up__';
export const SFU_DOWNSTREAM_ID = '__sfu_down__';

// Cloudflare Realtime SFU transport.
//
// Mirrors WebRtcManager's media-facing surface (addLocalStream / removeLocalStream
// / closeAll + the onRemoteStream / onRemoteStreamRemoved / onPeerClosed events)
// so the App can swap mesh ↔ SFU behind one interface and the DOM/recording
// layers (remote-media, recorder, compositor) need no changes.
//
// One RTCPeerConnection carries everything: we PUSH our own tracks (camera as a
// simulcast ladder) and PULL every group peer's tracks, all multiplexed. Control
// messages go through our /api/sfu/* proxy, which attaches the Cloudflare app id
// + token — the browser never sees them (invariant #3). Media flows browser ↔
// Cloudflare, never through our own server (invariant #1).
//
// Cloudflare's signaling flow:
//   - push: we create the offer → POST tracks/new (location:'local') → answer.
//   - pull: POST tracks/new (location:'remote') → the SFU replies with an offer
//     and requiresImmediateRenegotiation → we answer via PUT renegotiate.
// Every op mutates the single PC, so they are serialized on one chain to avoid
// interleaved offer/answer races.

const MIC_BITRATE = 64_000;

type SessionResponse = { sessionId?: string; errorCode?: string; errorDescription?: string };

type TracksResponse = {
  requiresImmediateRenegotiation?: boolean;
  sessionDescription?: { type: 'offer' | 'answer'; sdp: string };
  tracks?: { mid?: string; trackName?: string; errorCode?: string }[];
  errorCode?: string;
  errorDescription?: string;
};

export type SfuEvents = {
  onRemoteStream: (userId: string, stream: MediaStream, kind: StreamKind) => void;
  onRemoteStreamRemoved: (userId: string, streamId: string) => void;
  onPeerClosed: (userId: string) => void;
  // Fired after our published track set changes so the App can announce it to
  // the server (sfu-publish) for relay to the group.
  onPublished: (sessionId: string, tracks: SfuTrack[]) => void;
  // Fired when the SFU transport fails for good, so the App can rebuild it.
  onFailed: () => void;
  // Fired when the SFU peer connection reaches 'connected' (a rebuild landed).
  onConnected: () => void;
};

// `published` is true while the track is in the directory we announce to peers
// and false otherwise. An unpublished entry is kept (not deleted) so its
// transceiver / Cloudflare track slot can be reused on the next publish of the
// same kind — see pushTrack / unpublishStream (issue #150). The mic slot reserved
// with the first video push starts out as such an unpublished entry.
type LocalEntry = {
  kind: StreamKind;
  trackName: string;
  sender: RTCRtpSender;
  streamId: string;
  published: boolean;
};
type RemoteEntry = {
  userId: string;
  kind: StreamKind;
  trackName: string;
  mid: string | null;
  streamId: string | null;
  // The pulled MediaStreamTrack's id, captured on the 'track' event. getStats
  // inbound-rtp.trackIdentifier matches it, letting the debug console attribute
  // each received stream (single SFU PC) back to a peer.
  trackId: string | null;
  preferredRid: string | null;
};

type PullItem = { userId: string; sessionId: string; kind: StreamKind; trackName: string };
// A pull the SFU refused, with why (logged so a stuck retry names its cause).
type RejectedPull = PullItem & { error: string };
type PendingDir = { sessionId: string; tracks: SfuTrack[]; seq: number; retry: number };

// Thrown by an op that outlived the transport it started on (closeAll ran while
// it awaited). Expected, not a transport fault: never trips onFailed (#196).
class StaleSfuOpError extends Error {
  constructor() {
    super('sfu: op superseded by closeAll');
  }
}

// A control-plane request that failed for good. `transient` is a failure the
// retries are meant for (network error, timeout, 5xx, …) that simply outlasted
// them — the link is bad, which says nothing about the session itself.
class SfuApiError extends Error {
  constructor(
    message: string,
    readonly transient: boolean,
  ) {
    super(message);
  }
}

export class SfuManager {
  private events: SfuEvents;
  private relayFallback = new RelayFallback();

  private pc: RTCPeerConnection | null = null;
  // Aborted in closeAll to detach the PC's 'track'/'connectionstatechange'
  // listeners and every per-track 'ended' listener in one shot, so they don't
  // outlive the closed PC (issue #127). Recreated alongside the PC in ensurePc.
  private pcAbort: AbortController | null = null;
  private sessionId: string | null = null;
  private closed = false;
  // Transport generation, bumped by every closeAll (issue #196). `closed` alone
  // is only checked when an op starts, so an op already mid-await when closeAll
  // ran — and every op queued before it — would carry on against the rebuilt
  // state after reopen(): it could plant a ghost PC, write a stale session, or
  // fail on the closed PC and trip a spurious onFailed (→ a second rebuild
  // stacked on the one in progress). Each op records the generation it was queued
  // under (`opGen` while it runs) and bails once that is no longer current.
  private generation = 0;
  private opGen = 0;

  // Our pushed tracks (published or idle, incl. the reserved mic slot), keyed by trackName.
  private localTracks = new Map<string, LocalEntry>();
  // Remote tracks we've pulled, keyed by `${userId}/${kind}`.
  private remoteTracks = new Map<string, RemoteEntry>();
  // transceiver mid → remote key, for routing ontrack to (userId, kind).
  private midToRemote = new Map<string, string>();
  // The Cloudflare session each peer last announced. A CHANGED session id means
  // the peer rebuilt their SFU transport (issue #186): every track we pulled
  // from the old session is dead, so they are dropped and re-pulled even though
  // the (userId, kind) keys look unchanged.
  private peerSessions = new Map<string, string>();
  // Bumped on every directory a peer announces (and dropped when they leave), so
  // a scheduled pull retry can tell its directory has been superseded (#250).
  private peerDirSeq = new Map<string, number>();
  // Latest not-yet-reconciled directory per peer, drained by one queued flush.
  private pendingDirs = new Map<string, PendingDir>();
  private flushQueued = false;
  // The directory each peer last announced, kept so a camera we stopped pulling
  // (pausedCams) can be pulled again without waiting for a new announcement.
  private peerDirs = new Map<string, { sessionId: string; tracks: SfuTrack[] }>();
  // Peers whose camera nobody can see right now (tile laid out of view, tab
  // hidden): not pulled at all, so it costs no downlink and no decoder. The
  // App's wish rather than transport state, so it survives closeAll.
  private pausedCams = new Set<string>();
  // Layer requests not yet sent (remote key → rid), drained by one queued op.
  private pendingLayers = new Map<string, string>();
  private layerFlushQueued = false;

  // Serializes every renegotiation against the single PC.
  private opChain: Promise<void> = Promise.resolve();

  // Previous getStats snapshot for the per-second diff (debug console).
  private statsPrev: RtcSnapshot | null = null;

  // Receiver jitter-buffer target (issue #188); see WebRtcManager's counterpart.
  private jitterTargetMs = JITTER_BUFFER_TARGET_MS;

  // What we send under the current uplink tier (netquality's SFU ladder): the
  // camera's simulcast layers and the screen share's ceiling. Fresh publishes
  // take them via sendEncodingsFor; live senders via applySendCaps.
  private camLayers: SimulcastLayer[] = SFU_CAM_LAYERS;
  private screenCap = {
    maxBitrate: SFU_SCREEN_MAX_BITRATE,
    maxFramerate: SFU_SCREEN_MAX_FRAMERATE,
  };
  // The simulcast layer new camera pulls start on (see initialSfuCamRid); the
  // App sets it from the zone we stand in.
  private initialCamRid = SFU_CAM_DEFAULT_RID;

  // Source of the silent track that keeps a parked mic slot alive (see
  // rtc/silence.ts); injectable for tests.
  private silentTrack: () => MediaStreamTrack | null;

  constructor(events: SfuEvents, silentTrack: () => MediaStreamTrack | null = silentAudioTrack) {
    this.events = events;
    this.silentTrack = silentTrack;
  }

  // True once we have (or are creating) a session — i.e. SFU is the active path.
  get active(): boolean {
    return this.pc !== null;
  }

  // ─── public API (mirrors WebRtcManager where it overlaps) ─────────────────

  addLocalStream(stream: MediaStream, kind: StreamKind) {
    const track = kind === 'mic' ? stream.getAudioTracks()[0] : stream.getVideoTracks()[0];
    if (!track) return;
    this.reopen();
    this.enqueue(() => this.pushTrack(track, kind, stream.id));
  }

  removeLocalStream(stream: MediaStream) {
    this.enqueue(() => this.unpublishStream(stream.id));
  }

  // Swap the track behind an already-published stream (a camera/mic device
  // switch, or crossing the virtual-background on/off boundary) WITHOUT a
  // remove+repush. The old path unpublished the track (leaving an idle slot of
  // the same trackName) and pushed a fresh transceiver under that same name, so
  // the Cloudflare session ended up with two tracks called e.g. 'cam' and peers
  // pulled the stale, frame-less one — a remote blackout (#148). replaceTrack
  // keeps the same transceiver, simulcast encodings and trackName, so peers keep
  // pulling the same track and just receive the new device's frames. Falls back
  // to a fresh publish when nothing of that kind is published yet.
  replaceLocalStream(_oldStream: MediaStream, newStream: MediaStream, kind: StreamKind) {
    const track = kind === 'mic' ? newStream.getAudioTracks()[0] : newStream.getVideoTracks()[0];
    if (!track) return;
    this.reopen();
    this.enqueue(async () => {
      const entry = this.localTracks.get(kind);
      if (!entry) {
        await this.pushTrack(track, kind, newStream.id);
        return;
      }
      await entry.sender.replaceTrack(track);
      entry.streamId = newStream.id;
      // Normally a switch is between two live streams (entry stays published), but
      // if the kind had been unpublished, re-announce so peers pull it again.
      if (!entry.published) {
        // A reserved slot was never tuned (it had no track), so tune it now.
        await tuneSfuSender(entry.sender, kind, track);
        entry.published = true;
        this.announcePublished();
      }
    });
  }

  // Reconcile the tracks a group peer is publishing: pull anything new, drop
  // anything that disappeared (e.g. they turned their camera off). A changed
  // session id first drops everything pulled from the peer's previous session —
  // those tracks are dead after their transport rebuild (issue #186).
  //
  // Directories are coalesced (issue #254): every call just records the peer's
  // latest directory and one queued flush reconciles all pending peers together,
  // so a rebuild's re-feed of N peers becomes two batched pulls (all mics, then
  // all video) instead of N×kinds serialized round-trips.
  setPeerTracks(userId: string, sessionId: string, tracks: SfuTrack[]) {
    this.reopen();
    const seq = (this.peerDirSeq.get(userId) ?? 0) + 1;
    this.peerDirSeq.set(userId, seq);
    this.peerDirs.set(userId, { sessionId, tracks });
    this.pendingDirs.set(userId, { sessionId, tracks, seq, retry: 0 });
    this.scheduleFlush();
  }

  // Stop (or resume) pulling one peer's camera. A paused camera is dropped like
  // one the peer turned off and left out of every later reconcile; resuming
  // pulls it again from the peer's last directory. Audio is never paused.
  setCamPaused(userId: string, paused: boolean) {
    if (this.pausedCams.has(userId) === paused) return;
    if (paused) this.pausedCams.add(userId);
    else this.pausedCams.delete(userId);
    const dir = this.peerDirs.get(userId);
    if (dir) this.setPeerTracks(userId, dir.sessionId, dir.tracks);
  }

  private scheduleFlush() {
    if (this.flushQueued) return;
    this.flushQueued = true;
    this.enqueue(() => this.flushPeerTracks());
  }

  private async flushPeerTracks() {
    this.flushQueued = false;
    const dirs = new Map(this.pendingDirs);
    this.pendingDirs.clear();
    const toPull: PullItem[] = [];
    const toDrop: string[] = [];
    for (const [userId, dir] of dirs) {
      // Superseded by a newer directory, or the peer left the group.
      if (this.peerDirSeq.get(userId) !== dir.seq) {
        dirs.delete(userId);
        continue;
      }
      const prevSession = this.peerSessions.get(userId);
      if (prevSession !== undefined && prevSession !== dir.sessionId) {
        // The peer rebuilt their transport: everything we pulled from the old
        // session is dead and gets re-pulled from the new one just below. Drop it
        // WITHOUT tearing the tile down now — otherwise one flaky peer's repeated
        // rebuilds blink their tile for everyone each time. `keepTile` keeps the
        // frozen frame up; the re-pull replaces it in place (detachRemoteStream is
        // streamId-matched), and any kind the peer didn't bring back is swept after
        // a grace. Mirrors the self-rebuild keepTiles path (#254).
        for (const key of [...this.remoteTracks.keys()]) {
          if (this.remoteTracks.get(key)!.userId === userId) {
            await this.dropRemote(key, { keepTile: true });
          }
        }
      }
      this.peerSessions.set(userId, dir.sessionId);
      const wanted = this.pausedCams.has(userId)
        ? dir.tracks.filter((t) => t.kind !== 'cam')
        : dir.tracks;
      const r = reconcilePeerTracks(userId, wanted, this.remoteTracks.keys());
      for (const t of r.toPull) toPull.push({ userId, sessionId: dir.sessionId, ...t });
      toDrop.push(...r.toDrop);
    }
    // Every mic first, so voices come back before any video (issue #254).
    const rejected = [
      ...(await this.pullBatch(toPull.filter((t) => t.kind === 'mic'))),
      ...(await this.pullBatch(toPull.filter((t) => t.kind !== 'mic'))),
    ];
    for (const key of toDrop) await this.dropRemote(key);

    // A rejected pull is that peer's problem (stale directory), not our
    // transport's: retry it with backoff rather than rebuild (#250).
    let exhausted: Error | null = null;
    const gen = this.opGen;
    for (const userId of new Set(rejected.map((r) => r.userId))) {
      const dir = dirs.get(userId)!;
      const mine = rejected.filter((r) => r.userId === userId);
      logNet('sfu-pull-rejected', {
        peer: userId,
        kinds: mine.map((r) => r.kind),
        errors: [...new Set(mine.map((r) => r.error))],
        retry: dir.retry,
      });
      const delay = sfuPullRetryDelayMs(dir.retry + 1, this.hasLiveRemoteExcept(userId));
      // Still rejected against an unchanged directory after every retry, with no
      // other peer's media flowing either: the fault may be our own session
      // after all, so take the normal failure path.
      if (delay === null) {
        exhausted = new Error(`sfu pull: rejected after ${dir.retry} retries`);
        continue;
      }
      setTimeout(() => {
        if (this.closed || gen !== this.generation) return;
        if (this.peerDirSeq.get(userId) !== dir.seq) return; // superseded or left
        this.pendingDirs.set(userId, { ...dir, retry: dir.retry + 1 });
        this.scheduleFlush();
      }, delay);
    }
    if (exhausted) throw exhausted;
  }

  // Whether media pulled from some other peer is arriving over our transport —
  // proof our own session works, so a peer's persistent rejection is theirs.
  private hasLiveRemoteExcept(userId: string): boolean {
    for (const r of this.remoteTracks.values()) {
      if (r.userId !== userId && r.streamId !== null) return true;
    }
    return false;
  }

  // A peer left the group entirely: drop all of their pulled tracks.
  removePeer(userId: string) {
    this.peerDirSeq.delete(userId);
    this.pendingDirs.delete(userId);
    this.peerDirs.delete(userId);
    this.pausedCams.delete(userId);
    this.enqueue(async () => {
      this.peerSessions.delete(userId);
      for (const key of [...this.remoteTracks.keys()]) {
        if (this.remoteTracks.get(key)!.userId === userId) await this.dropRemote(key);
      }
      this.events.onPeerClosed(userId);
    });
  }

  setInitialCamRid(rid: string) {
    this.initialCamRid = rid;
  }

  // Shrink (or restore) what we send for a new uplink tier: the camera's
  // simulcast layers and the screen share's ceiling. Every layer keeps running
  // (see sfuCamLayersForTier), so receivers never have to switch layers. Queued
  // on the op chain so it can't race a publish; best-effort, like the tuning.
  setSendCaps(
    camLayers: SimulcastLayer[],
    screenCap: { maxBitrate: number; maxFramerate: number },
  ) {
    if (sameLayers(this.camLayers, camLayers) && sameCap(this.screenCap, screenCap)) return;
    this.camLayers = camLayers;
    this.screenCap = screenCap;
    if (!this.pc) return;
    this.enqueue(async () => {
      for (const lt of this.localTracks.values()) await this.applySendCaps(lt.sender, lt.kind);
    });
  }

  // Re-target every receiver's jitter buffer (issue #188); no-op when unchanged.
  applyReceiverJitterTarget(targetMs: number) {
    if (targetMs === this.jitterTargetMs) return;
    this.jitterTargetMs = targetMs;
    if (!this.pc) return;
    for (const r of this.pc.getReceivers()) tuneReceiver(r, targetMs);
  }

  // The simulcast layer currently requested for one remote track, or undefined
  // if we have no track for it yet. The App feeds this back into computeSfuCamRid
  // so the width→layer choice is hysteretic (issue #311: avoid layer flapping).
  preferredLayer(userId: string, kind: StreamKind): string | undefined {
    return this.remoteTracks.get(remoteKey(userId, kind))?.preferredRid ?? undefined;
  }

  // Ask the SFU to deliver a specific simulcast layer for one remote camera
  // (issue #78: small tiles take the half layer to save downlink). No-op unless
  // the rid actually changes; returns whether it did, so the UI can blame the
  // next moment's frozen picture on the switch (#312).
  //
  // Requests are coalesced: a tier change or a return to the tab re-picks every
  // camera at once, and one request per camera on the op chain made a 30-person
  // room queue 29 round-trips ahead of the next mic pull. All changes made
  // before the queued op runs go out as ONE tracks/update.
  setPreferredLayer(userId: string, kind: StreamKind, rid: string): boolean {
    const key = remoteKey(userId, kind);
    const entry = this.remoteTracks.get(key);
    if (!entry || entry.preferredRid === rid) return false;
    entry.preferredRid = rid;
    this.pendingLayers.set(key, rid);
    if (!this.layerFlushQueued) {
      this.layerFlushQueued = true;
      this.enqueue(() => this.flushLayers());
    }
    return true;
  }

  private async flushLayers() {
    this.layerFlushQueued = false;
    const tracks: { mid: string; simulcast: ReturnType<typeof sfuCamSimulcast> }[] = [];
    for (const [key, rid] of this.pendingLayers) {
      // Skip a track dropped (or re-pulled on another rid) since it was asked.
      const entry = this.remoteTracks.get(key);
      if (entry?.mid && entry.preferredRid === rid) {
        tracks.push({ mid: entry.mid, simulcast: sfuCamSimulcast(rid) });
      }
    }
    this.pendingLayers.clear();
    if (!this.sessionId || tracks.length === 0) return;
    try {
      await this.api<TracksResponse>(`/${this.sessionId}/tracks/update`, 'PUT', { tracks });
    } catch (err) {
      // Layer selection is a downlink optimization, not call-critical: a failed
      // tweak must not rebuild the whole SFU session, so swallow it here
      // rather than let it reach the op-chain failure path.
      if (err instanceof StaleSfuOpError) throw err;
      console.warn('[sfu] preferred layer update failed', err);
    }
  }

  // Tear the transport down. Normally emits the same closure events the mesh
  // transport does (WebRtcManager.closeAll → onPeerClosed per peer), so the UI
  // removes tiles/stages: pc.close() fires no 'ended' events, and pcAbort just
  // detached the per-track listeners, so without this their tiles would freeze
  // on the last frame forever (ghost tiles).
  //
  // `keepTiles` (an in-place rebuild, issue #254) suppresses those events so the
  // call doesn't visibly blank out: the re-pulled streams replace the frozen ones
  // per (peer, kind). The streams that were live are returned so the caller can
  // sweep any that never get replaced (e.g. a camera turned off meanwhile).
  closeAll(opts: { keepTiles?: boolean } = {}): { userId: string; streamId: string }[] {
    this.closed = true;
    this.generation++;
    this.pcAbort?.abort();
    this.pcAbort = null;
    const live: { userId: string; streamId: string }[] = [];
    const peerIds = new Set<string>();
    for (const entry of this.remoteTracks.values()) {
      if (entry.streamId) live.push({ userId: entry.userId, streamId: entry.streamId });
      peerIds.add(entry.userId);
    }
    if (!opts.keepTiles) {
      for (const l of live) this.events.onRemoteStreamRemoved(l.userId, l.streamId);
    }
    try {
      this.pc?.close();
    } catch {
      /* noop */
    }
    this.pc = null;
    this.sessionId = null;
    this.localTracks.clear();
    this.micSlotRefused = false;
    this.remoteTracks.clear();
    this.midToRemote.clear();
    this.peerSessions.clear();
    this.pendingDirs.clear();
    this.flushQueued = false;
    this.peerDirs.clear();
    this.pendingLayers.clear();
    this.layerFlushQueued = false;
    this.statsPrev = null;
    if (!opts.keepTiles) {
      // Leaving the group for good (not an in-place rebuild): forget its peers.
      this.pausedCams.clear();
      for (const userId of peerIds) this.events.onPeerClosed(userId);
    }
    return live;
  }

  // closeAll() latches `closed` so chainOp skips any still-queued ops while we
  // tear the transport down (a rebuild, or leaving the SFU group). But this
  // manager is reused across mesh↔SFU transitions, so re-entering an SFU group
  // must clear that latch first — otherwise chainOp skips every push/pull, no
  // PC/session is ever recreated, and no media flows (issue #138: media stopped
  // after leaving and re-entering a meeting room). Called by the two
  // reactivation entry points: publishing our own track and pulling a peer's.
  private reopen() {
    this.closed = false;
  }

  // Poll the single SFU PC's getStats() and split the per-second diff into
  // RtcConns for the debug console: received streams grouped per peer (matched
  // by trackId), plus a synthetic "self → SFU" upstream for our published
  // tracks (the SFU topology sends one upstream, not one per peer). The first
  // poll only seeds the baseline and returns nothing.
  async collectStats(): Promise<RtcConn[]> {
    if (!this.pc) return [];
    let report: RTCStatsReport;
    try {
      report = await this.pc.getStats();
    } catch {
      return [];
    }
    const arr: Record<string, unknown>[] = [];
    report.forEach((s) => {
      arr.push(s as Record<string, unknown>);
    });
    const cur = summarizeRtcStats(arr);
    const prev = this.statsPrev;
    this.statsPrev = cur;
    if (!prev) return [];

    const rates = diffRtcStats(prev, cur);
    const trackToUser = new Map<string, string>();
    for (const e of this.remoteTracks.values()) {
      if (e.trackId) trackToUser.set(e.trackId, e.userId);
    }

    const byUser = new Map<string, RtcStreamRate[]>();
    const upstream: RtcStreamRate[] = [];
    const unknown: RtcStreamRate[] = [];
    for (const s of rates.streams) {
      if (s.dir === 'send') {
        upstream.push(s);
        continue;
      }
      const uid = s.trackId ? trackToUser.get(s.trackId) : undefined;
      if (uid) {
        const list = byUser.get(uid) ?? [];
        list.push(s);
        byUser.set(uid, list);
      } else {
        unknown.push(s);
      }
    }

    const out: RtcConn[] = [];
    for (const [uid, streams] of byUser) out.push({ id: uid, streams });
    if (unknown.length) out.push({ id: SFU_DOWNSTREAM_ID, label: 'SFU 受信', streams: unknown });
    if (upstream.length) {
      out.push({
        id: SFU_UPSTREAM_ID,
        label: '自分 → SFU',
        rttMs: rates.rttMs,
        transport: rates.transport,
        availableOutgoingKbps: rates.availableOutgoingKbps,
        streams: upstream,
      });
    }
    return out;
  }

  // ─── internals ────────────────────────────────────────────────────────────

  private enqueue(op: () => Promise<void>) {
    const gen = this.generation;
    this.opChain = chainOp(
      this.opChain,
      () => this.closed || gen !== this.generation,
      () => {
        this.opGen = gen;
        return op();
      },
      (err) => {
        // Superseded by closeAll mid-op: its failure (stale-op bail-out, or a
        // call on the now-closed PC) says nothing about the current transport.
        if (err instanceof StaleSfuOpError || gen !== this.generation) {
          logNet('sfu-op-stale');
          return;
        }
        // A control-plane op failed for good (bad HTTP status after retries,
        // invalid JSON, renegotiation error, …). The SFU transport can no longer
        // be trusted, so hand it to the App's failure path, which rebuilds the
        // session with backoff (issues #186, #254). The handler calls closeAll(), which sets
        // closed=true, so chainOp skips the rest of the queue and this can't
        // re-fire. The cosmetic layer-preference op swallows its own error (see
        // setPreferredLayer) so a failed tweak never trips this rebuild.
        logNet('sfu-op-failed', { err: err instanceof Error ? err.message : String(err) });
        console.warn('[sfu] op failed', err);
        if (!this.closed) this.events.onFailed();
      },
    );
  }

  // Throw if the running op was superseded by closeAll (see `generation`).
  private assertCurrentOp() {
    if (this.opGen !== this.generation) throw new StaleSfuOpError();
  }

  private async ensurePc(): Promise<RTCPeerConnection> {
    if (this.pc) return this.pc;
    // Shared, TTL-refreshed ICE fetch (rtc/ice.ts) — same helper the mesh uses,
    // so a long-lived tab never builds this PC with expired TURN credentials.
    const iceServers = await fetchIceServers();
    // closeAll ran during the fetch: building the PC now would leave a ghost
    // transport behind (issue #196).
    this.assertCurrentOp();
    // After a PC that never connected (direct path blocked), rebuild through
    // TURN only. See rtc/relay-fallback.ts.
    const relay = hasTurnServer(iceServers) && this.relayFallback.shouldRelay('sfu', Date.now());
    const createdAt = Date.now();
    let everConnected = false;
    const pc = new RTCPeerConnection({
      iceServers,
      bundlePolicy: 'max-bundle',
      ...(relay ? { iceTransportPolicy: 'relay' as const } : {}),
    });
    const abort = new AbortController();
    this.pcAbort = abort;
    const signal = abort.signal;

    pc.addEventListener(
      'track',
      (event) => {
        const mid = event.transceiver.mid ?? '';
        const key = this.midToRemote.get(mid);
        if (!key) return;
        const entry = this.remoteTracks.get(key);
        if (!entry) return;
        // Pin this pulled track's playout/jitter buffer to the current target
        // (the low-latency floor, raised on high-jitter links — #146/#188).
        // Without it the SFU path inherits Chrome's higher adaptive default.
        tuneReceiver(event.receiver, this.jitterTargetMs);
        const stream = new MediaStream([event.track]);
        entry.streamId = stream.id;
        entry.trackId = event.track.id;
        this.events.onRemoteStream(entry.userId, stream, entry.kind);
        event.track.addEventListener(
          'ended',
          () => {
            if (entry.streamId) this.events.onRemoteStreamRemoved(entry.userId, entry.streamId);
          },
          { signal },
        );
      },
      { signal },
    );

    pc.addEventListener(
      'connectionstatechange',
      () => {
        if (this.closed) return;
        if (pc.connectionState === 'connected') {
          everConnected = true;
          this.events.onConnected();
        } else if (isSfuTransportFailed(pc.connectionState)) {
          this.relayFallback.noteClosed('sfu', everConnected, Date.now() - createdAt, Date.now());
          this.events.onFailed();
        }
      },
      { signal },
    );

    this.pc = pc;
    return pc;
  }

  private async ensureSession(): Promise<string> {
    if (this.sessionId) return this.sessionId;
    const resp = await this.api<SessionResponse>('/new', 'POST', undefined);
    const err = sfuSessionError(resp);
    if (err) throw new Error(`sfu: session create failed (${err})`);
    this.sessionId = resp.sessionId!;
    return this.sessionId;
  }

  // POST/PUT against our /api/sfu/* proxy. Throws on a non-retryable failure, a
  // body that isn't valid JSON, or once the retries are exhausted — parsing the
  // response blind used to let error pages corrupt PC state silently. Transient
  // failures (network error, 5xx, 408/429, and 401 while a reconnect re-mints
  // the media token) are retried in place with a short backoff (issue #186), so
  // one blip mid-op no longer rebuilds the whole SFU session. Each attempt is
  // bounded by SFU_API_TIMEOUT_MS so a request that never answers is treated as
  // a network error instead of stalling the op chain (issue #194). Throwing
  // rejects the op, which the op-chain handler turns into a rebuild (see enqueue).
  private async api<T>(sessionPath: string, method: string, body: unknown): Promise<T> {
    let failure: number | 'network' = 'network';
    let detail = '';
    for (let attempt = 1; attempt <= SFU_API_MAX_ATTEMPTS; attempt++) {
      let res: Response | null = null;
      try {
        res = await fetch(`/api/sfu/sessions${sessionPath}`, {
          method,
          headers: { 'Content-Type': 'application/json', ...mediaAuthHeaders() },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(SFU_API_TIMEOUT_MS),
        });
      } catch (err) {
        failure = 'network';
        detail = `network error (${(err as Error).message})`;
      }
      // The response belongs to a transport closeAll already tore down; acting
      // on it would write stale session/track state into the rebuilt one.
      this.assertCurrentOp();
      if (res) {
        if (res.ok) {
          try {
            return (await res.json()) as T;
          } catch (err) {
            // A 2xx with a garbage body is a broken upstream, not a transient.
            throw new Error(
              `sfu api ${method} ${sessionPath}: invalid JSON (${(err as Error).message})`,
            );
          }
        }
        failure = res.status;
        detail = `HTTP ${res.status}`;
      }
      if (!isRetryableSfuHttp(failure) || attempt >= SFU_API_MAX_ATTEMPTS || this.closed) break;
      logNet('sfu-api-retry', { path: sessionPath, attempt, failure });
      await new Promise<void>((resolve) => setTimeout(resolve, sfuApiRetryDelayMs(attempt)));
      if (this.closed) break;
    }
    throw new SfuApiError(
      `sfu api ${method} ${sessionPath}: ${detail}`,
      isRetryableSfuHttp(failure),
    );
  }

  private sendEncodingsFor(kind: StreamKind): RTCRtpEncodingParameters[] {
    if (kind === 'cam') {
      return this.camLayers.map((l) => ({
        rid: l.rid,
        scaleResolutionDownBy: l.scaleResolutionDownBy,
        maxBitrate: l.maxBitrate,
        maxFramerate: l.maxFramerate,
      }));
    }
    if (kind === 'screen') return [{ maxBitrate: this.screenCap.maxBitrate }];
    return [{ maxBitrate: MIC_BITRATE }];
  }

  private async pushTrack(track: MediaStreamTrack, kind: StreamKind, streamId: string) {
    // trackName only needs to be unique within our own session; the session id
    // already disambiguates us from other publishers, so the kind alone suffices.
    const trackName = kind;

    // A prior track of this kind may still be wired into the PC: unpublishStream
    // halts it with replaceTrack(null) but keeps the transceiver and the
    // Cloudflare track slot alive. Resume it in place rather than adding a second
    // transceiver under the same trackName — that left the session with two
    // 'screen'/'cam' tracks and made peers pull the stale, frame-less one, so a
    // re-share (screen off → on) showed nothing on the remote (issue #150, same
    // root cause as the #148 device switch). Reuse also avoids leaking a fresh
    // transceiver on every toggle.
    const existing = this.localTracks.get(trackName);
    if (existing) {
      await existing.sender.replaceTrack(track);
      existing.streamId = streamId;
      existing.published = true;
      // A re-share may come from a different display size, so re-derive the
      // screen scale for the new track (#324). Best-effort, as below.
      try {
        await tuneSfuSender(existing.sender, kind, track);
      } catch (err) {
        console.warn('[sfu] sender tune failed', err);
      }
      // The reused sender still carries the caps of whenever it last sent.
      await this.applySendCaps(existing.sender, kind);
      // Also after a mute, where the directory did not change: listeners that
      // already pull the track ignore it, and one whose pull has been failing
      // retries at once instead of on its slow backoff.
      this.announcePublished();
      return;
    }

    const pc = await this.ensurePc();
    const sid = await this.ensureSession();

    // Reserve an idle mic slot alongside the first video push. Turning the mic
    // on later (camera already on, mic off — common in a meeting) then only
    // replaceTracks into it, instead of a local re-offer that renegotiates every
    // pulled track mid-call and often froze the call. Added first so the m-line
    // order is stable; it stays out of the directory until the mic is published.
    const micSlot =
      kind !== 'mic' && !this.localTracks.has('mic')
        ? pc.addTransceiver('audio', {
            direction: 'sendonly',
            sendEncodings: this.sendEncodingsFor('mic'),
          })
        : null;
    // The slot must carry packets from the start: Cloudflare drops a pushed
    // track whose first packet has not arrived within 30 seconds, and the mic
    // later replaceTracked into a dropped slot is heard by nobody.
    const silence = micSlot ? this.silentTrack() : null;
    if (micSlot && silence) await micSlot.sender.replaceTrack(silence);
    const tx = pc.addTransceiver(track, {
      direction: 'sendonly',
      sendEncodings: this.sendEncodingsFor(kind),
    });
    const offer = await pc.createOffer();
    await pc.setLocalDescription({
      type: 'offer',
      sdp: transformSdpForLowLatency(offer.sdp ?? ''),
    });

    const pushes = [{ location: 'local', mid: tx.mid, trackName }];
    if (micSlot) pushes.push({ location: 'local', mid: micSlot.mid, trackName: 'mic' });
    const resp = await this.api<TracksResponse>(`/${sid}/tracks/new`, 'POST', {
      sessionDescription: { type: 'offer', sdp: pc.localDescription?.sdp ?? '' },
      tracks: pushes,
    });
    const pushErr = sfuErrorMessage(resp);
    if (pushErr) throw new Error(`sfu push: ${pushErr}`);
    if (resp.sessionDescription) await pc.setRemoteDescription(resp.sessionDescription);

    // Keep the reserved slot only if the SFU accepted it; otherwise the mic just
    // takes the ordinary fresh-push path when it is turned on.
    const micResult = resp.tracks?.find((t) => t.trackName === 'mic') ?? resp.tracks?.[1];
    if (micSlot && !micResult?.errorCode) {
      this.localTracks.set('mic', {
        kind: 'mic',
        trackName: 'mic',
        sender: micSlot.sender,
        streamId: '',
        published: false,
      });
    } else if (micSlot && silence) {
      // Not kept: stop feeding a slot nothing will ever use.
      await micSlot.sender.replaceTrack(null).catch(() => {});
    }

    this.localTracks.set(trackName, {
      kind,
      trackName,
      sender: tx.sender,
      streamId,
      published: true,
    });
    // Layer on the per-kind priority / congestion-degradation policy (mic gets
    // top network priority; cam=balanced, screen=maintain-resolution). The
    // bitrate ceilings already went in via sendEncodings above. Best-effort: a
    // setParameters failure must not fail the push and trip a session rebuild.
    try {
      await tuneSfuSender(tx.sender, kind, track);
    } catch (err) {
      console.warn('[sfu] sender tune failed', err);
    }
    // The tuning resets the share's framerate to its ceiling: re-apply the tier.
    await this.applySendCaps(tx.sender, kind);
    this.announcePublished();
  }

  // Write the current uplink-tier caps onto one live sender (camera layers by
  // rid, the share's single encoding). Best-effort like tuneSfuSender: a failed
  // setParameters only leaves the previous caps in place, never fails the op.
  private async applySendCaps(sender: RTCRtpSender, kind: StreamKind) {
    if (kind === 'mic') return;
    try {
      const params = sender.getParameters();
      if (!params.encodings || params.encodings.length === 0) return;
      if (kind === 'cam') {
        for (const enc of params.encodings) {
          const layer = this.camLayers.find((l) => l.rid === enc.rid);
          if (!layer) continue;
          enc.scaleResolutionDownBy = layer.scaleResolutionDownBy;
          enc.maxBitrate = layer.maxBitrate;
          enc.maxFramerate = layer.maxFramerate;
        }
      } else {
        params.encodings[0].maxBitrate = this.screenCap.maxBitrate;
        params.encodings[0].maxFramerate = this.screenCap.maxFramerate;
      }
      await sender.setParameters(params);
    } catch (err) {
      console.warn('[sfu] send caps failed', err);
    }
  }

  private async unpublishStream(streamId: string) {
    let changed = false;
    for (const lt of this.localTracks.values()) {
      if (lt.streamId !== streamId) continue;
      // Stop sending without renegotiating the whole session: replaceTrack(null)
      // halts media immediately, and announcePublished() drops it from the
      // directory (published=false) so peers stop pulling it. The entry and its
      // transceiver are KEPT, not deleted: Cloudflare keeps the now-idle track
      // slot (reclaimed when the group disbands and the session closes), so the
      // next publish of this kind reuses it via replaceTrack instead of pushing
      // a duplicate trackName (issue #150).
      try {
        await lt.sender.replaceTrack(null);
      } catch {
        /* noop */
      }
      // A muted mic stays in the directory. Dropping it made every listener
      // close its pull, and the next unmute made all of them pull and
      // renegotiate again before a word got through — so the first second of
      // "unmute and answer" was lost, differently for each listener. Left in
      // place, the pulls stay up (carrying nothing: no packets are sent) and
      // unmuting is just replaceTrack — audible at once, with no pull to wait on.
      // Sending nothing is safe here: a track that has carried media once
      // survives a long pause on Cloudflare (measured: 10 minutes), unlike a
      // slot that never sent a packet (see rtc/silence.ts).
      if (lt.kind === 'mic') {
        lt.streamId = '';
        continue;
      }
      lt.published = false;
      changed = true;
    }
    if (changed) this.announcePublished();
  }

  // Reserve the mic slot before the first pull of a session. A listener who has
  // never published anything has no slot (pushTrack reserves one only with a
  // video push), so their first mic-on was a fresh push: a local re-offer that
  // renegotiates every pulled track and briefly cuts the voices being heard.
  // Reserved here, while nothing is pulled yet, that renegotiation is free and
  // the later mic-on is only a replaceTrack. The slot is fed silence from the
  // start (Cloudflare drops a track whose first packet is late, see
  // rtc/silence.ts); without a silent track we skip it and the mic takes the
  // ordinary push path. Nobody pulls the slot, so it costs uplink only.
  private micSlotRefused = false;
  private async reserveMicSlot(pc: RTCPeerConnection, sid: string) {
    if (this.micSlotRefused || this.localTracks.has('mic')) return;
    const silence = this.silentTrack();
    if (!silence) return;
    const slot = pc.addTransceiver('audio', {
      direction: 'sendonly',
      sendEncodings: this.sendEncodingsFor('mic'),
    });
    await slot.sender.replaceTrack(silence);
    const offer = await pc.createOffer();
    await pc.setLocalDescription({
      type: 'offer',
      sdp: transformSdpForLowLatency(offer.sdp ?? ''),
    });
    const resp = await this.api<TracksResponse>(`/${sid}/tracks/new`, 'POST', {
      sessionDescription: { type: 'offer', sdp: pc.localDescription?.sdp ?? '' },
      tracks: [{ location: 'local', mid: slot.mid, trackName: 'mic' }],
    });
    const pushErr = sfuErrorMessage(resp);
    if (pushErr) throw new Error(`sfu push: ${pushErr}`);
    if (resp.sessionDescription) await pc.setRemoteDescription(resp.sessionDescription);
    if (resp.tracks?.[0]?.errorCode) {
      // Refused: stop feeding it and don't ask again this session.
      this.micSlotRefused = true;
      await slot.sender.replaceTrack(null).catch(() => {});
      return;
    }
    this.localTracks.set('mic', {
      kind: 'mic',
      trackName: 'mic',
      sender: slot.sender,
      streamId: '',
      published: false,
    });
  }

  // Pull several remote tracks (any mix of peers) in ONE tracks/new request and
  // one renegotiation (issue #254). Returns the items the SFU rejected — a
  // request-level errorCode, or a per-track one inside resp.tracks[] — which
  // the caller retries per peer instead of failing the transport (#250).
  // Rejected items are never recorded, so a later directory can re-pull them.
  // Network / renegotiation failures still throw (a transport fault).
  private async pullBatch(items: PullItem[]): Promise<RejectedPull[]> {
    const todo = items.filter((i) => !this.remoteTracks.has(remoteKey(i.userId, i.kind)));
    if (todo.length === 0) return [];
    const pc = await this.ensurePc();
    const sid = await this.ensureSession();
    await this.reserveMicSlot(pc, sid);
    const camRid = this.initialCamRid;

    let resp: TracksResponse;
    try {
      resp = await this.api<TracksResponse>(`/${sid}/tracks/new`, 'POST', {
        tracks: todo.map((i) => ({
          location: 'remote',
          sessionId: i.sessionId,
          trackName: i.trackName,
          // Only the camera is simulcast; let the SFU adapt its layer to our
          // downlink from the first frame (issue #269).
          ...(i.kind === 'cam' ? { simulcast: sfuCamSimulcast(camRid) } : {}),
        })),
      });
    } catch (err) {
      // The request never got through (timeouts / 5xx past every retry) while
      // our media transport is up: the control plane is struggling, the call is
      // not. Rebuilding here cut everyone's working audio and video to fix a
      // pull that had not even started — and changed our session id, making the
      // whole room re-pull us. Nothing was registered yet, so just hand the
      // batch to the per-peer retry and keep the call running.
      if (err instanceof SfuApiError && err.transient && pc.connectionState === 'connected') {
        logNet('sfu-pull-deferred', { err: err.message, tracks: todo.length });
        console.warn('[sfu] pull request failed; retrying per peer', err);
        return todo.map((i) => ({ ...i, error: err.message }));
      }
      throw err;
    }
    const reqErr = sfuErrorMessage(resp);
    if (reqErr) {
      // The whole request was refused, so which track caused it is unknown: pull
      // each one alone, so one stale entry can't hold back everyone else's.
      if (todo.length === 1) {
        console.warn('[sfu] pull rejected', reqErr);
        return [{ ...todo[0], error: reqErr }];
      }
      const rejected: RejectedPull[] = [];
      for (const i of todo) rejected.push(...(await this.pullBatch([i])));
      return rejected;
    }

    // Cloudflare returns, per requested track, the mid it assigned it in the
    // offer SDP it just sent us — the same mid the browser exposes on the
    // transceiver in the 'track' event, so we route ontrack by it.
    const results = matchPullResults(todo, resp.tracks);
    const rejected: RejectedPull[] = [];
    const accepted: { item: PullItem; key: string; mid: string }[] = [];
    todo.forEach((item, idx) => {
      const r = results[idx];
      if ('error' in r) {
        console.warn(`[sfu] pull ${item.trackName} rejected`, r.error);
        rejected.push({ ...item, error: r.error });
        return;
      }
      const key = remoteKey(item.userId, item.kind);
      this.remoteTracks.set(key, {
        userId: item.userId,
        kind: item.kind,
        trackName: item.trackName,
        mid: r.mid,
        streamId: null,
        trackId: null,
        // What the pull above asked for, so re-requesting it is a no-op.
        preferredRid: item.kind === 'cam' ? camRid : null,
      });
      this.midToRemote.set(r.mid, key);
      accepted.push({ item, key, mid: r.mid });
    });

    if (resp.requiresImmediateRenegotiation && resp.sessionDescription) {
      try {
        await pc.setRemoteDescription(resp.sessionDescription);
        const answer = await pc.createAnswer();
        // Same low-latency Opus tuning the mesh applies to every answer. Video
        // codec order is left to the browser: the camera publish is simulcast, for
        // which VP8 is the reliable path — forcing VP9/SVC can break the rids.
        await pc.setLocalDescription({
          type: 'answer',
          sdp: transformSdpForLowLatency(answer.sdp ?? ''),
        });
        const reneg = await this.api<TracksResponse>(`/${sid}/renegotiate`, 'PUT', {
          sessionDescription: { type: 'answer', sdp: pc.localDescription?.sdp ?? '' },
        });
        const renegErr = sfuErrorMessage(reneg);
        if (renegErr) throw new Error(`sfu renegotiate: ${renegErr}`);
      } catch (err) {
        // A failed pull renegotiation is (like a rejected pull, #250) the pulled
        // peers' problem, not our transport's: the SFU offer we tried to answer
        // described tracks that may have just died under a peer's own rebuild.
        // Throwing here reached the op-chain failure path and rebuilt OUR whole
        // session — which changes our session id and forces every other member to
        // re-pull us, so one flaky peer's rebuild rippled a reconnect across the
        // group (the #250 cascade the per-track path already avoids, but the
        // renegotiation step did not). Instead roll the batch's freshly-registered
        // tracks back and hand them to the per-peer retry, escalating to the
        // transport failure path only once those retries are exhausted.
        if (err instanceof StaleSfuOpError) throw err;
        this.assertCurrentOp(); // closeAll ran mid-await: bail as a stale op
        const msg = err instanceof Error ? err.message : String(err);
        logNet('sfu-pull-reneg-failed', { err: msg });
        console.warn('[sfu] pull renegotiation failed; retrying per peer', err);
        for (const a of accepted) {
          this.remoteTracks.delete(a.key);
          this.midToRemote.delete(a.mid);
          rejected.push({ ...a.item, error: `reneg: ${msg}` });
        }
      }
    }
    return rejected;
  }

  private async dropRemote(key: string, opts: { keepTile?: boolean } = {}) {
    const entry = this.remoteTracks.get(key);
    if (!entry) return;
    if (entry.streamId) {
      if (opts.keepTile) this.deferStreamRemoval(key, entry.userId, entry.streamId);
      else this.events.onRemoteStreamRemoved(entry.userId, entry.streamId);
    }
    if (entry.mid) this.midToRemote.delete(entry.mid);
    this.remoteTracks.delete(key);
    // Tell Cloudflare to stop delivering this pulled track and free the local
    // transceiver. Without it every remote cam/screen toggle (drop → re-pull under
    // a fresh mid) leaks a downlink subscription that keeps receiving media. This
    // is cleanup, not call-critical: swallow errors like setPreferredLayer so a
    // failed close never trips the op-chain rebuild. force:true closes
    // immediately without a renegotiation round-trip.
    const mid = entry.mid;
    // Captured before the await: after a closeAll mid-op this.pc may already be
    // a rebuilt PC, whose transceiver with the same mid must not be stopped.
    const pc = this.pc;
    if (mid && this.sessionId && pc) {
      try {
        await this.api<TracksResponse>(`/${this.sessionId}/tracks/close`, 'PUT', {
          tracks: [{ mid }],
          force: true,
        });
      } catch (err) {
        console.warn('[sfu] track close failed', err);
      }
      const tx = pc.getTransceivers().find((t) => t.mid === mid);
      if (tx) {
        try {
          tx.stop();
        } catch {
          /* noop */
        }
      }
    }
  }

  // Keep a dropped peer track's frozen tile up and remove it only if the re-pull
  // (from the peer's new session) hasn't brought that (peer, kind) back within the
  // grace. A re-pull stores a fresh entry under the same key, so `has(key)` means
  // the tile was replaced in place — leave it. Only a key that stayed empty (the
  // peer dropped that kind while rebuilding) gets the deferred removal. Used by
  // dropRemote({ keepTile }) on a peer session change so one flaky peer's rebuild
  // doesn't blink their tile across the whole group (companion to the #254
  // self-rebuild keepTiles sweep).
  private deferStreamRemoval(key: string, userId: string, streamId: string) {
    const gen = this.generation;
    setTimeout(() => {
      if (this.closed || gen !== this.generation) return;
      if (this.remoteTracks.has(key)) return; // re-pulled in place → keep the tile
      this.events.onRemoteStreamRemoved(userId, streamId);
    }, SFU_STALE_STREAM_GRACE_MS);
  }

  private announcePublished() {
    if (!this.sessionId) return;
    // Idle (unpublished) entries are retained for transceiver reuse but must not
    // appear in the directory — peers would otherwise pull a track carrying no
    // media (issue #150).
    const tracks: SfuTrack[] = [...this.localTracks.values()]
      .filter((l) => l.published)
      .map((l) => ({ kind: l.kind, trackName: l.trackName }));
    this.events.onPublished(this.sessionId, tracks);
  }
}

function sameLayers(a: SimulcastLayer[], b: SimulcastLayer[]): boolean {
  return (
    a.length === b.length &&
    a.every(
      (l, i) =>
        l.rid === b[i].rid &&
        l.maxBitrate === b[i].maxBitrate &&
        l.maxFramerate === b[i].maxFramerate &&
        l.scaleResolutionDownBy === b[i].scaleResolutionDownBy,
    )
  );
}

function sameCap(
  a: { maxBitrate: number; maxFramerate: number },
  b: { maxBitrate: number; maxFramerate: number },
): boolean {
  return a.maxBitrate === b.maxBitrate && a.maxFramerate === b.maxFramerate;
}
