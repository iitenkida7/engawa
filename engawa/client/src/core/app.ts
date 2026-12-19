import { isAloneWithMediaOn, stepAloneMedia } from '@/core/alone-media';
import BackgroundTicker from '@/core/background-ticker?worker';
import { getLang, t } from '@/core/i18n';
import {
  BACKGROUND_TICK_INTERVAL_MS,
  computeFrameDt,
  shouldConfirmUnload,
  shouldRunFrame,
} from '@/core/lifecycle';
import { setMediaToken } from '@/core/media-auth';
import { logNet, QUALITY_SAMPLE_INTERVAL_MS } from '@/core/netlog';
import { NetworkClient } from '@/core/network';
import { isInitiator } from '@/core/proximity';
import {
  computeReconnectDelay,
  RECONNECT_MAX_MS,
  RECONNECT_STEADY_AFTER_ATTEMPTS,
} from '@/core/reconnect';
import { evaluateBoot, ReloadBanner } from '@/core/reload';
import { resolveShortcut } from '@/core/shortcuts';
import {
  isSupersededTab,
  loadClientId,
  markActiveTab,
  showReplacedOverlay,
} from '@/core/tab-identity';
import {
  type CamReceipt,
  type GroupMethod,
  type Outfit,
  PLAYER_RADIUS,
  type Player,
  type PlayerStatus,
  POSITION_SEND_INTERVAL_MS,
  REACTION_DEBOUNCE_MS,
  REACTION_EMOJIS,
  type ServerMessage,
  type SfuTrack,
} from '@/core/types';
import { SceneCompositor } from '@/media/compositor';
import { MediaManager } from '@/media/media';
import { RecorderManager } from '@/media/recorder';
import { TranscriberManager } from '@/media/transcriber';
import {
  computeCamEncoding,
  computeScreenEncoding,
  computeSfuCamRid,
  initialSfuCamRid,
  isHeldSpeaking,
  shouldPauseCamPull,
} from '@/rtc/cam-bitrate';
import { CamDelivery, ReceiptSender } from '@/rtc/cam-delivery';
import { diagnoseConns, peerQualityRows } from '@/rtc/diag';
import { MeshRecovery } from '@/rtc/mesh-recovery';
import {
  applyNetTierToCam,
  applyNetTierToScreen,
  classifyDownlink,
  classifySample,
  classifyUplink,
  INITIAL_TIER_STATE,
  type NetTier,
  sfuCamLayersForTier,
  sfuScreenCapForTier,
  TIER3_DEEP_SAMPLES,
  type TierState,
  updateTierState,
} from '@/rtc/netquality';
import { type RtcConn, summarizeConnQuality } from '@/rtc/rtcstats';
import { SFU_UPSTREAM_ID, SfuManager } from '@/rtc/sfu';
import { localPublishRoute, partitionMembers } from '@/rtc/sfu-logic';
import { SfuRecovery } from '@/rtc/sfu-recovery';
import { computeJitterTargetMs } from '@/rtc/tune';
import { WebRtcManager } from '@/rtc/webrtc';
import type { AvatarEditor } from '@/ui/avatar-editor';
import { DebugConsole } from '@/ui/debug-console';
import { DesktopNotifier, isBackgrounded, knockAlertLevel } from '@/ui/desktop-notify';
import { KeyHelpPanel } from '@/ui/keyhelp';
import { KnockController } from '@/ui/knock';
import { Toasts } from '@/ui/notify';
import { NotifyHelpPanel } from '@/ui/notify-help';
import { loadProfileImage } from '@/ui/profile-image';
import { isPttKey, PTT_KEY } from '@/ui/ptt';
import { ReactionToasts } from '@/ui/reaction-toast';
import { RecIndicator } from '@/ui/rec-indicator';
import { newRecReminderState, stepRecReminder } from '@/ui/rec-reminder';
import { RemoteMediaView } from '@/ui/remote-media';
import { RosterPanel } from '@/ui/roster';
import { SoundManager } from '@/ui/sounds';
import { StatusMenu } from '@/ui/status-menu';
import { type MediaSink, ToolbarController } from '@/ui/toolbar';
import { sessionLabel, TranscriptPanel } from '@/ui/transcript';
import { loadGroqKey, TranscriptSetup } from '@/ui/transcript-setup';
import { CanvasRenderer } from '@/world/canvas';
import { OUTFIT_COUNTS } from '@/world/character';
import { InputManager } from '@/world/input';
import { MovementController } from '@/world/movement';
import { normalizeOutfit } from '@/world/outfit';
import { PlayerState } from '@/world/player';
import {
  callZoneAt,
  canOccupy,
  findAdjacentSpawn,
  findWalkableSpawn,
  isDeskSeat,
  isMeetingRoom,
  isMeetingZone,
  wallBetween,
  zoneAt,
} from '@/world/tilemap';

// How long after a peer logs in their first proximity entry is treated as a login
// (chime suppressed) rather than a walk-up. Covers the join → group-negotiation
// gap; after it, walking into range chimes normally.
const JOIN_CHIME_GRACE_MS = 2500;
// How long a roster click keeps the camera on someone before it returns to self.
const LOCATE_MS = 10_000;
// Players within this distance (px) are checked for a wall in between: just past the
// server's disconnect radius (150), beyond which a pair is never in one call anyway.
const OCCLUSION_CHECK_RADIUS = 160;

// Persist our own position so next login returns us to "our usual spot" (the
// server honours it only when it's still clear of others). Saved at most this
// often to keep localStorage writes cheap.
const POS_STORAGE_KEY = 'engawa-pos';
const POS_SAVE_INTERVAL_MS = 3000;
// Open menus and dialogs that sit on top of the meeting view. While one shows,
// Esc is not taken as "back to the map" (see the 'map-view' shortcut).
const ESC_OWNERS = [
  '.device-menu:not(.hidden)',
  '#avatar-editor:not(.hidden)',
  '#transcript-setup:not(.hidden)',
  '#notify-help:not(.hidden)',
  '#keyhelp:not(.hidden)',
].join(', ');

// Top-level orchestrator: owns the game loop (movement, position sync, proximity
// calls), routes server messages, and wires the subsystems together. The DOM /
// media panels live in RemoteMediaView and the toolbar in ToolbarController;
// this class only coordinates them and holds the authoritative player map.
export class App {
  private canvas: HTMLCanvasElement;
  private renderer: CanvasRenderer;
  private input: InputManager;
  private net: NetworkClient;
  private media: MediaManager;
  private rtc: WebRtcManager;
  private sfu: SfuManager;
  private mediaSink: MediaSink;
  private recorder: RecorderManager;
  private recIndicator = new RecIndicator();
  private compositor: SceneCompositor;
  private view: RemoteMediaView;
  private toolbar: ToolbarController;
  private statusMenu: StatusMenu;
  private debug: DebugConsole;
  private transcriber: TranscriberManager;
  private transcriptPanel = new TranscriptPanel();
  private transcriptSetup = new TranscriptSetup();
  // Peers who announced they are transcribing. Drives the button badge and
  // stops us starting a second, duplicate transcription of the same call.
  private transcribingPeers = new Set<string>();
  // Groq limits this run already told the user about: while one holds, every
  // queued segment hits the same 429, and once per limit is enough.
  private rateLimitsNotified = new Set<string>();
  private toasts = new Toasts();
  private reactionToasts = new ReactionToasts();
  private roster = new RosterPanel({
    getPlayers: () => this.players,
    onLocate: (userId) => this.locatePlayer(userId),
    onGoTo: (userId) => this.goToPlayer(userId),
    onCall: (userId) => this.knocks.request(userId),
  });
  private keyHelp = new KeyHelpPanel();
  private notifyHelp = new NotifyHelpPanel(() => void this.testDesktopNotify());
  private sounds = new SoundManager();
  private desktopNotifier = new DesktopNotifier();
  private knocks: KnockController;
  private editor: AvatarEditor;

  private myId: string = '';
  private me: PlayerState | null = null;
  // When the current "alone on the open floor with media on" stretch started,
  // or null while the timer is not running (#426). Reset by anything that ends
  // it — someone joining the call, stepping into a room, the media going off.
  private aloneMediaSince: number | null = null;
  private players = new Map<string, PlayerState>();

  private lastSent = 0;
  private lastSentX = 0;
  private lastSentY = 0;
  private lastSentVx = 0;
  private lastSentVy = 0;

  private movement = new MovementController();

  // The roster row the user last clicked: that avatar gets a highlight ring on
  // the map. Cleared when the player leaves or the same row is clicked again.
  private focusedId: string | null = null;
  // Pending "return to self" after a roster locate (see locatePlayer).
  private locateTimer: ReturnType<typeof setTimeout> | null = null;

  // Track which peers were in proximity last frame (for chime on enter/leave)
  private inProximity = new Set<string>();
  // Previous frame's zone id (null = open floor), so update() can spot the step
  // out of a room and stop transcription (#364). Same prev-state-diff shape as
  // `inProximity` above.
  private lastZoneId: string | null = null;
  // userId → the time they joined, kept briefly so we can SUPPRESS the proximity
  // enter chime for someone who just logged in near us (that's a login, not a
  // walk-up). Walk-ups and room transitions still chime. Expires after the grace.
  private justJoined = new Map<string, number>();
  // Peers who have announced they're recording (privacy). Only those currently in
  // our call drive the record-button badge; pruned when they leave the call.
  private recordingPeers = new Set<string>();
  // Meeting-room "start recording?" reminder (opt-in) and its open toast.
  private recReminder = newRecReminderState();
  private recReminderDismiss: (() => void) | null = null;
  private myStatus: PlayerStatus = 'online';

  // Server-driven transport for our current proximity group. 'mesh' uses the
  // per-peer WebRtcManager; 'sfu' routes everything through Cloudflare Realtime
  // via SfuManager. Per group the switch is a one-way latch (issues #77/#78):
  // outdoor clusters promote at 4 and never demote until the group disperses;
  // meeting rooms start as SFU. Membership for BOTH methods comes from the
  // server's group-update (the connected component), so a mesh client meshes
  // with every group member — not just peers inside its own radius.
  private currentMethod: GroupMethod = 'mesh';
  // Other members of our current mesh group (excludes self). Empty when SFU.
  private meshMembers = new Set<string>();
  private sfuMembers = new Set<string>();
  // Group peers whose track directory we've handed to SfuManager, so we can drop
  // them when they leave the group.
  private knownSfuPeers = new Set<string>();
  // Last announced track directory per group peer (issue #186). The server only
  // relays directories on group changes / publishes, so a transport rebuild
  // re-feeds them from this cache instead of waiting for a topology change.
  private sfuDirectory = new Map<string, { sessionId: string; tracks: SfuTrack[] }>();

  // SFU transport rebuild with backoff (issue #254; see onSfuFailed).
  private sfuRecovery: SfuRecovery;

  // Speaker-aware send policy. `lastLoudAtMs` is the last frame our mic was loud
  // (drives the post-speech hold). The computed camera encoding / screen bitrate
  // are pushed to the WebRtcManager each frame, which no-ops when unchanged.
  private lastLoudAtMs: number | null = null;
  // Last speaking state we broadcast to the workspace (so others see our on-map
  // speech bubble). Sent only on transition, debounced via the post-speech hold.
  private lastSpeakingSent = false;
  // Throttle for persisting our position to localStorage (next-login spawn).
  private lastPosSaveAt = 0;

  // The server's boot id from the first welcome. A different id on a later
  // welcome (after a reconnect) means the server restarted/redeployed — see the
  // welcome handler and reload.ts.
  private serverBootId: string | null = null;
  private reloadBanner = new ReloadBanner();

  // Session-resume token from the last welcome (issue #187). Sent with the next
  // join; within the server's grace window the reconnect keeps our userId,
  // position and group, so calls survive a signaling blip. Memory-only — a page
  // reload starts fresh on purpose.
  private myResumeToken: string | null = null;

