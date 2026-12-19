import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { netLogEntries, resetNetLog } from '@/core/netlog';
import type { MediaManager } from '@/media/media';
import type { RecorderManager } from '@/media/recorder';
import { RemoteMediaView } from '@/ui/remote-media';
import {
  CORRELATED_STALL_WINDOW_MS,
  classifyStall,
  INITIAL_STALL_STATE,
  isNetworkStall,
  LAYER_SWITCH_WINDOW_MS,
  STALL_ATTACH_GRACE_MS,
  STALL_CLEAR_MS,
  STALL_MS,
  stalledRecently,
  updateStallState,
} from '@/ui/video-stall';
import type { PlayerState } from '@/world/player';

// Why a camera tile went dark (issue #312): the pure classifier, then the view
// wiring that turns track mute events / missing frames into a logged reason
// (shown in the diagnosis report, never drawn over the tile).

describe('classifyStall', () => {
  it('is quiet while frames keep coming', () => {
    expect(
      classifyStall({
        stalledMs: STALL_MS - 1,
        sinceLayerSwitchMs: null,
        myTier: 3,
        othersStalled: false,
      }),
    ).toBe(null);
    // No frame clock at all (-Infinity): only a muted track can flag a stall.
    expect(
      classifyStall({
        stalledMs: Number.NEGATIVE_INFINITY,
        sinceLayerSwitchMs: null,
        myTier: 3,
        othersStalled: false,
      }),
    ).toBe(null);
  });

  it('blames a recent layer request first', () => {
    expect(
      classifyStall({
        stalledMs: STALL_MS,
        sinceLayerSwitchMs: LAYER_SWITCH_WINDOW_MS - 1,
        myTier: 3,
        othersStalled: true,
      }),
    ).toBe('layer-switch');
    expect(
      classifyStall({
        stalledMs: STALL_MS,
        sinceLayerSwitchMs: LAYER_SWITCH_WINDOW_MS,
        myTier: 0,
        othersStalled: false,
      }),
    ).toBe('peer-network');
  });

  it('blames our own link at tier ≥2, otherwise the peer', () => {
    expect(
      classifyStall({
        stalledMs: STALL_MS,
        sinceLayerSwitchMs: null,
        myTier: 2,
        othersStalled: false,
      }),
    ).toBe('my-network');
    expect(
      classifyStall({
        stalledMs: STALL_MS,
        sinceLayerSwitchMs: null,
        myTier: 1,
        othersStalled: false,
      }),
    ).toBe('peer-network');
    // A muted track reads as stalled forever.
    expect(
      classifyStall({
        stalledMs: Number.POSITIVE_INFINITY,
        sinceLayerSwitchMs: null,
        myTier: 0,
        othersStalled: false,
      }),
    ).toBe('peer-network');
  });

  it('blames our own side when another sender stalled moments ago too', () => {
    expect(
      classifyStall({
        stalledMs: STALL_MS,
        sinceLayerSwitchMs: null,
        myTier: 0,
        othersStalled: true,
      }),
    ).toBe('my-network');
  });
});

describe('isNetworkStall', () => {
  it('counts missing frames that no layer switch explains', () => {
    expect(isNetworkStall(STALL_MS - 1, null)).toBe(false);
    expect(isNetworkStall(STALL_MS, null)).toBe(true);
    expect(isNetworkStall(Number.POSITIVE_INFINITY, LAYER_SWITCH_WINDOW_MS)).toBe(true);
    expect(isNetworkStall(Number.POSITIVE_INFINITY, LAYER_SWITCH_WINDOW_MS - 1)).toBe(false);
  });
});

describe('stalledRecently', () => {
  it('looks at other tiles only, within the window', () => {
    const at = new Map<string, number | null>([
      ['a', 1000],
      ['b', null],
    ]);
    expect(stalledRecently('a', at, 1000)).toBe(false);
    expect(stalledRecently('b', at, 1000 + CORRELATED_STALL_WINDOW_MS)).toBe(true);
    expect(stalledRecently('b', at, 1000 + CORRELATED_STALL_WINDOW_MS + 1)).toBe(false);
  });
});