  // When the tab / each remote tile went out of view (see updateCamPulls).
  private pageHiddenSince: number | null = null;
  private tileHiddenSince = new Map<string, number>();
  // Throttle for SFU simulcast layer re-selection (see updateSfuLayers).
  private lastLayerUpdate = 0;
  // Throttle + last-sent value for the behind-a-wall report (see updateOcclusion).
  private lastOcclusionAt = 0;
  private occludedKey = '';
  // Throttle for the remote-video stall check (#312, see RemoteMediaView.tickStalls).
  private lastStallTick = 0;
  // Who sees our camera, and what we told others about theirs (tickCamDelivery).
  private camDelivery = new CamDelivery();
  private receiptSender = new ReceiptSender();
  private camOnAt: number | null = null;

  // Call-quality sampling (issue #182): every QUALITY_SAMPLE_INTERVAL_MS the
  // active transport's stats are folded into one QualitySample and appended to
  // the connection log. The sample also drives the bandwidth adaptation (#185):
  // one hysteresis state machine per direction — the uplink tier shrinks what
  // we send, the downlink tier picks the layers we receive. Video is never
  // switched off for bandwidth. `upTier3Samples` counts how long the uplink has
  // sat at tier 3, to take its deeper second step.
  private lastQualitySampleAt = 0;
  private upTierState: TierState = INITIAL_TIER_STATE;
  private downTierState: TierState = INITIAL_TIER_STATE;
  private upTier3Samples = 0;

  // Mesh-peer rebuilds with backoff (issue #184), pumped from tickNetwork.
  private meshRecovery: MeshRecovery;

  // Background ticker: a Worker that keeps update() running while the tab is
  // hidden (requestAnimationFrame is paused there). Created in start(); the
  // visible/hidden handover lives in the loop and onWorkerTick.
  private bgTicker: Worker | null = null;
  // Guards beforeunload/visibilitychange registration so an auth-error retry
  // (start() called again) doesn't stack duplicate window listeners.
  private lifecycleReady = false;
  // Guards the rAF loop so an auth-error retry (start() called again) doesn't
  // stack a second requestAnimationFrame chain that double-drives step()/render.
  private loopStarted = false;
  // Set by dispose() to stop the rAF loop from rescheduling itself.
  private disposed = false;
  // Duplicate tabs (one browser = one avatar, newest tab wins): the browser id
  // sent on join, this page's own id, and whether a newer tab replaced us —
  // after which nothing reconnects.
  private readonly clientId = loadClientId();
  private readonly tabId = crypto.randomUUID();
  private replaced = false;

  // Global listeners are held as stable references so dispose() can detach them
  // (an inline arrow can't be removed). See issue #127.
  private onCanvasDblClick = (e: MouseEvent) => this.handleCanvasDblClick(e);
  private onCanvasClick = (e: MouseEvent) => this.handleCanvasClick(e);
  private avatarMenuEl = document.getElementById('avatar-menu') as HTMLDivElement;
  private onShortcutKey = (e: KeyboardEvent) => this.handleShortcutKey(e);
  private onPttKeyUp = (e: KeyboardEvent) => {
    if (e.key !== PTT_KEY) return;
    // A focused button "clicks" on Space keyup; don't let releasing PTT press it.
    if (this.toolbar.pttActive() && !isTypingTarget(e.target)) e.preventDefault();
    this.toolbar.setPttHeld(false);
  };
  private onPttRelease = () => this.toolbar.setPttHeld(false);
  private onBeforeUnload = (e: BeforeUnloadEvent) => {
    // Closing the tab mid-recording: download what has been recorded so far
    // right now, synchronously (#315). This is the only unload-time hook from
    // which Chromium still lets a download start; see RecorderManager.
    this.recorder.saveSnapshot();
    if (!shouldConfirmUnload(this.me !== null)) return;
    // Setting returnValue is what triggers the browser's native confirm dialog;
    // the text is ignored by modern browsers but assignment is still required.
    e.preventDefault();
    e.returnValue = '';
  };
  private onVisibilityChange = () => {
    // Bun keeps the socket alive with protocol pings, but a long background
    // stint can still drop it. On return, reconnect immediately (clearing any
    // pending backoff) rather than waiting on the retry deadline. A half-open
    // socket (isConnected() still true) is caught by the heartbeat within its
    // pong timeout — the loop resumes with the tab.
    if (!document.hidden && !this.authFailed && !this.net.isConnected()) {
      this.manualReconnect();
    }
    // Drop / restore the SFU camera layers right away rather than on the next
    // ~1s layer tick (issue #269).
    this.updateSfuLayers();
    // Back in front: clear the title badge and surface knocks missed while
    // hidden (#140).
    if (!document.hidden) {
      this.desktopNotifier.clearBadge();
      this.knocks.onVisible();
    }
  };
  // Back in front without a visibility change (we were visible but unfocused —
  // another window had focus): the knock badge has been seen, so drop it (#321).
  private onWindowFocus = () => {
    this.desktopNotifier.clearBadge();
  };
  // The OS reported connectivity is back: reconnect a dropped socket right away
  // (the backoff may still be waiting out a long delay), or probe a socket that
  // looks open — if the outage killed it, the missing pong force-closes it and
  // the normal reconnect path takes over (issue #183).
  private onOnline = () => {
    logNet('net-online');
    if (this.authFailed) return;
    if (!this.net.isConnected()) this.manualReconnect();
    else this.net.pingNow();
  };
  // The OS reported connectivity is gone. The socket is dead either way; tear it
  // down now so the reconnect loop (and its toast) starts immediately instead of
  // waiting for the heartbeat to time out.
  private onOffline = () => {
    logNet('net-offline');
    this.net.forceClose();
  };

  constructor(opts: { canvas: HTMLCanvasElement; editor: AvatarEditor }) {
    this.canvas = opts.canvas;
    this.editor = opts.editor;
    this.renderer = new CanvasRenderer(this.canvas);
    // One-button camera controls (#231): zoom to self / fit the whole map.
    document
      .getElementById('btn-zoom-self')
      ?.addEventListener('click', () => this.renderer.zoomToSelf());
    document
      .getElementById('btn-zoom-fit')
      ?.addEventListener('click', () => this.renderer.zoomToFit());
    this.input = new InputManager();
    this.media = new MediaManager();
    this.recorder = new RecorderManager();
    this.compositor = new SceneCompositor();

    this.view = new RemoteMediaView({
      players: this.players,
      media: this.media,
      recorder: this.recorder,
      getMyId: () => this.myId,
      sendAnnotation: (m) => this.net.send({ type: 'annotate', ...m }),
      onAutoplayBlocked: (unlock) => {
        this.dismissAutoplayToast?.();
        this.dismissAutoplayToast = this.toasts.action(
          t('app.autoplayBlocked'),
          [{ label: t('app.autoplayEnable'), primary: true, onClick: unlock }],
          0,
        );
      },
      onAutoplayUnlocked: () => {
        this.dismissAutoplayToast?.();
        this.dismissAutoplayToast = null;
      },
    });

    this.net = new NetworkClient({
      onMessage: (m) => this.onServerMessage(m),
      onOpen: () => this.onOpen(),
      onClose: () => this.onClose(),
    });

    this.rtc = new WebRtcManager(this.media, {
      onSignal: (toUserId, data) => {
        this.net.send({ type: 'signal', to: toUserId, data });
      },
      onStreamMeta: (toUserId, streamId, kind) => {
        this.net.send({ type: 'stream-meta', to: toUserId, streamId, kind });
      },
      onRemoteStream: (userId, stream, kind) => this.view.attachRemoteStream(userId, stream, kind),
      onRemoteStreamRemoved: (userId, streamId) => this.view.detachRemoteStream(userId, streamId),
      onPeerClosed: (userId) => {
        this.view.removePeer(userId);
        // A peer that died while still in our group gets rebuilt (issue #184);
        // one that left the group has its recovery state dropped.
        this.meshRecovery.onPeerClosed(userId);
      },
      onPeerConnected: (userId) => this.meshRecovery.onPeerConnected(userId),
      onPeerIceState: (userId, state) => this.meshRecovery.onIceState(userId, state),
    });

    this.meshRecovery = new MeshRecovery({
      getMyId: () => this.myId,
      isMeshMember: (userId) => this.currentMethod === 'mesh' && this.meshMembers.has(userId),
      hasPeer: (userId) => this.rtc.hasPeer(userId),
      isPeerReady: (userId) => this.rtc.isPeerReady(userId),
      createPeer: (userId, initiator) => void this.rtc.createPeer(userId, initiator),
      closePeer: (userId) => this.rtc.closePeer(userId),
      sendRestart: (userId) => this.net.send({ type: 'rtc-restart', to: userId }),
    });

    // SFU transport. Shares the same remote-media event surface as the mesh, so
    // tiles / recording need no changes. onPublished announces our published
    // track directory to the server for relay; onFailed rebuilds the transport.
    this.sfu = new SfuManager({
      onRemoteStream: (userId, stream, kind) => this.view.attachRemoteStream(userId, stream, kind),
      onRemoteStreamRemoved: (userId, streamId) => this.view.detachRemoteStream(userId, streamId),
      onPeerClosed: (userId) => this.view.removePeer(userId),
      onPublished: (sessionId, tracks) => this.net.send({ type: 'sfu-publish', sessionId, tracks }),
      onFailed: () => this.onSfuFailed(),
      onConnected: () => this.sfuRecovery.onConnected(),
    });

    this.sfuRecovery = new SfuRecovery({
      closeKeepTiles: () => this.sfu.closeAll({ keepTiles: true }),
      rebuild: () => this.rebuildSfu(),
      setReconnecting: (on) => this.view.setReconnecting(on),
      detachStream: (userId, streamId) => this.view.detachRemoteStream(userId, streamId),
      showNotice: () => this.toasts.action(t('app.sfuReconnecting'), [], 0),
    });

    // Routes the toolbar's publish/unpublish to whichever transport is active.
    // Publishes are held back while an SFU rebuild is pending (#258, see
    // localPublishRoute); an unpublish is safe either way (the closed op chain
    // skips it, and the rebuild only publishes live streams).
    this.mediaSink = {
      addLocalStream: (stream, kind) => {
        const route = localPublishRoute(this.currentMethod, this.sfuRecovery.pending);
        if (route === 'mesh') this.rtc.addLocalStream(stream, kind);
        else if (route === 'sfu') this.sfu.addLocalStream(stream, kind);
      },
      removeLocalStream: (stream) =>
        (this.currentMethod === 'sfu' ? this.sfu : this.rtc).removeLocalStream(stream),
      replaceLocalStream: (oldStream, newStream, kind) => {
        const route = localPublishRoute(this.currentMethod, this.sfuRecovery.pending);
        if (route === 'mesh') this.rtc.replaceLocalStream(oldStream, newStream, kind);
        else if (route === 'sfu') this.sfu.replaceLocalStream(oldStream, newStream, kind);
      },
    };

    // Live transcription (Groq Whisper). One tap per speaker, posted straight
    // from the browser to the API with the user's own key — our server only ever
    // sees the resulting text, and only to relay it to the same call.
    this.transcriber = new TranscriberManager({
      getApiKey: () => loadGroqKey(),
      getLanguage: () => getLang(),
      isSpeaking: (userId) => this.players.get(userId)?.isSpeaking ?? false,
      onTranscript: (speakerId, text, at) => this.onOwnTranscript(speakerId, text, at),
      onError: (message, fatal) => {
        // Transient failures already retried inside; only a rejected key is
        // worth interrupting for, and it stops the run.
        if (!fatal) {
          console.warn('[transcript]', message);
          return;
        }
        this.toasts.error(t('transcript.authError'));
        this.transcriptPanel.endLive();
        this.net.send({ type: 'transcribing', transcribing: false });
        this.toolbar.refresh();
        this.transcriptSetup.open(() => void this.startTranscribing());
      },
      onRateLimited: ({ kind, waitSec }) => {
        // A wait under a minute (the per-minute limit in a busy call) clears
        // through the retries before anyone would notice the delay.
        if (waitSec !== null && waitSec < 60) return;
        const key = kind ?? '';
        if (this.rateLimitsNotified.has(key)) return;
        this.rateLimitsNotified.add(key);
        const what = kind ? t(`transcript.limit.${kind}`) : t('transcript.limit.unknown');
        const minutes = waitSec === null ? null : Math.ceil(waitSec / 60);
        const wait =
          minutes === null
            ? t('transcript.wait.unknown')
            : minutes >= 120
              ? t('transcript.wait.hours', { n: Math.round(minutes / 60) })
              : t('transcript.wait.minutes', { n: minutes });
        this.toasts.error(t('transcript.rateLimited', { what, wait }), 12_000);
      },
    });
    // Follow remote mics as people join and leave the call.
    this.view.setOnRemoteAudio((userId, stream) => {
      if (stream) this.transcriber.addStream(userId, stream);
      else this.transcriber.removeStream(userId);
    });

    this.toolbar = new ToolbarController({
      media: this.media,
      rtc: this.mediaSink,
      recorder: this.recorder,
      compositor: this.compositor,
      view: this.view,
      toasts: this.toasts,
      broadcastStatus: () => this.broadcastStatus(),
      getMe: () => this.me,
      onReaction: (emoji) => this.sendReaction(emoji),
      // Tell the call we started/stopped recording (privacy notice to peers).
      onRecordingChange: (recording) => this.net.send({ type: 'recording', recording }),
      // The 🧍 avatar editor and 🐛 debug console both live in the toolbar's "⋯"
      // menu now; reopening the character maker in-room relays the new outfit to
      // peers (see onOutfitApplied).
      onOpenAvatar: () =>
        this.editor.open({
          onApply: (o) => this.onOutfitApplied(o),
          onProfileImage: (img) => this.onProfileImageApplied(img),
          name: this.me?.name ?? this.joinedName,
        }),
      onOpenShortcuts: () => this.keyHelp.toggle(),
      onTestNotify: () => void this.testDesktopNotify(),
      // The 🐛 debug console lives in the toolbar's "⋯" menu (issue #113). These
      // resolve lazily on click, so referencing this.debug (built below) is fine.
      toggleDebug: () => this.debug.toggle(),
      isDebugOpen: () => this.debug.isOpen(),
      onToggleTranscript: () => this.toggleTranscript(),
      isTranscribing: () => this.transcriber.active,
      onOpenTranscriptSettings: () => this.transcriptSetup.open(),
      getTranscribingPeerNames: () => this.transcribingPeerNames(),
      getTranscripts: () => {
        const shownId = this.transcriptPanel.shownId();
        return this.transcriptPanel.list().map((s) => ({
          id: s.id,
          label: sessionLabel(s),
          shown: s.id === shownId && this.transcriptPanel.isOpen(),
        }));
      },
      onOpenTranscript: (id) => this.transcriptPanel.show(id),
    });

    // Self-status menu, triggered from the toolbar's status button.
    this.statusMenu = new StatusMenu({
      getStatus: () => this.myStatus,
      onSetStatus: (status) => this.setStatus(status),
      notify:
        this.desktopNotifier.permission() === 'unsupported'
          ? null
          : {
              isOn: () => this.desktopNotifier.isEnabled(),
              onToggle: () => void this.toggleDesktopNotify(),
            },
    });

    // Knock (call-request) feature: owns its own pending/cooldown state. App
    // forwards avatar clicks and the knock/knock-reply server messages here.
    this.knocks = new KnockController({
      players: this.players,
      send: (msg) => this.net.send(msg),
      toasts: this.toasts,
      sounds: this.sounds,
      goTo: (userId) => this.goToPlayer(userId),
    });

    // Debug console (opened from the toolbar's "⋯" menu): polls the active
    // transport's getStats while open and lists each connection's send/recv
    // rates. resolveName turns a peer id into the roster name; '' (unknown) lets
    // the console fall back to the id.
    this.debug = new DebugConsole({
      collect: () => this.collectRtcStats(),
      resolveName: (id) => this.players.get(id)?.name ?? '',
    });

    // Media changes refresh both the toolbar buttons and the self preview;
    // recorder changes only touch the toolbar.
    this.media.on(() => {
      this.toolbar.refresh();
      this.view.refreshSelfPreview();
      // micStream is a different object after a toggle or device switch, so the
      // tap has to be re-pointed (addStream replaces an existing one).
      if (this.media.micStream) this.transcriber.addStream(this.myId, this.media.micStream);
      else this.transcriber.removeStream(this.myId);
    });
    // Recorder changes also drive the persistent "recording" pill + tab title
    // (#315), so a forgotten stop is visible before the tab gets closed.
    this.recorder.on(() => {
      this.toolbar.refresh();
      if (this.recorder.recording) this.recIndicator.show(this.recorder.startedAt);
      else this.recIndicator.hide();
    });
    this.view.refreshSelfPreview();

    // Double-click the map to walk to that point (A* around walls, boosted speed).
    this.canvas.addEventListener('dblclick', this.onCanvasDblClick);
    this.canvas.addEventListener('click', this.onCanvasClick);

    // Keyboard shortcuts: reactions on 1–6 (issue #23) plus the media/view
    // toggles (issue #297, re-laid-out in #302). Ignored while typing in a
    // field, and key-repeat is dropped so holding a key doesn't spam.
    window.addEventListener('keydown', this.onShortcutKey);
    // Push-to-talk release. Unconditional (like world/input.ts): the key may be
    // let go after focus moved into a text field, and a missed keyup would leave
    // the mic open. Losing window focus releases it too.
    window.addEventListener('keyup', this.onPttKeyUp);
    window.addEventListener('blur', this.onPttRelease);
  }

  // Run a keyboard shortcut. The key → action table lives in core/shortcuts.ts
  // (pure, tested); this only performs the action it returns. Rapid presses are
  // safe: reactions are debounced in sendReaction and the rest are toggles.
  private handleShortcutKey(e: KeyboardEvent) {
    // Only once we're on the map: before that the join overlay owns the keyboard.
    if (!this.me) return;
    // Skipped while typing, same guard as world/input.ts and the Esc handler in
    // ui/remote-media.ts — 'm' in a message is an 'm', not "mute".
    if (isTypingTarget(e.target)) return;
    // Push-to-talk: hold Space = transmit (the keyup / blur handlers release
    // it). preventDefault stops Space scrolling the page or pressing a focused
    // button; auto-repeat keydowns are swallowed too.
    if (this.toolbar.pttActive() && isPttKey(e)) {
      e.preventDefault();
      if (!e.repeat) this.toolbar.setPttHeld(true);
      return;
    }
    const hit = resolveShortcut(e);
    if (!hit) return;
    switch (hit.action) {
      case 'reaction':
        this.sendReaction(REACTION_EMOJIS[hit.index]);
        break;
      case 'meeting-view':
        this.view.toggleMeetingView();
        break;
      case 'map-view':
        // Esc is everyone's "close this": leave it to whatever claimed it (key
        // help, a maximized window) or is open on top (a menu, a dialog).
        if (e.defaultPrevented || document.querySelector(ESC_OWNERS)) break;
        this.view.showMapView();
        break;
      case 'zoom':
        this.renderer.toggleZoom();
        break;
      case 'mic':
        void this.toolbar.toggleMic();
        break;
      case 'cam':
        void this.toolbar.toggleCam();
        break;
      case 'screen':
        void this.toolbar.toggleScreen();
        break;
      case 'record':
        this.toolbar.toggleRecord();
        break;
      case 'roster':
        this.roster.toggle();
        break;
      case 'help':
        this.keyHelp.toggle();
        break;
    }
  }

  private handleCanvasDblClick(e: MouseEvent) {
    if (!this.me) return;
    e.preventDefault();
    const world = this.renderer.screenToWorld(e.clientX, e.clientY, this.me);
    // Snap a click on a wall/desk to the nearest walkable tile.
    const goal = findWalkableSpawn(world.x, world.y, PLAYER_RADIUS);
    this.movement.walkTo(this.me, goal);
  }

  // Single click: if it landed on another avatar (body or name), open the action
  // menu (go to them / call); otherwise dismiss any open menu.
  private handleCanvasClick(e: MouseEvent) {
    if (!this.me) return;
    const world = this.renderer.screenToWorld(e.clientX, e.clientY, this.me);
    const hit = this.playerAt(world.x, world.y);
    if (hit && !hit.isSelf) this.openAvatarMenu(hit.userId, e.clientX, e.clientY);
    else this.hideAvatarMenu();
  }

  // The player whose avatar (or name label just below it) contains world (x,y),
  // nearest first. Returns null on empty floor.
  private playerAt(x: number, y: number): PlayerState | null {
    let best: PlayerState | null = null;
    let bestD = Infinity;
    for (const p of this.players.values()) {
      // Covers the avatar body plus the name label now sitting above its head.
      const withinX = Math.abs(p.x - x) <= PLAYER_RADIUS + 6;
      const withinY = y >= p.y - PLAYER_RADIUS - 32 && y <= p.y + PLAYER_RADIUS + 8;
      if (!withinX || !withinY) continue;
      const d = Math.hypot(p.x - x, p.y - y);
      if (d < bestD) {
        bestD = d;
        best = p;
      }
    }
    return best;
  }

  // Popover with "go there" / "call" for the clicked avatar, placed at the cursor.
  private openAvatarMenu(userId: string, clientX: number, clientY: number) {
    const p = this.players.get(userId);
    if (!p) return;
    this.focusedId = userId;
    const menu = this.avatarMenuEl;
    menu.replaceChildren();
    const go = document.createElement('button');
    go.className = 'device-item';
    go.textContent = t('avatar.goto');
    go.addEventListener('click', (ev) => {
      ev.stopPropagation();
      this.hideAvatarMenu();
      this.goToPlayer(userId);
    });
    const call = document.createElement('button');
    call.className = 'device-item';
    call.textContent = t('avatar.knock');
    call.addEventListener('click', (ev) => {
      ev.stopPropagation();
      this.hideAvatarMenu();
      this.knocks.request(userId);
    });
    menu.append(go, call);
    menu.style.left = `${clientX}px`;
    menu.style.top = `${clientY}px`;
    menu.style.right = 'auto';
    menu.style.bottom = 'auto';
    menu.classList.remove('hidden');
  }

  // Roster click: show where that person is. The camera glides to them and they
  // get the highlight ring; after LOCATE_MS the view returns to self (unless the
  // user has taken the camera over meanwhile). Clicking yourself just recenters.
  private locatePlayer(userId: string) {
    const p = this.players.get(userId);
    if (!p) return;
    if (this.locateTimer) clearTimeout(this.locateTimer);
    this.locateTimer = null;
    if (p.isSelf) {
      this.renderer.recenter();
      this.focusedId = null;
      return;
    }
    this.focusedId = userId;
    this.renderer.panTo(p.x, p.y);
    this.locateTimer = setTimeout(() => {
      this.locateTimer = null;
      this.renderer.endLocate();
      if (this.focusedId === userId) this.focusedId = null;
      this.roster.select(null);
    }, LOCATE_MS);
  }

  private hideAvatarMenu() {
    this.avatarMenuEl.classList.add('hidden');
    this.focusedId = null;
  }

  // Walk self over to a walkable tile next to that player (reusing the click-to-
  // move A*), so getting into call range is one click. Invoked from the avatar
  // action menu ("そこへ行く").
  private goToPlayer(userId: string) {
    if (!this.me) return;
    const target = this.players.get(userId);
    if (!target || target.isSelf) return;
    // Stop *beside* them, not on their tile: tile collision ignores player
    // occupancy, so targeting their exact position lands us overlapping (which
    // read as "teleported onto them" on a knock-accept). One tile away still
    // connects via proximity (#263 follow-up).
    const goal = findAdjacentSpawn(target.x, target.y, this.me.x, this.me.y, PLAYER_RADIUS);
    if (!this.movement.walkTo(this.me, goal)) return;
    // Keep them highlighted while walking over so they're easy to spot.
    this.focusedId = userId;
  }

  private joinedName = '';
  private joinedPassword = '';
  // Entry ticket, in entry-token mode (core/entry-token.ts). '' otherwise. Held
  // for the session because every reconnect re-joins and must present it again.
  private joinedEntryToken = '';