describe('updateStallState', () => {
  it('shows the first reason of a stall and stays quiet while frames flow', () => {
    expect(updateStallState(INITIAL_STALL_STATE, null, 1000)).toEqual(INITIAL_STALL_STATE);
    expect(updateStallState(INITIAL_STALL_STATE, 'peer-network', 1000)).toEqual({
      reason: 'peer-network',
      clearingSince: null,
    });
  });

  it('latches the reason so the label does not swap mid-stall', () => {
    const shown = updateStallState(INITIAL_STALL_STATE, 'peer-network', 1000);
    // Our tier crossing 2 would otherwise rewrite the text under the reader.
    expect(updateStallState(shown, 'my-network', 1500).reason).toBe('peer-network');
  });

  it('escalates away from a layer switch that outlived its window', () => {
    const shown = updateStallState(INITIAL_STALL_STATE, 'layer-switch', 1000);
    expect(updateStallState(shown, 'peer-network', 6000).reason).toBe('peer-network');
  });

  it('keeps the label until frames have been back for STALL_CLEAR_MS', () => {
    const shown = updateStallState(INITIAL_STALL_STATE, 'peer-network', 1000);
    // One stray frame starts the recovery clock but changes nothing on screen.
    const clearing = updateStallState(shown, null, 2000);
    expect(clearing).toEqual({ reason: 'peer-network', clearingSince: 2000 });
    expect(updateStallState(clearing, null, 2000 + STALL_CLEAR_MS - 1).reason).toBe('peer-network');
    expect(updateStallState(clearing, null, 2000 + STALL_CLEAR_MS)).toEqual(INITIAL_STALL_STATE);
  });

  it('restarts the recovery clock when the video stalls again', () => {
    const clearing = { reason: 'peer-network' as const, clearingSince: 2000 };
    const again = updateStallState(clearing, 'peer-network', 2500);
    expect(again).toEqual({ reason: 'peer-network', clearingSince: null });
    // The hold is measured from the new recovery, not the abandoned one.
    const reclearing = updateStallState(again, null, 3000);
    expect(updateStallState(reclearing, null, 3000 + STALL_CLEAR_MS - 1).reason).toBe(
      'peer-network',
    );
  });
});

// ─── View wiring ────────────────────────────────────────────────────────────

const MY_ID = 'me';

function mountDom() {
  document.body.innerHTML = `
    <div id="app">
      <div id="remote-videos"></div>
      <button id="filmstrip-toggle" type="button" style="display: none"></button>
      <div id="filmstrip-resizer" style="display: none"></div>
      <button id="meeting-minimize" type="button" style="display: none"></button>
      <div id="self-preview" class="panel hidden">
        <div class="panel-header"><span class="label" id="self-preview-label"></span></div>
        <div class="panel-body"><video id="self-video"></video><div class="no-video" id="self-no-video"><span class="no-video-initials" id="self-no-video-initials"></span><span class="no-video-name" id="self-no-video-name"></span></div></div>
      </div>
    </div>`;
}

function player(userId: string, name: string): PlayerState {
  return {
    userId,
    name,
    isVideoOn: false,
    initials: () => name.slice(0, 2).toUpperCase(),
  } as unknown as PlayerState;
}

// A real MediaStream (happy-dom checks srcObject's type) whose single video
// track is a fake the test can mute.
function makeCamStream(id: string) {
  const track = new EventTarget() as MediaStreamTrack & { muted: boolean };
  Object.assign(track, { kind: 'video', id: `${id}-trk`, muted: false });
  const stream = new MediaStream();
  Object.defineProperties(stream, {
    id: { value: id },
    getVideoTracks: { value: () => [track] },
    getAudioTracks: { value: () => [] },
    getTracks: { value: () => [track] },
  });
  const setMuted = (muted: boolean) => {
    track.muted = muted;
    track.dispatchEvent(new Event(muted ? 'mute' : 'unmute'));
  };
  return { stream, setMuted };
}

type FrameCb = () => void;
// happy-dom has no requestVideoFrameCallback: install one that hands the
// callback back to the test so it can "render" frames on demand.
function installFrameCallback() {
  const cbs = new Map<number, FrameCb>();
  let next = 1;
  const proto = HTMLVideoElement.prototype as unknown as Record<string, unknown>;
  proto.requestVideoFrameCallback = (cb: FrameCb) => {
    const h = next++;
    cbs.set(h, cb);
    return h;
  };
  proto.cancelVideoFrameCallback = (h: number) => {
    cbs.delete(h);
  };
  return {
    // Fire every pending callback once (one rendered frame).
    frame: () => {
      const pending = [...cbs.values()];
      cbs.clear();
      for (const cb of pending) cb();
    },
    pending: () => cbs.size,
    uninstall: () => {
      delete proto.requestVideoFrameCallback;
      delete proto.cancelVideoFrameCallback;
    },
  };
}

function setup() {
  mountDom();
  const players = new Map<string, PlayerState>();
  players.set(MY_ID, player(MY_ID, 'Me'));
  const view = new RemoteMediaView({
    players,
    media: { micOn: true, camStream: null } as unknown as MediaManager,
    recorder: {
      recording: false,
      addAudioStream: () => {},
      removeAudioStream: () => {},
    } as unknown as RecorderManager,
    getMyId: () => MY_ID,
    onAutoplayBlocked: () => {},
    onAutoplayUnlocked: () => {},
  });
  return { view, players };
}

const tileOf = (userId: string) =>
  document.querySelector<HTMLElement>(`.remote-tile[data-user-id="${userId}"]`)!;