  start(name: string, password: string, entryToken = '') {
    this.joinedName = name;
    this.joinedPassword = password;
    this.joinedEntryToken = entryToken;
    // No permission prompt on join: if notifications aren't already allowed the
    // toggle starts OFF, and turning it on runs the test + fix-it flow.
    this.desktopNotifier.syncOnJoin();
    this.net.connect();
    // Guard like startBackgroundTicker/setupLifecycle: an auth-error retry calls
    // start() again on the same App, and a second rAF chain would double-drive
    // the loop for the rest of the session.
    if (!this.loopStarted) {
      this.loopStarted = true;
      requestAnimationFrame(this.loop);
    }
    this.startBackgroundTicker();
    this.setupLifecycle();
  }

  // Keep the simulation alive in a hidden tab. While visible, requestAnimationFrame
  // drives update()+render(). When the tab is backgrounded the browser pauses rAF,
  // so a Worker timer (immune to background throttling) drives update() only — no
  // render, since nothing is on screen. document.hidden picks the single active
  // driver each tick, so the two never double-step.
  private startBackgroundTicker() {
    if (this.bgTicker) return;
    this.bgTicker = new BackgroundTicker();
    this.bgTicker.onmessage = () => {
      if (document.hidden) this.step(performance.now(), false);
    };
    this.bgTicker.postMessage({ intervalMs: BACKGROUND_TICK_INTERVAL_MS });
  }

  // Confirm an accidental close while in a workspace, and recover the socket the
  // moment the user returns to a tab that was backgrounded long enough to drop
  // it — or the moment the OS reports the network came back (issue #183).
  private setupLifecycle() {
    if (this.lifecycleReady) return;
    this.lifecycleReady = true;
    window.addEventListener('beforeunload', this.onBeforeUnload);
    document.addEventListener('visibilitychange', this.onVisibilityChange);
    window.addEventListener('focus', this.onWindowFocus);
    window.addEventListener('online', this.onOnline);
    window.addEventListener('offline', this.onOffline);
  }

  // Full teardown of one remote player who is gone for good. Shared by the
  // player-left message and the resumed-welcome reconciliation (issue #187) so
  // per-peer state added to one path can't silently leak in the other. Group
  // membership is dropped BEFORE the peer close so the mesh recovery (#184)
  // reads it as "left the group", not "died mid-call".
  private removeRemotePlayer(userId: string) {
    this.players.delete(userId);
    if (this.focusedId === userId) this.focusedId = null;
    this.knocks.onPlayerLeft(userId);
    this.meshMembers.delete(userId);
    this.sfuMembers.delete(userId);
    this.sfuDirectory.delete(userId);
    this.rtc.closePeer(userId);
    this.sfu.removePeer(userId);
    this.knownSfuPeers.delete(userId);
    // removePeer also tears down their screenshare stage if any.
    this.view.removePeer(userId);
  }

  // Reconcile the players map against a resumed welcome's list (issue #187):
  // peers who left during the outage get the full player-left teardown, new
  // ones are added, and survivors snap to their server-side position. Self and
  // the live transports are untouched — that is the point of resuming.
  private reconcilePlayers(list: Player[]) {
    const present = new Set(list.map((p) => p.userId));
    for (const id of [...this.players.keys()]) {
      if (id === this.myId || present.has(id)) continue;
      this.removeRemotePlayer(id);
    }
    for (const p of list) {
      if (p.userId === this.myId) continue;
      const outfit = normalizeOutfit(p.outfit, OUTFIT_COUNTS);
      const existing = this.players.get(p.userId);
      if (existing) {
        existing.setTarget(p.x, p.y, 0, 0);
        existing.outfit = outfit;
      } else {
        this.players.set(p.userId, new PlayerState({ ...p, outfit }, false));
      }
    }
  }

  // Drop every bit of state tied to the previous WS session. The server mints a
  // NEW userId per connection, so a same-boot reconnect (network blip, or return
  // from a long-backgrounded tab) would otherwise leave a ghost of our old self
  // and any peer that left during the outage in the players map — plus stale mesh
  // peers, SFU tracks, and a self-screenshare stage keyed by the dead id. Called
  // on every non-resumed welcome; a no-op on the first join since everything is
  // already empty (so there's no first/reconnect branch to keep).
  private resetSessionState() {
    for (const id of [...this.players.keys()]) {
      this.knocks.onPlayerLeft(id);
      this.view.removePeer(id);
    }
    this.players.clear();
    this.me = null;
    // Membership is cleared BEFORE the transports close: onPeerClosed consults
    // meshMembers to decide whether a closing peer should be rebuilt (#184), and
    // a session reset must not schedule rebuilds of the peers it is dropping.
    this.meshMembers.clear();
    this.sfuMembers.clear();
    this.meshRecovery.clear();
    this.rtc.closeAll();
    this.sfu.closeAll();
    this.sfuRecovery.end();
    this.knownSfuPeers.clear();
    this.sfuDirectory.clear();
    this.inProximity.clear();
    this.currentMethod = 'mesh';
    this.focusedId = null;
  }

  // Symmetric teardown for the App's long-lived resources: stops the rAF loop,
  // terminates the background Worker, detaches the global window/document
  // listeners, and closes both media transports (which detach their own track
  // listeners). The SPA keeps a single App for the page lifetime so this is not
  // auto-invoked today, but it keeps create/destroy paired (issue #127).
  dispose() {
    this.disposed = true;
    this.bgTicker?.terminate();
    this.bgTicker = null;
    this.canvas.removeEventListener('dblclick', this.onCanvasDblClick);
    this.canvas.removeEventListener('click', this.onCanvasClick);
    window.removeEventListener('keydown', this.onShortcutKey);
    window.removeEventListener('keyup', this.onPttKeyUp);
    window.removeEventListener('blur', this.onPttRelease);
    window.removeEventListener('beforeunload', this.onBeforeUnload);
    document.removeEventListener('visibilitychange', this.onVisibilityChange);
    window.removeEventListener('focus', this.onWindowFocus);
    window.removeEventListener('online', this.onOnline);
    window.removeEventListener('offline', this.onOffline);
    this.rtc.closeAll();
    this.sfu.closeAll();
  }

  // Snapshot the active transport's per-connection getStats diff for the debug
  // console. Only the live path has peers: mesh has one PeerConnection per peer,
  // the SFU one PC split back into per-peer conns (see each collectStats).
  private collectRtcStats(): Promise<{ method: GroupMethod; conns: RtcConn[] }> {
    const conns = this.currentMethod === 'sfu' ? this.sfu.collectStats() : this.rtc.collectStats();
    return conns.then((c) => ({ method: this.currentMethod, conns: c }));
  }

  // Fold the current connections' stats into one QualitySample (worst-case
  // health, total rates), log it, and advance the network tier (#185). No
  // connections → nothing to measure; the tier resets so the next call starts
  // clean instead of inheriting a stale downgrade.
  private async sampleQuality() {
    const { method, conns } = await this.collectRtcStats();
    if (conns.length === 0) {
      // Call over: reset the tier machines AND everything they drove, so
      // nothing latches into the next call — shrunk send caps would start the next
      // call blurry, and the self-preview dot would keep advertising a long-gone
      // bad link.
      this.upTierState = INITIAL_TIER_STATE;
      this.downTierState = INITIAL_TIER_STATE;
      this.upTier3Samples = 0;
      this.applySfuSendCaps();
      this.view.setSelfQuality(null);
      return;
    }
    const q = summarizeConnQuality(conns);
    // Per-peer rows let the debug console's diagnosis report say *who* was bad
    // over the last minutes, not just that the worst link was bad.
    const diags = diagnoseConns(conns, (id) => this.players.get(id)?.name ?? '', SFU_UPSTREAM_ID);
    // `sampleTier` is this sample's own classification per direction (before
    // hysteresis), so an exported log shows which samples pushed a net-tier change.
    const sampleUp = classifyUplink(q);
    const sampleDown = classifyDownlink(q);
    const sampleTier = { up: sampleUp, down: sampleDown };
    logNet('quality', { method, ...q, sampleTier, peers: peerQualityRows(diags) });

    const prevUp = this.upTierState.tier;
    const prevDown = this.downTierState.tier;
    this.upTierState = updateTierState(this.upTierState, sampleUp);
    this.downTierState = updateTierState(this.downTierState, sampleDown);
    const up = this.upTierState.tier;
    const down = this.downTierState.tier;
    this.upTier3Samples = up === 3 ? this.upTier3Samples + 1 : 0;
    if (up !== prevUp || down !== prevDown) {
      logNet('net-tier', { up: [prevUp, up], down: [prevDown, down] });
    }
    this.applySfuSendCaps();

    // Receive side (#188): widen the jitter buffer to ride out measured jitter
    // (and shrink it back for latency when the link calms).
    const transport = this.currentMethod === 'sfu' ? this.sfu : this.rtc;
    transport.applyReceiverJitterTarget(computeJitterTargetMs(q.recvJitterMs));

    // Quality dots: per-peer for tiles (a conn maps 1:1 to a peer on both
    // transports; SFU synthetic entries aren't players so they no-op), the
    // overall (worse direction) tier for the self preview.
    for (const conn of conns) {
      if (!this.players.has(conn.id)) continue;
      this.view.setTileQuality(conn.id, classifySample(summarizeConnQuality([conn])));
    }
    this.view.setSelfQuality(Math.max(up, down) as NetTier);
  }

  // Push the uplink tier onto the SFU publish: smaller layers, never fewer
  // (see sfuCamLayersForTier). Tier 3 takes its deeper step once it has held
  // for TIER3_DEEP_SAMPLES samples. The mesh applies its own ceilings in
  // updateSendPolicy. A no-op when nothing changed.
  private applySfuSendCaps() {
    const up = this.upTierState.tier;
    const deep = up === 3 && this.upTier3Samples >= TIER3_DEEP_SAMPLES;
    this.sfu.setSendCaps(sfuCamLayersForTier(up, deep), sfuScreenCapForTier(up));
  }

  // Hand every cached group member's track directory back to the SfuManager,
  // re-pulling whatever the reconcile decides is missing. Used when the pulls
  // must be rebuilt outside a topology change (the server only re-relays
  // directories on those): the SFU transport rebuild (#186). A no-op while a
  // rebuild is pending (#258): re-feeding would
  // reopen the closed transport before its backoff deadline, and the rebuild
  // re-feeds the cache itself (rebuildSfu runs once the rebuild is no longer pending).
  private refeedSfuDirectories() {
    if (this.sfuRecovery.pending) return;
    for (const [id, dir] of this.sfuDirectory) {
      if (id === this.myId || !this.sfuMembers.has(id)) continue;
      this.knownSfuPeers.add(id);
      this.sfu.setPeerTracks(id, dir.sessionId, dir.tracks);
    }
  }

  // True when anything we capture is being sent. Reading MediaManager directly
  // (the same getters the toolbar uses) keeps this honest about what is live
  // rather than about which buttons look pressed. A muted-but-held mic is not
  // live; tickAloneMedia releases it separately.
  private anyLocalMediaOn(): boolean {
    return this.media.micOn || this.media.camOn || this.media.screenOn;
  }

  // Our saved last position, if it's still a walkable spot (the map may have
  // changed between sessions). Returned as the preferred spawn on join; null when
  // absent/invalid so the server uses the normal spawn.
  private savedSpawn(): { x: number; y: number } | null {
    let raw: string | null = null;
    try {
      raw = localStorage.getItem(POS_STORAGE_KEY);
    } catch {
      return null;
    }
    if (!raw) return null;
    try {
      const pos = JSON.parse(raw) as { x?: unknown; y?: unknown };
      if (typeof pos.x !== 'number' || typeof pos.y !== 'number') return null;
      if (!Number.isFinite(pos.x) || !Number.isFinite(pos.y)) return null;
      // Skip if it's no longer walkable (map edits can leave it inside a wall/desk).
      if (!canOccupy(pos.x, pos.y, PLAYER_RADIUS)) return null;
      return { x: pos.x, y: pos.y };
    } catch {
      return null;
    }
  }

  private onOpen() {
    // Connected: the backoff resets and any "connection lost" toast clears. If
    // auth then fails the auth-error handler re-shows the join overlay.
    this.reconnectAttempt = 0;
    this.reconnectAt = null;
    this.connToastSteady = false;
    this.dismissConnToast?.();
    this.dismissConnToast = null;
    // A newer tab of this browser joined while our socket was down (so the
    // server's replaced-by-new-tab never reached us): don't rejoin and evict it.
    if (this.me && isSupersededTab(this.tabId)) {
      this.onReplacedByNewTab();
      return;
    }
    // Single space now — no workspace is selected or sent (the server defaults it).
    const spawn = this.savedSpawn();
    this.net.send({
      type: 'join',
      name: this.joinedName,
      outfit: this.editor.getOutfit(),
      avatarImage: loadProfileImage(),
      ...(this.joinedPassword ? { password: this.joinedPassword } : {}),
      ...(this.joinedEntryToken ? { entryToken: this.joinedEntryToken } : {}),
      ...(this.myResumeToken ? { resumeToken: this.myResumeToken } : {}),
      clientId: this.clientId,
      ...(spawn ? { spawn } : {}),
    });
  }

  // The character maker was confirmed in-room: update our own avatar and relay
  // the new outfit to the workspace so peers re-render it (the server forwards
  // it without storing — invariant #2; on reconnect the join re-sends it).
  private onOutfitApplied(outfit: Outfit) {
    if (this.me) this.me.outfit = outfit;
    this.net.send({ type: 'outfit-update', outfit });
  }

  // The profile picture was changed/removed in the editor (applied immediately,
  // not on 決定): update our own, relay it (server forwards without storing —
  // invariant #2), and refresh the places it shows.
  private onProfileImageApplied(avatarImage: string | null) {
    if (this.me) this.me.avatarImage = avatarImage;
    this.net.send({ type: 'avatar-image-update', avatarImage });
    this.view.refreshSelfPreview();
    this.roster.render();
  }

  private authFailed = false;

  // Reconnect state (issues #126/#183). `reconnectAttempt` counts consecutive
  // failures (reset on a successful open); `reconnectAt` is the performance.now
  // deadline of the pending retry — checked from the game loop (tickNetwork)
  // instead of a setTimeout, because hidden tabs throttle timers to ≥1/min while
  // the loop keeps running off the background Worker. `dismissConnToast` closes
  // the active "connection lost" toast; `connToastSteady` marks that it has been
  // escalated to the stronger "can't connect" one.
  private reconnectAttempt = 0;
  private reconnectAt: number | null = null;
  private dismissConnToast: (() => void) | null = null;
  // The persistent "enable audio" prompt while remote playback is blocked by
  // the autoplay policy (issue #201).
  private dismissAutoplayToast: (() => void) | null = null;
  private connToastSteady = false;

  private onClose() {
    if (this.replaced) return;
    if (this.authFailed) {
      this.authFailed = false;
      return;
    }
    this.scheduleReconnect();
  }

  // Schedule the next reconnect: exponential backoff + jitter while the ceiling
  // is being reached, then a steady RECONNECT_MAX_MS cadence forever (issue
  // #183 — an unattended office tab must survive long outages; the escalated
  // toast offers a manual immediate retry, but auto-retrying never stops).
  private scheduleReconnect() {
    // A retry is already pending: 'error' and 'close' can both fire, so don't
    // stack deadlines.
    if (this.reconnectAt != null) return;
    const steady = this.reconnectAttempt >= RECONNECT_STEADY_AFTER_ATTEMPTS;
    const delay = steady ? RECONNECT_MAX_MS : computeReconnectDelay(this.reconnectAttempt);
    this.reconnectAttempt++;
    logNet('ws-retry-scheduled', { attempt: this.reconnectAttempt, delayMs: delay, steady });
    console.warn(
      `[ws] connection closed; retrying in ${delay}ms (attempt ${this.reconnectAttempt})`,
    );
    if (steady && !this.connToastSteady) {
      // Escalate once: the quick blip turned into a real outage.
      this.connToastSteady = true;
      this.dismissConnToast?.();
      this.dismissConnToast = this.toasts.action(
        t('app.cantConnect'),
        [{ label: t('app.reconnect'), primary: true, onClick: () => this.manualReconnect() }],
        0,
      );
    } else if (!this.dismissConnToast) {
      // Show the (persistent) reconnecting notice once; later attempts reuse it.
      this.dismissConnToast = this.toasts.action(t('app.reconnecting'), [], 0);
    }
    this.reconnectAt = performance.now() + delay;
  }

  // Heartbeat + retry-deadline pump, run every simulation step (rAF while
  // visible, the background Worker while hidden). beat() detects half-open
  // sockets and hung handshakes (issue #183); the deadline check replaces the
  // old throttling-prone setTimeout retry.
  private tickNetwork(now: number) {
    this.net.beat(now);
    if (this.reconnectAt != null && now >= this.reconnectAt) {
      this.reconnectAt = null;
      this.net.connect();
    }
    this.sfuRecovery.tick(now);
    this.meshRecovery.tick(now);
  }

  // User asked to retry (manual button), returned to a backgrounded tab whose
  // socket dropped, or the OS reported the network came back: clear any pending
  // backoff, reset the counter, and reconnect now.
  private manualReconnect() {
    if (this.replaced) return;
    logNet('ws-manual-reconnect');
    this.dismissConnToast?.();
    this.dismissConnToast = null;
    this.connToastSteady = false;
    this.reconnectAttempt = 0;
    this.reconnectAt = null;
    this.net.connect();
  }

  // A newer tab of this browser took over: release the camera/mic, drop every
  // call, stop the loop and reconnects, and offer a reload to come back here
  // (which in turn replaces the other tab).
  private onReplacedByNewTab() {
    if (this.replaced) return;
    this.replaced = true;
    logNet('replaced-by-new-tab');
    this.reconnectAt = null;
    this.dismissConnToast?.();
    this.dismissConnToast = null;
    this.resetSessionState();
    this.media.disableScreen();
    this.media.disableCam();
    this.media.disableMic();
    this.dispose();
    this.net.forceClose();
    showReplacedOverlay();
  }

  private onServerMessage(msg: ServerMessage) {
    switch (msg.type) {
      case 'replaced-by-new-tab': {
        this.onReplacedByNewTab();
        break;
      }
      case 'auth-error': {
        logNet('auth-error');
        this.authFailed = true;
        // Re-show the join overlay; main.ts returns to the password gate (auth
        // errors only happen when a password is required and wrong).
        document.getElementById('join-overlay')?.classList.remove('hidden');
        window.dispatchEvent(new CustomEvent('engawa-auth-error'));
        break;
      }
      case 'welcome': {
        // A changed boot id across reconnects means the server restarted or was
        // redeployed: its in-memory peer map was wiped, so handling this welcome
        // as usual would leave stale ghost avatars on other clients. Reload
        // instead — that resets everyone to a clean state and picks up the new
        // bundle (reload.ts explains the ghost mechanism).
        const boot = evaluateBoot(this.serverBootId, msg.bootId);
        this.serverBootId = boot.bootId;
        const resumed = msg.resumed === true && this.me !== null && msg.self.userId === this.myId;
        logNet('welcome', { bootChanged: boot.reload, resumed });
        if (boot.reload) {
          this.reloadBanner.show();
          break;
        }
        // Fresh tokens either way: the media token authenticates the RTC HTTP
        // endpoints; the resume token arms the NEXT reconnect (issue #187).
        this.myResumeToken = msg.resumeToken ?? null;
        setMediaToken(msg.token);
        markActiveTab(this.tabId);
        if (resumed) {
          // Soft path (issue #187): the server kept our identity, so the live
          // mesh/SFU transports, our position and the group state all stay.
          // Only the players map needs reconciling — peers may have moved,
          // joined or left while our socket was down.
          this.reconcilePlayers(msg.players);
          // Re-announce status: peers kept our avatar, but anything broadcast
          // during the outage (mute toggles, notes) was lost on their side.
          this.broadcastStatus();
          // Re-sync our position: the loop kept moving us locally while sends
          // were dropping, and the move sender only fires on velocity change /
          // while moving — standing still after the walk would leave us at the
          // stale pre-outage spot on the server (and in peers' views) forever.
          if (this.me) {
            this.net.send({
              type: 'move',
              x: this.me.x,
              y: this.me.y,
              vx: 0,
              vy: 0,
              zoneId: callZoneAt(this.me.x, this.me.y),
              seated: isDeskSeat(this.me.x, this.me.y),
            });
            this.lastSentX = this.me.x;
            this.lastSentY = this.me.y;
            this.lastSentVx = 0;
            this.lastSentVy = 0;
            this.lastSent = performance.now();
          }
          break;
        }
        // Clear any prior-session state before adopting the new one, so a same-boot
        // reconnect (new userId) doesn't leave ghosts of our old self / stale peers.
        this.resetSessionState();
        this.myId = msg.self.userId;
        const spawn = findWalkableSpawn(msg.self.x, msg.self.y, PLAYER_RADIUS);
        msg.self.x = spawn.x;
        msg.self.y = spawn.y;
        this.me = new PlayerState(msg.self, true);
        this.players.set(this.myId, this.me);
        for (const p of msg.players) {
          // Peer outfits arrive only server-bounded (0..63); re-clamp to our real
          // part counts so a stale/oversized index renders a real option, not an
          // empty layer.
          this.players.set(
            p.userId,
            new PlayerState({ ...p, outfit: normalizeOutfit(p.outfit, OUTFIT_COUNTS) }, false),
          );
        }
        // The server's name, not the one we typed: in entry-token mode it comes
        // from the signed ticket, and it is the normalized one either way.
        this.view.setSelfName(msg.self.name);
        document.getElementById('toolbar')?.classList.remove('hidden');
        document.getElementById('corner-nav')?.classList.remove('hidden');
        this.statusMenu.refresh();
        this.broadcastStatus();
        break;
      }
      case 'player-joined': {
        if (msg.player.userId === this.myId) break;
        const joined = { ...msg.player, outfit: normalizeOutfit(msg.player.outfit, OUTFIT_COUNTS) };
        this.players.set(msg.player.userId, new PlayerState(joined, false));
        // Mark them as freshly logged-in so their first proximity entry doesn't
        // chime (a login is not a walk-up).
        this.justJoined.set(msg.player.userId, performance.now());
        break;
      }
      case 'player-moved': {
        const p = this.players.get(msg.userId);
        if (p) p.setTarget(msg.x, msg.y, msg.vx, msg.vy);
        break;
      }
      case 'outfit-update': {
        const p = this.players.get(msg.userId);
        // Re-clamp the peer's server-bounded indices to our real part counts.
        if (p) p.outfit = normalizeOutfit(msg.outfit, OUTFIT_COUNTS);
        break;
      }
      case 'avatar-image-update': {
        const p = this.players.get(msg.userId);
        if (p) {
          p.avatarImage = msg.avatarImage;
          // The map label reads it each frame; the tile/roster are refreshed here.
          this.view.setPeerAvatarImage(msg.userId, msg.avatarImage);
          this.roster.render();
        }
        break;
      }
      case 'player-status': {
        const p = this.players.get(msg.userId);
        if (p) {
          p.status = msg.status;
          p.isMuted = msg.isMuted;
          p.isVideoOn = msg.isVideoOn;
          p.ptt = msg.ptt;
          this.view.setTileMuted(msg.userId, msg.isMuted);
          this.view.setTilePtt(msg.userId, msg.ptt);
        }
        break;
      }
      case 'player-left': {
        this.removeRemotePlayer(msg.userId);
        this.justJoined.delete(msg.userId);
        break;
      }
      case 'signal': {
        // Fire-and-forget: the message router is synchronous, and a failed
        // signal is non-fatal (that one peer just won't connect). void marks
        // the dropped promise as intentional.
        void this.handleSignal(msg.from, msg.data);
        break;
      }
      case 'stream-meta': {
        this.rtc.applyRemoteStreamMeta(msg.from, msg.streamId, msg.kind);
        break;
      }
      case 'cam-receipt': {
        if (this.camDelivery.receive(msg.from, msg.receipt, performance.now())) {
          logNet('cam-receipt', { peer: msg.from, receipt: msg.receipt });
        }
        break;
      }
      case 'rtc-restart': {
        // A group peer asks us to rebuild our dead pair (issue #184).
        this.meshRecovery.onRestartRequest(msg.from);
        break;
      }
      case 'group-update': {
        this.applyGroupMethod(msg.method, msg.members);
        break;
      }
      case 'reaction': {
        // The server echoes our own reactions back too, so this covers both
        // peers' and our own (no separate local echo). Bubble on the map above
        // the avatar, plus a bottom-left toast (#221) that stays visible over
        // the screenshare / camera panels during a call.
        this.renderer.addReaction(msg.userId, msg.emoji);
        const name = this.players.get(msg.userId)?.name ?? '';
        this.reactionToasts.show(name, msg.emoji);
        break;
      }
      case 'player-speaking': {
        // Drive the on-map speech bubble for out-of-call peers (we don't get their
        // audio). For in-call peers the local detector overrides this each frame
        // in updateSpeaking, so a stale hint can't linger.
        const p = this.players.get(msg.userId);
        if (p) p.isSpeaking = msg.speaking;
        break;
      }
      case 'player-recording': {
        // Privacy notice: only surface a recording state change for someone who is
        // actually in our call right now (they're the one capturing us).
        if (this.inProximity.has(msg.userId)) {
          const name = msg.name || this.players.get(msg.userId)?.name || t('knock.someone');
          if (msg.recording) {
            // Toast only on the transition, so a re-announce to a late joiner
            // (see updateGroups) never double-notifies existing peers.
            if (!this.recordingPeers.has(msg.userId)) this.toasts.info(t('rec.started', { name }));
            this.recordingPeers.add(msg.userId);
          } else if (this.recordingPeers.delete(msg.userId)) {
            this.toasts.info(t('rec.stopped', { name }));
          }
          this.refreshRecordingBadge();
        } else if (!msg.recording) {
          // Stopped while out of our call — just drop any stale flag, no toast.
          this.recordingPeers.delete(msg.userId);
          this.refreshRecordingBadge();
        }
        break;
      }
      case 'annotate': {
        // Someone in our call pointed or drew over a share we are showing.
        const { type: _t, from, ...body } = msg;
        this.view.receiveAnnotation(from, body);
        break;
      }
      case 'transcript': {
        // A line someone else in our call transcribed. Rendered as a text node
        // (ui/transcript.ts) — it is model output relayed through a peer.
        this.transcriptPanel.add({
          speakerId: msg.speakerId,
          speakerName:
            msg.speakerName || this.players.get(msg.speakerId)?.name || t('knock.someone'),
          text: msg.text,
          at: msg.at,
        });
        break;
      }
      case 'player-transcribing': {
        // Privacy notice, same shape as player-recording: only surface it for
        // someone actually in our call, since they are the one sending our audio
        // to a transcription service.
        if (this.inProximity.has(msg.userId)) {
          const name = msg.name || this.players.get(msg.userId)?.name || t('knock.someone');
          if (msg.transcribing) {
            // Open the panel for everyone in the call, not just the transcriber:
            // their lines land in ours anyway, and seeing them is the point.
            if (!this.transcribingPeers.has(msg.userId)) {
              this.toasts.info(t('transcript.started', { name }));
              this.transcriptPanel.startNew();
            }
            this.transcribingPeers.add(msg.userId);
          } else {
            // Also for a run we joined mid-way (never in transcribingPeers):
            // its lines must not run on into the next one.
            this.transcriptPanel.endLive();
            if (this.transcribingPeers.delete(msg.userId)) {
              this.toasts.info(t('transcript.stopped', { name }));
            }
          }
        } else if (!msg.transcribing && this.transcribingPeers.delete(msg.userId)) {
          // Stopped after we left their call: that transcript is finished too.
          this.transcriptPanel.endLive();
        }
        break;
      }
      case 'knock': {
        this.knocks.received(msg.from, msg.name);
        const level = knockAlertLevel({
          backgrounded: isBackgrounded(),
          status: this.myStatus,
          enabled: this.desktopNotifier.isEnabled(),
          permission: this.desktopNotifier.permission(),
        });
        this.desktopNotifier.knock(
          level,
          msg.from,
          t('notify.knockTitle', { name: msg.name }),
          t('notify.knockBody'),
        );
        break;
      }
      case 'knock-reply': {
        this.knocks.reply(msg.from, msg.name, msg.accept, msg.reason);
        break;
      }
      case 'sfu-peer-tracks': {
        // Cache the directory regardless of transport: a later SFU rebuild
        // re-feeds it (issue #186), and the server only re-sends on changes.
        this.sfuDirectory.set(msg.userId, { sessionId: msg.sessionId, tracks: msg.tracks });
        // Ignore unless we're actually on SFU. setPeerTracks calls reopen(), which
        // would resurrect a ghost SFU PeerConnection while we run mesh.
        if (this.currentMethod !== 'sfu') break;
        // A rebuild is pending: its re-feed pulls from the cache updated above.
        if (this.sfuRecovery.pending) break;
        this.knownSfuPeers.add(msg.userId);
        this.sfu.setPeerTracks(msg.userId, msg.sessionId, msg.tracks);
        break;
      }
    }
  }