// The reason the view last logged for a peer's camera (null = not stalled).
// Stalls go to the connection log only — nothing is drawn over the tile.
const stallLabel = (userId: string) => {
  const entries = netLogEntries().filter(
    (e) => e.type === 'video-stall' && e.detail?.peer === userId,
  );
  return (entries.at(-1)?.detail?.reason as string | null | undefined) ?? null;
};
const isStalled = (userId: string) => stallLabel(userId) !== null;

describe('RemoteMediaView stall detection (issue #312)', () => {
  let view: RemoteMediaView;
  let players: Map<string, PlayerState>;

  beforeEach(() => {
    resetNetLog();
    ({ view, players } = setup());
    players.set('a', player('a', 'Alice'));
  });

  it('never draws an overlay over the frozen picture', () => {
    const { stream, setMuted } = makeCamStream('cam-a');
    view.attachRemoteStream('a', stream, 'cam');
    setMuted(true);
    view.tickStalls(performance.now(), 0);
    expect(isStalled('a')).toBe(true);
    expect(tileOf('a').classList.contains('stalled')).toBe(false);
    expect(
      tileOf('a').querySelector<HTMLElement>('.panel-body')!.dataset.stallLabel,
    ).toBeUndefined();
  });

  it('labels a muted track as the peer not delivering, and clears on unmute', () => {
    const { stream, setMuted } = makeCamStream('cam-a');
    view.attachRemoteStream('a', stream, 'cam');
    // Whole milliseconds. The label clears on now - clearingSince >=
    // STALL_CLEAR_MS, and off a fractional clock that sum rounds an ulp short
    // (549.1787919999999 + 1500 - 549.1787919999999 = 1499.9999999999998),
    // leaving the stall logged on roughly one run in twenty.
    const now = Math.ceil(performance.now());
    view.tickStalls(now, 0);
    expect(isStalled('a')).toBe(false);

    setMuted(true);
    view.tickStalls(now + 100, 0);
    expect(isStalled('a')).toBe(true);
    expect(stallLabel('a')).toBe('peer-network');

    // Unmuting does not clear the stall straight away: frames have to keep
    // coming for STALL_CLEAR_MS, or a flapping track blinks the label.
    setMuted(false);
    view.tickStalls(now + 200, 0);
    expect(isStalled('a')).toBe(true);
    view.tickStalls(now + 200 + STALL_CLEAR_MS, 0);
    expect(isStalled('a')).toBe(false);
    expect(stallLabel('a')).toBeNull();
  });

  it('blames our own link when our tier is poor', () => {
    const { stream, setMuted } = makeCamStream('cam-a');
    view.attachRemoteStream('a', stream, 'cam');
    setMuted(true);
    view.tickStalls(performance.now(), 2);
    expect(stallLabel('a')).toBe('my-network');
  });

  it('blames our own side when two senders stall close together', () => {
    players.set('b', player('b', 'Bob'));
    const a = makeCamStream('cam-a');
    const b = makeCamStream('cam-b');
    view.attachRemoteStream('a', a.stream, 'cam');
    view.attachRemoteStream('b', b.stream, 'cam');
    const now = Math.ceil(performance.now());
    // Alice stalls alone first: nothing else is wrong, so it reads as hers.
    a.setMuted(true);
    view.tickStalls(now, 0);
    expect(stallLabel('a')).toBe('peer-network');
    // She recovers; Bob stalls a few seconds later — the shared factor is us.
    a.setMuted(false);
    view.tickStalls(now + STALL_CLEAR_MS, 0);
    b.setMuted(true);
    view.tickStalls(now + 4000, 0);
    expect(stallLabel('b')).toBe('my-network');
  });

  it('keeps a lone stall on the sender once the last one is long past', () => {
    players.set('b', player('b', 'Bob'));
    const a = makeCamStream('cam-a');
    const b = makeCamStream('cam-b');
    view.attachRemoteStream('a', a.stream, 'cam');
    view.attachRemoteStream('b', b.stream, 'cam');
    const now = Math.ceil(performance.now());
    a.setMuted(true);
    view.tickStalls(now, 0);
    a.setMuted(false);
    view.tickStalls(now + STALL_CLEAR_MS, 0);
    b.setMuted(true);
    view.tickStalls(now + CORRELATED_STALL_WINDOW_MS + 1, 0);
    expect(stallLabel('b')).toBe('peer-network');
  });

  it('blames a layer switch we just requested', () => {
    const { stream, setMuted } = makeCamStream('cam-a');
    view.attachRemoteStream('a', stream, 'cam');
    view.noteLayerSwitch('a');
    setMuted(true);
    view.tickStalls(performance.now() + 10, 0);
    expect(stallLabel('a')).toBe('layer-switch');
  });

  it('detects missing frames through the frame callback, with an attach grace', () => {
    const frames = installFrameCallback();
    try {
      const { stream } = makeCamStream('cam-a');
      view.attachRemoteStream('a', stream, 'cam');
      // AFTER the attach, which is what stamps the grace off the real clock
      // (lastFrameAt = now + STALL_ATTACH_GRACE_MS). Reading the clock before it
      // left the second assertion below true only while the attach itself took
      // under 1ms — fine on an idle machine, flaky on a loaded CI runner.
      const t0 = performance.now();
      expect(frames.pending()).toBe(1);

      // No frame yet, but still within the attach grace: not a stall.
      view.tickStalls(t0 + STALL_MS + 1, 0);
      expect(isStalled('a')).toBe(false);
      // Past the grace with still no frame: stalled.
      view.tickStalls(t0 + STALL_ATTACH_GRACE_MS + STALL_MS + 1, 0);
      expect(isStalled('a')).toBe(true);

      // A rendered frame re-arms the callback, but a single frame is not a
      // recovery: the label waits out STALL_CLEAR_MS of steady frames.
      frames.frame();
      expect(frames.pending()).toBe(1);
      // (frames.frame() stamps the real clock, so tick from there too.)
      // Whole milliseconds again, for the STALL_CLEAR_MS boundary below.
      const back = Math.ceil(performance.now());
      view.tickStalls(back, 0);
      expect(isStalled('a')).toBe(true);
      frames.frame();
      view.tickStalls(back + STALL_CLEAR_MS, 0);
      expect(isStalled('a')).toBe(false);

      // Detaching the camera stops watching and clears the stall.
      view.setConversationMembers(['a']);
      view.detachRemoteStream('a', 'cam-a');
      frames.frame();
      expect(frames.pending()).toBe(0);
      expect(isStalled('a')).toBe(false);
    } finally {
      frames.uninstall();
    }
  });

  it('logs no stall while the tab is hidden', () => {
    const { stream, setMuted } = makeCamStream('cam-a');
    view.attachRemoteStream('a', stream, 'cam');
    setMuted(true);
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    try {
      view.tickStalls(performance.now(), 0);
      expect(isStalled('a')).toBe(false);
    } finally {
      Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    }
  });
});