  private async handleSignal(from: string, data: unknown) {
    // Mesh membership is server-authoritative. Drop a signal from someone who is
    // not in our mesh group when we have no peer for them yet. This guards two
    // cases: (a) a stray late signal would otherwise resurrect a peer we just
    // dropped at the group boundary (there is no per-frame proximity loop to tear
    // it down again); (b) while we are on SFU, meshMembers is empty, so we never
    // spin up a stray mesh peer for a group routed through the SFU. Existing peers
    // (hasPeer) always pass so ICE trickle keeps flowing.
    //
    // Ordering: the server emits a joiner's group-update before any initiator can
    // react to its own group-update and relay an offer, so the non-initiator has
    // the joiner in meshMembers by the time the offer arrives. If that invariant
    // ever broke, the offer would be dropped here (simple-peer does not resend)
    // and the pair would fail to connect.
    if (!this.rtc.hasPeer(from) && !this.meshMembers.has(from)) {
      return;
    }
    // If we have no peer for this user, create as non-initiator. Arm the same
    // connect-stall watchdog as the outbound paths (#184).
    if (!this.rtc.hasPeer(from)) {
      this.meshRecovery.armStall(from);
      await this.rtc.createPeer(from, false);
    }
    this.rtc.signal(from, data);
  }

  private lastFrameMs = 0;

  // The rAF driver (visible tabs). Skips its own work while hidden — there the
  // Worker ticker drives step() instead — but always reschedules so the chain
  // resumes the instant the tab is shown again.
  private loop = (nowMs?: number) => {
    if (this.disposed) return;
    const now = nowMs ?? performance.now();
    // Capped at MAX_FOREGROUND_FPS: a high-refresh display skips the extra ticks.
    if (!document.hidden && shouldRunFrame(this.lastFrameMs, now)) this.step(now, true);
    requestAnimationFrame(this.loop);
  };

  // One simulation step. `render` is false for background Worker ticks (nothing
  // is visible). dt is computed from lastFrameMs regardless of which driver
  // called us, so it stays continuous across a visible/hidden handover.
  private step(nowMs: number, render: boolean) {
    const dt = computeFrameDt(this.lastFrameMs, nowMs);
    this.lastFrameMs = nowMs;
    this.tickNetwork(nowMs);
    this.tickRecReminder(nowMs);
    this.update(dt);
    // Alone on the open floor with media on (#426): runs after update() so it
    // sees this frame's position and call group.
    this.tickAloneMedia(nowMs);
    // The immersive meeting view covers the map with an opaque backdrop. Drawing
    // it anyway cost a full-viewport redraw per frame for a whole meeting —
    // someone is always speaking, which defeats the renderer's own idle skip —
    // on the same thread that has every tile to lay out and paint.
    if (render && !this.view.mapCovered()) {
      const dest = this.movement.destination;
      // Show the media-reach ring only while we're actually publishing something.
      const mediaActive = this.media.micOn || this.media.camOn || this.media.screenOn;
      // In a conversation when we share a proximity group with anyone — drives the
      // desk-pod focus veil (same as a meeting room, scoped to our own rug).
      const inConversation = this.inProximity.size > 0;
      this.renderer.render(
        this.me,
        this.players.values(),
        dest,
        this.focusedId,
        mediaActive,
        inConversation,
      );
    }
  }

  // Tell the server which nearby players have a wall between us, so it does not
  // put people on the two sides of a wall into one call. Only pairs inside the
  // disconnect radius matter (further apart they are never connected anyway), and
  // only a change is sent. Both ends report their side; the server takes the union.
  private updateOcclusion() {
    const me = this.me;
    if (!me) return;
    const ids: string[] = [];
    for (const p of this.players.values()) {
      if (p.isSelf) continue;
      if (Math.hypot(p.x - me.x, p.y - me.y) > OCCLUSION_CHECK_RADIUS) continue;
      if (wallBetween(me.x, me.y, p.x, p.y)) ids.push(p.userId);
    }
    ids.sort();
    const key = ids.join(',');
    if (key === this.occludedKey) return;
    this.occludedKey = key;
    this.net.send({ type: 'occluded', ids });
  }

  private update(dt: number) {
    // Move self by input (frame-rate independent: dt × speed-per-second)
    let selfVx = 0;
    let selfVy = 0;
    // While away (#220) the avatar is hidden and frozen — spectate only.
    if (this.me && this.myStatus !== 'away') {
      // Grid-step movement (issue #206): a step in progress slides to the next
      // tile center; only once it finishes do we read input for the next step,
      // so the avatar always rests on a tile (never between tiles).
      const v = this.movement.update(this.me, dt, () => this.input.getStepDirection());
      selfVx = v.vx;
      selfVy = v.vy;
      // Face the way we're moving so our own avatar's sprite turns (remote
      // players turn via setTarget). Idle keeps the last facing.
      this.me.updateFacing(selfVx, selfVy);
      // Moving re-centers the camera on self, so a map drag-pan is undone the
      // moment the player acts (walk / click-to-move).
      if (selfVx !== 0 || selfVy !== 0) this.renderer.recenter();
    }

    // Interpolate remote players (also frame-rate independent).
    for (const p of this.players.values()) {
      if (!p.isSelf) p.interpolate(dt);
    }

    // Periodic position broadcast. Also send when velocity changes (especially
    // when it transitions to 0) so the receiver stops extrapolating.
    const now = performance.now();
    // While away (#220) we're invisible to peers, so don't send position.
    if (this.me && this.myStatus !== 'away') {
      const velChanged = selfVx !== this.lastSentVx || selfVy !== this.lastSentVy;
      const posMoved =
        Math.abs(this.me.x - this.lastSentX) > 0.5 || Math.abs(this.me.y - this.lastSentY) > 0.5;
      const intervalElapsed = now - this.lastSent > POSITION_SEND_INTERVAL_MS;
      // Send immediately on velocity change (e.g. key released → stop signal);
      // otherwise send at the regular cadence while moving.
      if (velChanged || (intervalElapsed && posMoved)) {
        this.net.send({
          type: 'move',
          x: this.me.x,
          y: this.me.y,
          vx: selfVx,
          vy: selfVy,
          // Report our meeting-room zone so the server can group us (SFU vs mesh).
          zoneId: callZoneAt(this.me.x, this.me.y),
          // A desk seat privatises our proximity bubble (#263 follow-up).
          seated: isDeskSeat(this.me.x, this.me.y),
        });
        this.lastSentX = this.me.x;
        this.lastSentY = this.me.y;
        this.lastSentVx = selfVx;
        this.lastSentVy = selfVy;
        this.lastSent = now;
      }
    }

    const zoneId = this.me ? (zoneAt(this.me.x, this.me.y)?.id ?? null) : null;
    // Immersive meeting layout (#263): full-screen only while standing in a
    // zone (any room, booth or café — #287); a hallway bump keeps the small
    // floating tiles. No-ops when unchanged.
    this.view.setMeetingMode(this.myStatus !== 'away' && isMeetingZone(zoneId));
    // Meeting rooms seat up to ~20: start new camera pulls on the light layer.
    this.sfu.setInitialCamRid(initialSfuCamRid(isMeetingRoom(zoneId)));

    // Walking out of a zone no longer cuts mic/camera/screen share (#306 was
    // dropped): moving room to room meant switching everything back on each
    // time. Media left on in the hallway is caught by the one-minute alone
    // timer (tickAloneMedia, #426) instead.
    // Transcription stops on the way out too (#364). It was transcribing THAT
    // room's conversation, and unlike recording it streams other people's
    // voices to an outside service, so leaving it running in the hallway is
    // exactly the accident worth preventing. The panel stays open to be saved.
    if (this.transcriber.active && this.lastZoneId !== null && zoneId === null) {
      this.stopTranscribing();
      this.toasts.info(t('transcript.zoneLeftStopped'));
    }
    this.lastZoneId = zoneId;

    // Speaking detection (local + remote tiles) is owned by the media view.
    this.view.updateSpeaking();
    // Share our own speaking state so everyone (even out of our call) can see our
    // on-map speech bubble.
    this.broadcastSpeaking(now);

    // Speaker-aware send policy: in big proximity groups, lower our own camera
    // (and screen) ceilings while we are not the (recent) speaker.
    this.updateSendPolicy(now);

    // Why a dark camera tile is dark (#312): ~2Hz is quick enough to label a
    // stall before the user wonders, cheap enough to run from the loop.
    if (now - this.lastStallTick > 500) {
      this.lastStallTick = now;
      this.view.tickStalls(now, this.downTierState.tier);
      this.tickCamDelivery(now);
    }

    // Who is close enough to talk to but behind a wall (~7Hz).
    if (now - this.lastOcclusionAt > 150) {
      this.lastOcclusionAt = now;
      this.updateOcclusion();
    }

    // SFU simulcast: re-pick each remote camera's layer by tile size (~1s cadence).
    if (now - this.lastLayerUpdate > 1000) {
      this.lastLayerUpdate = now;
      this.updateSfuLayers();
      // Refresh the roster on the same slow cadence (no-op while it's closed).
      this.roster.render();
    }

    // Call-quality sampling for the connection log (issue #182). Runs from the
    // loop (rAF or the background Worker), so it stays alive in hidden tabs.
    if (now - this.lastQualitySampleAt > QUALITY_SAMPLE_INTERVAL_MS) {
      this.lastQualitySampleAt = now;
      void this.sampleQuality();
    }

    // Remember our position (throttled) so next login can return us here.
    if (this.me && now - this.lastPosSaveAt > POS_SAVE_INTERVAL_MS) {
      this.lastPosSaveAt = now;
      try {
        localStorage.setItem(POS_STORAGE_KEY, JSON.stringify({ x: this.me.x, y: this.me.y }));
      } catch {
        /* ignore private-mode storage errors */
      }
    }

    // Chime sounds. Both mesh and SFU membership are decided by the server's
    // group-update (the connected component, meeting-room isolation included),
    // so the chime mirrors who we are *actually* in a call with — it can no
    // longer ring for someone the radius reaches but we never connect to.
    if (this.me) {
      const groupPeers = this.currentMethod === 'sfu' ? this.sfuMembers : this.meshMembers;
      const nowInProximity = new Set<string>();
      let gainedPeer = false;
      for (const id of groupPeers) {
        if (id === this.myId) continue;
        if (!this.players.has(id)) continue;
        nowInProximity.add(id);
        if (!this.inProximity.has(id)) {
          // Suppress the chime if they just logged in near us (a login, not a
          // walk-up). Consuming it means a later walk-up still chimes.
          const joinedAt = this.justJoined.get(id);
          if (joinedAt !== undefined && now - joinedAt < JOIN_CHIME_GRACE_MS) {
            this.justJoined.delete(id);
          } else {
            this.sounds.enter();
          }
          // Still a new call member regardless of the chime: a late joiner must
          // be told we're recording (privacy).
          gainedPeer = true;
        }
      }
      // If we're recording and someone just joined the call, re-announce so the
      // late joiner is told too (privacy). Existing peers dedupe the toast.
      if (gainedPeer && this.recorder.recording) {
        this.net.send({ type: 'recording', recording: true });
      }
      // Same for transcription: a late joiner's voice goes to the transcription
      // service too, so they must be told (and their panel opened).
      if (gainedPeer && this.transcriber.active) {
        this.net.send({ type: 'transcribing', transcribing: true });
      }
      for (const id of this.inProximity) {
        if (!nowInProximity.has(id)) {
          this.sounds.leave();
        }
      }
      this.inProximity = nowInProximity;
      // Show a tile for everyone in the conversation, even camera-off (issue:
      // see who you're talking to). Camera-off members get a placeholder.
      this.view.setConversationMembers([...nowInProximity]);
      // Drop the record badge for anyone who just left our call.
      this.refreshRecordingBadge();
    }
  }

  // Speaker-aware send policy (issues #70, #74). Each frame we read our own live
  // speaking flag + connected peer count and compute the camera encoding and
  // screen-share ceiling. A post-speech hold (isHeldSpeaking) keeps the high
  // camera rate for a few seconds after we stop talking so the picture doesn't
  // pulse. The WebRtcManager setters no-op when the values are unchanged, so
  // calling every frame is cheap (a two-level policy → changes are infrequent).
  // Mic off → isSpeaking is false and lastLoudAtMs never advances, so we safely
  // count as a quiet peer.
  private updateSendPolicy(nowMs: number) {
    const me = this.me;
    if (!me) return;
    // SFU sends a single upstream regardless of headcount, so it skips the mesh
    // peer-count throttle entirely — SfuManager publishes a fixed simulcast
    // ladder (deliberately lean, #314) and the SFU / receiver pick the layer instead.
    if (this.currentMethod === 'sfu') return;
    if (me.isSpeaking) this.lastLoudAtMs = nowMs;
    const speaking = isHeldSpeaking(me.isSpeaking, this.lastLoudAtMs, nowMs);
    const peerCount = this.rtc.peerCount;
    // The peer-count/speaker ceilings, further shrunk by the network tier
    // (#185) — under congestion video yields so voice keeps its headroom.
    const tier = this.upTierState.tier;
    this.rtc.setCamEncoding(applyNetTierToCam(computeCamEncoding(peerCount, speaking), tier));
    this.rtc.setScreenEncoding(applyNetTierToScreen(computeScreenEncoding(peerCount), tier));
  }

  // Last time we sent a reaction, for the debounce below.
  private lastReactionAt = 0;

  // Send an emoji reaction, debounced so mashing a button/key can't flood the
  // group. The server echoes it back, which is what pops our own bubble — so we
  // don't add it locally here (keeps one render path for ours and peers').
  private sendReaction(emoji: string) {
    if (!this.me) return;
    const now = performance.now();
    if (now - this.lastReactionAt < REACTION_DEBOUNCE_MS) return;
    this.lastReactionAt = now;
    this.net.send({ type: 'reaction', emoji });
  }

  // Broadcast our speaking state to the workspace, debounced: a post-speech hold
  // (isHeldSpeaking) smooths the flicker, and we send only when it flips, so idle
  // and mid-utterance frames cost nothing. Mic off → isSpeaking stays false →
  // resolves to a single "stopped" after the hold.
  private broadcastSpeaking(nowMs: number) {
    const me = this.me;
    if (!me) return;
    if (me.isSpeaking) this.lastLoudAtMs = nowMs;
    const speaking = isHeldSpeaking(me.isSpeaking, this.lastLoudAtMs, nowMs);
    if (speaking === this.lastSpeakingSent) return;
    this.lastSpeakingSent = speaking;
    this.net.send({ type: 'speaking', speaking });
  }

  // Nobody to talk to and the mic still hot (#426). On the open floor nothing
  // tells us the user is done — there is no door to walk out of — so after a
  // minute alone we cut mic, camera and screen share rather than let an empty
  // desk keep broadcasting. Rooms, 1-on-1s, booths, the hanare, the lounges and
  // the team areas are exempt: callZoneAt reports a non-null id for all of them.
  private tickAloneMedia(now: number) {
    // A muted mic is only held open so unmuting doesn't cut the voices we're
    // hearing. With nobody in the call there is nothing to protect: close the
    // device so the OS mic indicator (and a headset's call mode) goes away.
    if (this.inProximity.size === 0) this.toolbar.releaseHeldMic();
    const alone = isAloneWithMediaOn({
      anyMediaOn: this.anyLocalMediaOn(),
      callZoneId: this.me ? callZoneAt(this.me.x, this.me.y) : null,
      // The server-decided call group (ourselves excluded), not the radius:
      // these are the people who can actually hear us.
      peerCount: this.inProximity.size,
      recording: this.recorder.recording,
      transcribing: this.transcriber.active,
    });
    const { since, disable } = stepAloneMedia(this.aloneMediaSince, alone, now);
    this.aloneMediaSince = since;
    if (!disable) return;
    // Nothing here turns media back on.
    this.toolbar.disableAllMedia();
    this.toasts.info(t('app.aloneMediaOff'));
  }

  // Ask once per meeting-room visit whether to record, when the reminder is on
  // and a minute has passed with two or more people on mic or camera and nobody
  // recording.
  // The open toast closes itself once someone starts or we leave the room.
  private tickRecReminder(now: number) {
    const zoneId = this.me && callZoneAt(this.me.x, this.me.y);
    const roomId = this.toolbar.recReminderOn() && zoneId && isMeetingRoom(zoneId) ? zoneId : null;
    const anyoneRecording = this.recorder.recording || this.recordingPeers.size > 0;
    if (this.recReminderDismiss && (anyoneRecording || roomId !== this.recReminder.roomId)) {
      this.recReminderDismiss();
      this.recReminderDismiss = null;
    }
    let activePeople = this.media.micOn || this.media.camOn ? 1 : 0;
    for (const id of this.inProximity) {
      const p = this.players.get(id);
      if (p && (!p.isMuted || p.isVideoOn)) activePeople++;
    }
    const show = stepRecReminder(this.recReminder, {
      roomId,
      activePeople,
      anyoneRecording,
      now,
    });
    if (!show) return;
    this.recReminderDismiss = this.toasts.action(
      t('rec.reminder'),
      [
        {
          label: t('rec.reminderStart'),
          primary: true,
          onClick: () => {
            this.recReminderDismiss = null;
            if (!this.recorder.recording) this.toolbar.toggleRecord();
          },
        },
        { label: t('rec.reminderSkip'), onClick: () => (this.recReminderDismiss = null) },
      ],
      0,
    );
  }

  // Refresh the record-button "others are recording" badge: keep only peers still
  // in our call, and feed their names to the toolbar for the tooltip.
  private refreshRecordingBadge() {
    const names: string[] = [];
    for (const id of [...this.recordingPeers]) {
      if (!this.inProximity.has(id)) {
        this.recordingPeers.delete(id);
        continue;
      }
      names.push(this.players.get(id)?.name ?? t('knock.someone'));
    }
    this.toolbar.setOthersRecording(names);
  }

  // Start/stop transcribing the call. The audio leaves the browser for Groq, so
  // this needs the user's own key and everyone in the call is told.
  private toggleTranscript() {
    if (this.transcriber.active) {
      this.stopTranscribing();
      return;
    }
    // Someone here is already transcribing and sharing their lines with us, so
    // a second run would duplicate every line and double the cost. Show them
    // the transcript that is already filling instead.
    const other = [...this.transcribingPeers].find((id) => this.inProximity.has(id));
    if (other) {
      const name = this.players.get(other)?.name ?? t('knock.someone');
      this.toasts.info(t('transcript.alreadyRunning', { name }));
      this.transcriptPanel.open();
      return;
    }
    if (!loadGroqKey()) {
      this.transcriptSetup.open(() => void this.startTranscribing());
      return;
    }
    void this.startTranscribing();
  }

  private async startTranscribing() {
    const streams = this.view.getRemoteMicStreams();
    const mic = this.media.liveMicStream;
    if (mic) streams.push({ userId: this.myId, stream: mic });
    if (streams.length === 0) {
      this.toasts.error(t('transcript.needsMic'));
      return;
    }
    if (!(await this.transcriber.start(streams))) {
      this.toasts.error(t('transcript.unsupported'));
      return;
    }
    this.net.send({ type: 'transcribing', transcribing: true });
    this.toolbar.refresh();
    // Each run gets a fresh transcript; earlier ones stay in the ▾ list.
    this.transcriptPanel.startNew();
    this.rateLimitsNotified.clear();
  }