describe('RemoteMediaView camera receipts (rtc/cam-delivery)', () => {
  let view: RemoteMediaView;
  let players: Map<string, PlayerState>;
  let frames: ReturnType<typeof installFrameCallback>;

  beforeEach(() => {
    frames = installFrameCallback();
    ({ view, players } = setup());
    players.set('a', player('a', 'Alice'));
  });
  afterEach(() => frames.uninstall());

  const setPaused = (value: boolean) =>
    Object.defineProperty(tileOf('a').querySelector('video')!, 'paused', {
      value,
      configurable: true,
    });
  const showTile = (width: number) =>
    Object.defineProperty(tileOf('a'), 'clientWidth', { value: width, configurable: true });

  it('is seen only once a frame has rendered, and missing when frames stop', () => {
    const { stream, setMuted } = makeCamStream('cam-a');
    view.attachRemoteStream('a', stream, 'cam');
    showTile(180);
    setPaused(false);
    expect(view.camReceipt('a', performance.now())).toBe('missing');
    frames.frame();
    const now = performance.now();
    expect(view.camReceipt('a', now)).toBe('seen');
    expect(view.camReceipt('a', now + STALL_MS + 1)).toBe('missing');
    setMuted(true);
    expect(view.camReceipt('a', now)).toBe('missing');
  });

  it('is missing while the browser refuses to play it, even as frames arrive', () => {
    view.attachRemoteStream('a', makeCamStream('cam-a').stream, 'cam');
    showTile(180);
    setPaused(true);
    frames.frame();
    expect(view.camReceipt('a', performance.now())).toBe('missing');
    setPaused(false);
    expect(view.camReceipt('a', performance.now())).toBe('seen');
  });

  it('cannot tell while the tile is out of view', () => {
    view.attachRemoteStream('a', makeCamStream('cam-a').stream, 'cam');
    showTile(0);
    expect(view.camReceipt('a', performance.now())).toBe('unknown');
  });

  it('sums up on the self preview who does not get our camera', () => {
    const badge = () => document.querySelector<HTMLElement>('#self-preview .cam-delivery');
    const none = { seeing: [], waiting: [], notArriving: [], unknown: [] };
    view.setCamDelivery({ ...none, notArriving: ['a'] });
    expect(badge()?.textContent).toContain('Alice');
    expect(badge()?.classList.contains('missing')).toBe(true);
    view.setCamDelivery({ ...none, seeing: ['a'] });
    expect(badge()?.classList.contains('missing')).toBe(false);
    view.setCamDelivery(null);
    expect(badge()).toBeNull();
  });
});