  // Stop transcribing and tell the call. The panel deliberately stays open:
  // the log is only in memory, and nothing here knows whether it has been
  // saved yet — deleting it is the user's own call (and asks first).
  private stopTranscribing() {
    if (!this.transcriber.active) return;
    this.transcriber.stop();
    this.transcriptPanel.endLive();
    this.net.send({ type: 'transcribing', transcribing: false });
    this.toolbar.refresh();
  }

  // One of our own recognised lines: show it, then share it with the call so
  // everyone reads the same transcript even though one person is paying for it.
  private onOwnTranscript(speakerId: string, text: string, at: number) {
    const name =
      speakerId === this.myId
        ? (this.me?.name ?? t('common.you'))
        : (this.players.get(speakerId)?.name ?? t('knock.someone'));
    this.transcriptPanel.add({ speakerId, speakerName: name, text, at });
    this.net.send({ type: 'transcript', speakerId, text, at });
  }

  // Peers in our call who are transcribing, for the privacy notice in the "⋯"
  // menu. Peers who have since left the call are dropped on the way past.
  private transcribingPeerNames(): string[] {
    const names: string[] = [];
    for (const id of [...this.transcribingPeers]) {
      if (!this.inProximity.has(id)) {
        this.transcribingPeers.delete(id);
        continue;
      }
      names.push(this.players.get(id)?.name ?? t('knock.someone'));
    }
    return names;
  }

  private broadcastStatus() {
    if (!this.me) return;
    this.me.status = this.myStatus;
    this.me.isMuted = !this.media.micOn;
    this.me.isVideoOn = this.media.camOn;
    this.net.send({
      type: 'status',
      status: this.myStatus,
      isMuted: !this.media.micOn,
      isVideoOn: this.media.camOn,
      ptt: this.toolbar.pttActive(),
    });
  }

  // Status-menu toggle for desktop notifications (#140). A browser denial gets
  // the site-settings steps; the OS gate is checked from ⋯ → test notification.
  private async toggleDesktopNotify() {
    const result = await this.desktopNotifier.toggle();
    if (result === 'unsupported') this.toasts.error(t('notify.unsupported'));
    else if (result === 'denied') this.notifyHelp.show('browser');
  }

  // ⋯ → test notification. The browser gate is detectable; the OS gate isn't,
  // so after sending we ask the user whether it arrived.
  private async testDesktopNotify() {
    const result = await this.desktopNotifier.test();
    if (result === 'unsupported') this.toasts.error(t('notify.unsupported'));
    else if (result === 'denied') this.notifyHelp.show('browser');
    else if (result === 'sent') this.askTestArrived();
  }

  private askTestArrived() {
    this.toasts.action(t('notify.testAsk'), [
      { label: t('notify.testYes'), primary: true, onClick: () => {} },
      { label: t('notify.testNo'), onClick: () => this.notifyHelp.show('os') },
    ]);
  }

  // Set the presence status. No-ops when it already matches. Going away (#220)
  // tears down all calls and media and hides us; returning to online lets
  // the server re-add us and the ensuing group-update rebuilds our calls.
  private setStatus(status: PlayerStatus) {
    if (this.myStatus === status) return;
    this.myStatus = status;
    if (status === 'away') {
      this.enterAway();
    } else {
      this.broadcastStatus();
    }
    this.statusMenu.refresh();
  }

  // Enter away: stop publishing, cut every call, and forget group membership.
  // disableAllMedia() broadcasts the (away, all-off) status; the server then
  // tells peers we left. We keep the socket and keep receiving their movement.
  private enterAway() {
    this.toolbar.disableAllMedia();
    this.rtc.closeAll();
    this.sfu.closeAll();
    this.sfuRecovery.end();
    this.meshMembers.clear();
    this.sfuMembers.clear();
    this.inProximity.clear();
    this.currentMethod = 'mesh';
  }

  // Apply a server group-update: the server is the single source of truth for
  // who is in our call. 'sfu' is a one-way latch per group (only ever promotes;
  // the server never demotes mid-group). 'mesh' means we connect directly to
  // every listed member — the full connected component, so a latecomer joining
  // an existing cluster reaches everyone, not just whoever is closest.
  private applyGroupMethod(method: GroupMethod, members: string[]) {
    if (method === 'sfu') {
      const wasMesh = this.currentMethod !== 'sfu';
      this.currentMethod = 'sfu';
      this.sfuMembers = new Set(members);
      this.meshMembers.clear();
      this.meshRecovery.clear();
      if (wasMesh) {
        // mesh → SFU: drop every mesh peer, then publish our live streams to the
        // SFU. Remote media comes back via sfu-peer-tracks → pull. (meshMembers
        // was cleared above, so the recovery loop won't rebuild them — #184.)
        this.rtc.closeAll();
        this.publishLocalToSfu();
      }
      // Forget directory peers no longer in the group.
      const { toClose } = partitionMembers(this.knownSfuPeers, this.sfuMembers);
      for (const id of toClose) {
        this.sfu.removePeer(id);
        this.knownSfuPeers.delete(id);
        this.sfuDirectory.delete(id);
      }
      // Frozen tiles (pending rebuild) of members who left: their removePeer above
      // can't reach the UI — knownSfuPeers was cleared and the chain is closed.
      for (const userId of this.sfuRecovery.pruneDeparted((id) => this.sfuMembers.has(id))) {
        this.view.removePeer(userId);
        this.sfuDirectory.delete(userId);
      }
    } else {
      // Always tear the SFU transport down when running mesh — even mesh→mesh — so
      // a ghost PC that a stray sfu-peer-tracks might have resurrected can't linger
      // pulling media next to the mesh path. closeAll is idempotent and cheap, and
      // group-updates only arrive on real topology changes (not every move).
      this.sfu.closeAll();
      this.sfuRecovery.end();
      this.knownSfuPeers.clear();
      this.sfuDirectory.clear();
      this.currentMethod = 'mesh';
      this.sfuMembers.clear();
      // Reconcile mesh peers against the group: close peers no longer in it,
      // open one to every member we are not yet connected to. createPeer bundles
      // our live streams automatically; initiator election keeps it to one offer.
      // meshMembers is updated BEFORE the closes so onPeerClosed (#184) can tell
      // "left the group" (drop recovery state) from "died mid-call" (rebuild).
      const next = new Set(members.filter((id) => id !== this.myId));
      this.meshMembers = next;
      this.meshRecovery.clear(next);
      const { toClose, toOpen } = partitionMembers(this.rtc.peerIds(), next);
      for (const id of toClose) this.rtc.closePeer(id);
      for (const id of toOpen) {
        this.meshRecovery.createPeer(id, isInitiator(this.myId, id));
      }
    }
  }

  private publishLocalToSfu() {
    const mic = this.media.liveMicStream;
    if (mic) this.sfu.addLocalStream(mic, 'mic');
    if (this.media.camStream) this.sfu.addLocalStream(this.media.camStream, 'cam');
    if (this.media.screenStream) this.sfu.addLocalStream(this.media.screenStream, 'screen');
  }

  // The SFU transport failed (hard connection failure, or a control op that
  // exhausted its retries). Rebuild the session in place — fresh PC, fresh
  // Cloudflare session, re-publish our tracks, re-pull peers from the cached
  // directories (issue #186; Cloudflare offers no client-driven ICE restart).
  // It never degrades to mesh (issue #254): mesh is sized for ≤3 people, and
  // the fallback was one-sided (the server and the other members stayed on
  // SFU). Instead rebuilds repeat with backoff for as long as the group is SFU.
  // The tiles stay up, frozen under a "reconnecting" overlay, meanwhile.
  private onSfuFailed() {
    if (this.currentMethod !== 'sfu') {
      // Not on SFU, but a resurrected/ghost SFU transport may have failed. Ensure
      // it's torn down (idempotent) rather than left leaking, then bail.
      this.sfu.closeAll();
      return;
    }
    // The closed transport took its pulls with it; the rebuild re-feeds them.
    if (this.sfuRecovery.onFailed()) this.knownSfuPeers.clear();
  }

  private rebuildSfu() {
    if (this.currentMethod !== 'sfu') return;
    this.publishLocalToSfu();
    this.refeedSfuDirectories();
    // Nothing to publish or pull means no PC gets built (and no 'connected'
    // will come): the rebuild is trivially done.
    if (!this.sfu.active && !this.hasSfuWork()) this.sfuRecovery.onConnected();
  }

  private hasSfuWork(): boolean {
    if (this.media.liveMicStream || this.media.camStream || this.media.screenStream) return true;
    for (const [id, dir] of this.sfuDirectory) {
      if (this.sfuMembers.has(id) && dir.tracks.length > 0) return true;
    }
    return false;
  }

  // Tell everyone whose camera is on whether we see it, and show on our own
  // preview whether they see ours (rtc/cam-delivery).
  private tickCamDelivery(now: number) {
    const members = [...(this.currentMethod === 'sfu' ? this.sfuMembers : this.meshMembers)].filter(
      (id) => id !== this.myId,
    );

    const seen = new Map<string, CamReceipt>();
    for (const id of members) {
      if (this.players.get(id)?.isVideoOn) seen.set(id, this.view.camReceipt(id, now));
    }
    for (const [to, receipt] of this.receiptSender.due(seen, now)) {
      this.net.send({ type: 'cam-receipt', to, receipt });
    }

    if (this.media.camOn) this.camOnAt ??= now;
    else this.camOnAt = null;
    this.view.setCamDelivery(
      this.camOnAt === null ? null : this.camDelivery.summarize(members, this.camOnAt, now),
    );
  }

  // Pick each SFU camera's simulcast layer by its rendered tile width (issue
  // #78): small thumbnails take the half layer to save downlink, the stage-sized
  // view takes full. setPreferredLayer no-ops when the rid is unchanged, so this
  // is cheap to call on a slow cadence from the loop.
  private updateSfuLayers() {
    if (this.currentMethod !== 'sfu') return;
    this.updateCamPulls();
    for (const userId of this.sfuMembers) {
      if (userId === this.myId) continue;
      const width = this.view.cameraTileWidth(userId);
      if (width == null) continue;
      // A hidden tab or an off-screen tile takes the quarter layer; otherwise
      // the tile width picks it (#78), capped by our downlink tier (h at 1, q
      // from 2 — the quarter layer is the floor, video is never dropped).
      const rid = computeSfuCamRid(width, {
        pageHidden: document.hidden,
        downTier: this.downTierState.tier,
        // Feed the current layer back so the width→layer choice is hysteretic: a
        // tile hovering on a threshold stays put instead of flapping layers, each
        // of which blacks the tile out until the next keyframe (issue #311).
        currentRid: this.sfu.preferredLayer(userId, 'cam'),
      });
      if (this.sfu.setPreferredLayer(userId, 'cam', rid)) this.view.noteLayerSwitch(userId);
    }
  }

  // Stop pulling cameras nobody can see — a tile the layout trimmed out of
  // view, or every tile once the tab has been hidden a while — and pull them
  // again the moment they are back (see shouldPauseCamPull). Audio always stays.
  private updateCamPulls() {
    const now = performance.now();
    if (!document.hidden) this.pageHiddenSince = null;
    else this.pageHiddenSince ??= now;
    const keepAll = this.recorder.recording || this.view.facePipOpen();
    const hiddenSince = new Map<string, number>();
    for (const userId of this.sfuMembers) {
      if (userId === this.myId) continue;
      if (this.view.tileShown(userId) === false) {
        hiddenSince.set(userId, this.tileHiddenSince.get(userId) ?? now);
      }
      const since = hiddenSince.get(userId);
      this.sfu.setCamPaused(
        userId,
        shouldPauseCamPull({
          tileHiddenMs: since === undefined ? null : now - since,
          pageHiddenMs: this.pageHiddenSince === null ? null : now - this.pageHiddenSince,
          keepAll,
        }),
      );
    }
    this.tileHiddenSince = hiddenSince;
  }
}

// Whether a key event lands in a text field (where keys are typing, not
// shortcuts) — same guard as world/input.ts and ui/remote-media.ts.
function isTypingTarget(t: EventTarget | null): boolean {
  return (
    t instanceof HTMLElement &&
    (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)
  );
}
