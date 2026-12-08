import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { SFU_CAM_LAYERS } from '@/rtc/cam-bitrate';
import { resetIceCache } from '@/rtc/ice';
import { sfuCamLayersForTier, sfuScreenCapForTier } from '@/rtc/netquality';
import { SfuManager } from '@/rtc/sfu';
import { SFU_API_TIMEOUT_MS, SFU_PULL_SLOW_RETRY_MS } from '@/rtc/sfu-logic';

// A sender whose getParameters/setParameters round-trip so tuneSfuSender's
// priority / degradationPreference writes can be observed (issue #146). Each
// addTransceiver call returns a fresh one; the last is captured per test.
function makeFakeSender(encodings: Record<string, unknown>[] = [{}]) {
  const params: {
    encodings: Record<string, unknown>[];
    degradationPreference?: string;
  } = { encodings: encodings.map((e) => ({ ...e })) };
  const replaced: (MediaStreamTrack | null)[] = [];
  return {
    replaceTrack: async (t: MediaStreamTrack | null) => {
      replaced.push(t);
    },
    getParameters: () => params,
    setParameters: async (p: typeof params) => {
      params.encodings = p.encodings;
      params.degradationPreference = p.degradationPreference;
    },
    _params: () => params,
    _replaced: () => replaced,
  };
}

// Minimal RTCPeerConnection good enough to drive SfuManager.pushTrack to the
// point it announces a publish: the SFU logic only needs a mid, a sender, an
// SDP string, and the lifecycle/track listeners (which we ignore here).
const createdPcs: FakeRTCPeerConnection[] = [];
// The connectionState new fake PCs report (a test sets it to 'connected' to
// stand for a transport whose media is flowing).
let fakeConnectionState = 'new';

class FakeRTCPeerConnection {
  connectionState = fakeConnectionState;
  localDescription = { type: 'offer', sdp: 'v=0\r\n' };
  lastSender: ReturnType<typeof makeFakeSender> | null = null;
  transceiverCount = 0;
  closed = false;
  // The captured 'track' listener, so a test can simulate the SFU delivering a
  // pulled track (gives the remote entry a streamId → fires onRemoteStream).
  private trackListener: ((event: unknown) => void) | null = null;
  constructor() {
    createdPcs.push(this);
  }
  // Like the browser, a closed PC rejects further negotiation (InvalidStateError).
  private assertOpen() {
    if (this.closed) throw new Error('InvalidStateError: RTCPeerConnection is closed');
  }
  addEventListener(type: string, handler: (event: unknown) => void) {
    if (type === 'track') this.trackListener = handler;
  }
  // Simulate the SFU sending a pulled track on the given mid, with a track whose
  // id becomes the remote stream id the manager tracks.
  emitTrack(mid: string, trackId: string) {
    this.trackListener?.({
      transceiver: { mid },
      receiver: {},
      track: { id: trackId, addEventListener() {} },
    });
  }
  // Idle slots reserved by kind ('audio' with no track, the pre-reserved mic)
  // are counted apart, so transceiverCount / lastSender keep tracking the
  // transceivers that carry a pushed track.
  reservedSlots: ReturnType<typeof makeFakeSender>[] = [];
  addTransceiver(trackOrKind: unknown, init?: { sendEncodings?: Record<string, unknown>[] }) {
    this.assertOpen();
    const sender = makeFakeSender(init?.sendEncodings);
    if (typeof trackOrKind === 'string') {
      this.reservedSlots.push(sender);
      return { mid: `slot-${this.reservedSlots.length}`, sender };
    }
    this.transceiverCount++;
    this.lastSender = sender;
    return { mid: '0', sender };
  }
  async createOffer() {
    this.assertOpen();
    return { type: 'offer', sdp: 'v=0\r\n' };
  }
  async createAnswer() {
    this.assertOpen();
    return { type: 'answer', sdp: 'v=0\r\n' };
  }
  async setLocalDescription() {}
  async setRemoteDescription() {
    this.assertOpen();
  }
  async getStats() {
    return new Map();
  }
  getTransceivers() {
    return [] as unknown[];
  }
  close() {
    this.closed = true;
  }
}

// Fake local stream carrying one track of the requested kind. `suffix`
// distinguishes two streams of the same kind (e.g. the before/after of a
// device switch or a screen re-share) by giving them distinct ids.
function makeStream(
  kind: 'mic' | 'cam' | 'screen',
  suffix = '',
  settings?: { width: number; height: number },
) {
  const isAudio = kind === 'mic';
  const track = {
    kind: isAudio ? 'audio' : 'video',
    id: `trk-${kind}${suffix}`,
    getSettings: () => settings ?? {},
  };
  return {
    id: `stream-${kind}${suffix}`,
    getAudioTracks: () => (isAudio ? [track] : []),
    getVideoTracks: () => (isAudio ? [] : [track]),
  } as unknown as MediaStream;
}

function jsonRes(body: unknown) {
  return { ok: true, status: 200, json: async () => body } as unknown as Response;
}

let fetchMock: ReturnType<typeof mock>;
let nextMid = 0;

// The `tracks` array of a control-plane request body (tracks/new etc.).
function requestedTracks(init?: RequestInit): { sessionId?: string; trackName: string }[] {
  if (typeof init?.body !== 'string') return [];
  return (JSON.parse(init.body) as { tracks?: { trackName: string }[] }).tracks ?? [];
}
let originalFetch: typeof globalThis.fetch;
let originalRTC: typeof globalThis.RTCPeerConnection;
let originalMediaStream: typeof globalThis.MediaStream;

// Minimal MediaStream (absent in bun): the manager wraps each pulled track in one
// and tracks the wrapper's id as the stream id. Derive the id from the track so a
// test can predict which stream id a simulated 'track' event produces.
class FakeMediaStream {
  id: string;
  constructor(tracks: { id: string }[]) {
    this.id = `ms-${tracks[0]?.id ?? 'x'}`;
  }
}

beforeEach(() => {
  fetchMock = mock(async (url: string, init?: RequestInit) => {
    const u = String(url);
    if (u.includes('/api/turn-credentials')) return jsonRes([]);
    if (u.includes('/sessions/new')) return jsonRes({ sessionId: 'sess-1' });
    if (u.includes('/tracks/new')) {
      // Cloudflare returns the assigned mid per requested track; a pull requires
      // it (a missing mid / per-track errorCode rejects the pull).
      return jsonRes({
        sessionDescription: { type: 'answer', sdp: 'v=0\r\n' },
        tracks: requestedTracks(init).map(() => ({ mid: String(nextMid++) })),
      });
    }
    return jsonRes({});
  });
  nextMid = 0;
  createdPcs.length = 0;
  originalFetch = globalThis.fetch;
  originalRTC = globalThis.RTCPeerConnection;
  originalMediaStream = globalThis.MediaStream;
  globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;
  globalThis.RTCPeerConnection =
    FakeRTCPeerConnection as unknown as typeof globalThis.RTCPeerConnection;
  globalThis.MediaStream = FakeMediaStream as unknown as typeof globalThis.MediaStream;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  globalThis.RTCPeerConnection = originalRTC;
  globalThis.MediaStream = originalMediaStream;
});

function makeEvents() {
  // onPublished resolves the latest waitPublish() promise so a test can await
  // the fire-and-forget enqueue chain settling.
  let resolvePublish: (() => void) | null = null;
  const onPublished = mock(() => {
    resolvePublish?.();
    resolvePublish = null;
  });
  return {
    events: {
      onRemoteStream: mock(),
      onRemoteStreamRemoved: mock(),
      onPeerClosed: mock(),
      onPublished,
      onFailed: mock(),
      onConnected: mock(),
    },
    waitPublish: () => new Promise<void>((res) => (resolvePublish = res)),
  };
}

describe('SfuManager reopen after closeAll (issue #138)', () => {
  it('re-publishes after closeAll so re-entering an SFU group restores media', async () => {
    const { events, waitPublish } = makeEvents();
    const sfu = new SfuManager(events);

    // First entry into the SFU group: publishing our camera reaches the control
    // plane and announces the track.
    let published = waitPublish();
    sfu.addLocalStream(makeStream('cam'), 'cam');
    await published;
    expect(events.onPublished).toHaveBeenCalledTimes(1);

    // Leaving the room (group dispersal) tears the transport
    // down — this latches `closed`.
    sfu.closeAll();
    fetchMock.mockClear();

    // Re-entering the group republishes. Before the fix, the latched `closed`
    // made chainOp skip this op entirely: no session was recreated and no media
    // ever flowed again.
    published = waitPublish();
    sfu.addLocalStream(makeStream('cam'), 'cam');
    await published;

    expect(events.onPublished).toHaveBeenCalledTimes(2);
    // A fresh session was created over the proxy (proof the op was not skipped).
    const createdSession = fetchMock.mock.calls.some((c) => String(c[0]).includes('/sessions/new'));
    expect(createdSession).toBe(true);
    expect(events.onFailed).not.toHaveBeenCalled();
  });

  it('pulls a peer track after closeAll so re-entry restores received media', async () => {
    const { events } = makeEvents();
    const sfu = new SfuManager(events);

    sfu.closeAll(); // simulate a prior teardown that latched `closed`
    fetchMock.mockClear();

    // A re-entered peer announces its tracks; we must actually pull them.
    sfu.setPeerTracks('peer-1', 'their-sess', [{ kind: 'cam', trackName: 'cam' }]);
    // Let the enqueue chain settle.
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));

    const pulled = fetchMock.mock.calls.some((c) => String(c[0]).includes('/tracks/new'));
    expect(pulled).toBe(true);
    expect(events.onFailed).not.toHaveBeenCalled();
  });
});

describe('SfuManager sender tuning (issue #146)', () => {
  it('gives the published mic top network priority', async () => {
    const { events, waitPublish } = makeEvents();
    const sfu = new SfuManager(events);
    const published = waitPublish();
    sfu.addLocalStream(makeStream('mic'), 'mic');
    await published;
    const params = createdPcs[0].lastSender!._params();
    const enc = params.encodings[0] as { networkPriority?: string; priority?: string };
    expect(enc.networkPriority).toBe('high');
    expect(enc.priority).toBe('high');
    expect(events.onFailed).not.toHaveBeenCalled();
  });

  it('sets a balanced degradation preference for the published camera', async () => {
    const { events, waitPublish } = makeEvents();
    const sfu = new SfuManager(events);
    const published = waitPublish();
    sfu.addLocalStream(makeStream('cam'), 'cam');
    await published;
    const params = createdPcs[0].lastSender!._params();
    expect(params.degradationPreference).toBe('balanced');
    expect(events.onFailed).not.toHaveBeenCalled();
  });
});

describe('SfuManager screen-share caps (issue #324)', () => {
  it('caps a 5K share to a 1920px longest edge at 15fps', async () => {
    const { events, waitPublish } = makeEvents();
    const sfu = new SfuManager(events);
    const published = waitPublish();
    sfu.addLocalStream(makeStream('screen', '', { width: 5120, height: 2880 }), 'screen');
    await published;
    const params = createdPcs[0].lastSender!._params();
    const enc = params.encodings[0] as { scaleResolutionDownBy?: number; maxFramerate?: number };
    expect(enc.scaleResolutionDownBy).toBeCloseTo(5120 / 1920);
    expect(enc.maxFramerate).toBe(15);
    expect(params.degradationPreference).toBe('maintain-resolution');
  });

  it('re-derives the scale when a re-share reuses the transceiver', async () => {
    const { events, waitPublish } = makeEvents();
    const sfu = new SfuManager(events);
    let published = waitPublish();
    const screenA = makeStream('screen', '-a', { width: 5120, height: 2880 });
    sfu.addLocalStream(screenA, 'screen');
    await published;
    published = waitPublish();
    sfu.removeLocalStream(screenA);
    await published;

    // Re-share from an FHD display: no downscale needed any more.
    published = waitPublish();
    sfu.addLocalStream(makeStream('screen', '-b', { width: 1920, height: 1080 }), 'screen');
    await published;
    const enc = createdPcs[0].lastSender!._params().encodings[0] as {
      scaleResolutionDownBy?: number;
    };
    expect(enc.scaleResolutionDownBy).toBe(1);
    expect(createdPcs[0].transceiverCount).toBe(1);
  });
});

describe('SfuManager replaceLocalStream device switch (issue #148)', () => {
  it('swaps the published track in place — no new transceiver, no duplicate publish', async () => {
    const { events, waitPublish } = makeEvents();
    const sfu = new SfuManager(events);
    const published = waitPublish();
    const camA = makeStream('cam');
    sfu.addLocalStream(camA, 'cam');
    await published;
    const pc = createdPcs[0];
    expect(pc.transceiverCount).toBe(1);
    const sender = pc.lastSender!;
    fetchMock.mockClear();

    // Switch the camera device: replaceLocalStream must replaceTrack in place.
    const camB = makeStream('cam');
    sfu.replaceLocalStream(camA, camB, 'cam');
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));

    // The new device's track was swapped onto the existing sender...
    expect(sender._replaced()).toContain(camB.getVideoTracks()[0]);
    // ...with no new transceiver and no second tracks/new POST. A repush would
    // duplicate the 'cam' trackName in the session and black the remote out.
    expect(pc.transceiverCount).toBe(1);
    const repushed = fetchMock.mock.calls.some((c) => String(c[0]).includes('/tracks/new'));
    expect(repushed).toBe(false);
    expect(events.onFailed).not.toHaveBeenCalled();
  });

  it('publishes fresh when nothing of that kind is live yet', async () => {
    const { events, waitPublish } = makeEvents();
    const sfu = new SfuManager(events);
    const published = waitPublish();
    const cam = makeStream('cam');
    sfu.replaceLocalStream(cam, cam, 'cam');
    await published;
    expect(events.onPublished).toHaveBeenCalledTimes(1);
    expect(createdPcs[0].transceiverCount).toBe(1);
  });
});

describe('SfuManager reserved mic slot (mic on while the camera is live)', () => {
  it('reserves an idle mic slot with the first camera push, unannounced', async () => {
    const { events, waitPublish } = makeEvents();
    const sfu = new SfuManager(events);
    const published = waitPublish();
    sfu.addLocalStream(makeStream('cam'), 'cam');
    await published;
    const pc = createdPcs[0];
    expect(pc.reservedSlots.length).toBe(1);
    const push = fetchMock.mock.calls.find((c) => String(c[0]).includes('/tracks/new'));
    expect(requestedTracks(push?.[1] as RequestInit).map((t) => t.trackName)).toEqual([
      'cam',
      'mic',
    ]);
    // The slot carries no media, so peers must not be told to pull it.
    expect(events.onPublished).toHaveBeenLastCalledWith('sess-1', [
      { kind: 'cam', trackName: 'cam' },
    ]);
  });

  it('turning the mic on fills the slot in place — no renegotiation', async () => {
    const { events, waitPublish } = makeEvents();
    const sfu = new SfuManager(events);
    let published = waitPublish();
    sfu.addLocalStream(makeStream('cam'), 'cam');
    await published;
    const pc = createdPcs[0];
    fetchMock.mockClear();

    published = waitPublish();
    const mic = makeStream('mic');
    sfu.addLocalStream(mic, 'mic');
    await published;

    expect(pc.reservedSlots[0]._replaced()).toContain(mic.getAudioTracks()[0]);
    expect(pc.transceiverCount).toBe(1);
    const repushed = fetchMock.mock.calls.some((c) => String(c[0]).includes('/tracks/new'));
    expect(repushed).toBe(false);
    // Still gets the mic's top network priority.
    const enc = pc.reservedSlots[0]._params().encodings[0] as { priority?: string };
    expect(enc.priority).toBe('high');
    expect(events.onPublished).toHaveBeenLastCalledWith('sess-1', [
      { kind: 'mic', trackName: 'mic' },
      { kind: 'cam', trackName: 'cam' },
    ]);
    expect(events.onFailed).not.toHaveBeenCalled();
  });

  it('a slot the SFU rejects is not kept: the mic later pushes fresh', async () => {
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes('/sessions/new')) return jsonRes({ sessionId: 'sess-1' });
      if (u.includes('/tracks/new')) {
        return jsonRes({
          sessionDescription: { type: 'answer', sdp: 'v=0\r\n' },
          tracks: requestedTracks(init).map((t) =>
            t.trackName === 'mic'
              ? { trackName: 'mic', errorCode: 'rejected' }
              : { trackName: t.trackName, mid: String(nextMid++) },
          ),
        });
      }
      if (u.includes('/api/turn-credentials')) return jsonRes([]);
      return jsonRes({});
    });
    const { events, waitPublish } = makeEvents();
    const sfu = new SfuManager(events);
    let published = waitPublish();
    sfu.addLocalStream(makeStream('cam'), 'cam');
    await published;
    const pc = createdPcs[0];
    fetchMock.mockClear();

    published = waitPublish();
    sfu.addLocalStream(makeStream('mic'), 'mic');
    await published;

    // The rejected slot was not reused: the mic took a transceiver of its own.
    expect(pc.reservedSlots[0]._replaced()).toEqual([]);
    const repush = fetchMock.mock.calls.find((c) => String(c[0]).includes('/tracks/new'));
    expect(requestedTracks(repush?.[1] as RequestInit).map((t) => t.trackName)).toEqual(['mic']);
    expect(events.onFailed).not.toHaveBeenCalled();
  });

  it('a device switch that fills the reserved slot still tunes the mic', async () => {
    const { events, waitPublish } = makeEvents();
    const sfu = new SfuManager(events);
    let published = waitPublish();
    sfu.addLocalStream(makeStream('cam'), 'cam');
    await published;
    const pc = createdPcs[0];

    published = waitPublish();
    const mic = makeStream('mic');
    sfu.replaceLocalStream(makeStream('mic'), mic, 'mic');
    await published;

    expect(pc.reservedSlots[0]._replaced()).toContain(mic.getAudioTracks()[0]);
    const enc = pc.reservedSlots[0]._params().encodings[0] as { priority?: string };
    expect(enc.priority).toBe('high');
  });

  it('a mic published first reserves nothing extra', async () => {
    const { events, waitPublish } = makeEvents();
    const sfu = new SfuManager(events);
    const published = waitPublish();
    sfu.addLocalStream(makeStream('mic'), 'mic');
    await published;
    expect(createdPcs[0].reservedSlots.length).toBe(0);
  });
});

describe('SfuManager re-publish after unpublish (issue #150)', () => {
  it('reuses the transceiver on screen off → on instead of pushing a duplicate trackName', async () => {
    const { events, waitPublish } = makeEvents();
    const sfu = new SfuManager(events);

    // Share the screen: one transceiver, one tracks/new push, announced.
    let published = waitPublish();
    const screenA = makeStream('screen', '-a');
    sfu.addLocalStream(screenA, 'screen');
    await published;
    const pc = createdPcs[0];
    expect(pc.transceiverCount).toBe(1);
    const sender = pc.lastSender!;

    // Stop sharing: halts the track (replaceTrack(null)) and drops it from the
    // announced directory, but keeps the transceiver for reuse.
    published = waitPublish();
    sfu.removeLocalStream(screenA);
    await published;
    expect(events.onPublished).toHaveBeenLastCalledWith('sess-1', []);
    expect(sender._replaced()).toContain(null);

    fetchMock.mockClear();

    // Share again: must resume the SAME transceiver via replaceTrack, NOT add a
    // second one or push a duplicate 'screen' (which left Cloudflare with two
    // 'screen' tracks and blacked the remote out — #150).
    published = waitPublish();
    const screenB = makeStream('screen', '-b');
    sfu.addLocalStream(screenB, 'screen');
    await published;

    expect(sender._replaced()).toContain(screenB.getVideoTracks()[0]);
    expect(pc.transceiverCount).toBe(1);
    const repushed = fetchMock.mock.calls.some((c) => String(c[0]).includes('/tracks/new'));
    expect(repushed).toBe(false);
    // 'screen' is back in the directory, so peers re-pull it.
    expect(events.onPublished).toHaveBeenLastCalledWith('sess-1', [
      { kind: 'screen', trackName: 'screen' },
    ]);
    expect(events.onFailed).not.toHaveBeenCalled();
  });
});

const settle = async () => {
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
};

describe('SfuManager closeAll emits closure events (SFU→mesh ghost tiles)', () => {
  it('emits onPeerClosed for each pulled remote peer so the UI drops their tile', async () => {
    const { events } = makeEvents();
    const sfu = new SfuManager(events);
    sfu.setPeerTracks('peer-1', 'their-sess', [{ kind: 'cam', trackName: 'cam' }]);
    await settle();

    sfu.closeAll();
    expect(events.onPeerClosed).toHaveBeenCalledWith('peer-1');
  });
});

describe('SfuManager dropRemote closes the pulled track (downlink leak)', () => {
  it('sends tracks/close to Cloudflare when a peer stops publishing a track', async () => {
    const { events } = makeEvents();
    const sfu = new SfuManager(events);
    sfu.setPeerTracks('peer-1', 'their-sess', [{ kind: 'cam', trackName: 'cam' }]);
    await settle();
    fetchMock.mockClear();

    // The peer turns their camera off: reconcile drops it → dropRemote must ask
    // Cloudflare to stop delivering the pulled track, not just forget it locally.
    sfu.setPeerTracks('peer-1', 'their-sess', []);
    await settle();

    const closed = fetchMock.mock.calls.some((c) => String(c[0]).includes('/tracks/close'));
    expect(closed).toBe(true);
    expect(events.onFailed).not.toHaveBeenCalled();
  });
});

describe('SfuManager control-plane retry (issue #186)', () => {
  it('retries a transient network failure instead of failing the op', async () => {
    let calls = 0;
    fetchMock = mock(async (url: string) => {
      const u = String(url);
      if (u.includes('/sessions/new')) {
        calls++;
        if (calls === 1) throw new Error('connection reset');
        return jsonRes({ sessionId: 'sess-1' });
      }
      if (u.includes('/tracks/new')) {
        return jsonRes({
          sessionDescription: { type: 'answer', sdp: 'v=0\r\n' },
          tracks: [{ mid: '0' }],
        });
      }
      return jsonRes({});
    });
    globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;

    const { events, waitPublish } = makeEvents();
    const sfu = new SfuManager(events);
    const published = waitPublish();
    sfu.addLocalStream(makeStream('mic'), 'mic');
    await published;

    expect(calls).toBe(2);
    expect(events.onFailed).not.toHaveBeenCalled();
  });

  it('does not retry a non-transient 4xx — the op fails and onFailed fires', async () => {
    let sessionCalls = 0;
    fetchMock = mock(async (url: string) => {
      const u = String(url);
      if (u.includes('/sessions/new')) {
        sessionCalls++;
        return { ok: false, status: 400, json: async () => ({}) } as unknown as Response;
      }
      return jsonRes({});
    });
    globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;

    const { events } = makeEvents();
    const sfu = new SfuManager(events);
    sfu.addLocalStream(makeStream('mic'), 'mic');
    // Let the op chain settle (no retry sleeps for a 400).
    for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));

    expect(sessionCalls).toBe(1);
    expect(events.onFailed).toHaveBeenCalledTimes(1);
  });
});

describe('SfuManager peer session change re-pull (issue #186)', () => {
  it('drops and re-pulls a peer whose announced sessionId changed', async () => {
    const { events } = makeEvents();
    const sfu = new SfuManager(events);

    sfu.setPeerTracks('peer-1', 'sess-A', [{ kind: 'cam', trackName: 'cam' }]);
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    const pullsAfterFirst = fetchMock.mock.calls.filter((c) =>
      String(c[0]).includes('/tracks/new'),
    ).length;
    expect(pullsAfterFirst).toBe(1);

    // Same kinds, new session (the peer rebuilt its SFU transport): the stale
    // pull must be closed and a fresh pull issued against the new session.
    sfu.setPeerTracks('peer-1', 'sess-B', [{ kind: 'cam', trackName: 'cam' }]);
    for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));

    const pulls = fetchMock.mock.calls.filter((c) => String(c[0]).includes('/tracks/new')).length;
    const closes = fetchMock.mock.calls.filter((c) =>
      String(c[0]).includes('/tracks/close'),
    ).length;
    expect(pulls).toBe(2);
    expect(closes).toBe(1);
    expect(events.onFailed).not.toHaveBeenCalled();
  });

  it('does not re-pull when the sessionId is unchanged', async () => {
    const { events } = makeEvents();
    const sfu = new SfuManager(events);

    sfu.setPeerTracks('peer-1', 'sess-A', [{ kind: 'cam', trackName: 'cam' }]);
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    sfu.setPeerTracks('peer-1', 'sess-A', [{ kind: 'cam', trackName: 'cam' }]);
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));

    const pulls = fetchMock.mock.calls.filter((c) => String(c[0]).includes('/tracks/new')).length;
    expect(pulls).toBe(1);
  });
});

describe('SfuManager pull renegotiation failure is isolated to that peer', () => {
  // Fire scheduled retries immediately so the backoff doesn't slow the test.
  let timeoutSpy: ReturnType<typeof spyOn>;
  let delays: number[];
  beforeEach(() => {
    delays = [];
    timeoutSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: () => void,
      ms?: number,
    ) => {
      if (ms) delays.push(ms);
      queueMicrotask(fn);
      return 0;
    }) as unknown as typeof setTimeout);
  });
  afterEach(() => timeoutSpy.mockRestore());

  const flush = async () => {
    for (let i = 0; i < 50; i++) await new Promise<void>((r) => queueMicrotask(r));
  };

  // A pull whose immediate renegotiation the SFU rejects, for the first
  // `failures` renegotiate calls. Each pull registers the track, then the
  // renegotiate PUT fails — the rollback must hand it to the per-peer retry.
  function failRenegotiations(failures: number) {
    let renegs = 0;
    fetchMock = mock(async (url: string) => {
      const u = String(url);
      if (u.includes('/api/turn-credentials')) return jsonRes([]);
      if (u.includes('/sessions/new')) return jsonRes({ sessionId: 'sess-1' });
      if (u.includes('/tracks/new')) {
        return jsonRes({
          requiresImmediateRenegotiation: true,
          sessionDescription: { type: 'offer', sdp: 'v=0\r\n' },
          tracks: [{ mid: '0' }],
        });
      }
      if (u.includes('/renegotiate')) {
        renegs++;
        if (renegs <= failures) return jsonRes({ errorCode: 'renegotiation_failed' });
        return jsonRes({});
      }
      return jsonRes({});
    });
    globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;
    const pulls = () =>
      fetchMock.mock.calls.filter((c) => String(c[0]).includes('/tracks/new')).length;
    return { pulls };
  }

  it('retries per peer with backoff instead of rebuilding the whole transport', async () => {
    const { pulls } = failRenegotiations(2);
    const { events } = makeEvents();
    const sfu = new SfuManager(events);

    sfu.setPeerTracks('peer-1', 'their-sess', [{ kind: 'cam', trackName: 'cam' }]);
    await flush();

    // First try + two retries (third renegotiation succeeds). Crucially the
    // transport is never failed, so no rebuild ripples a re-pull onto the group.
    expect(pulls()).toBe(3);
    expect(delays).toEqual([1000, 2000]);
    expect(events.onFailed).not.toHaveBeenCalled();
  });

  it('falls back to the failure path once the per-peer retries are exhausted', async () => {
    const { pulls } = failRenegotiations(Number.POSITIVE_INFINITY);
    const { events } = makeEvents();
    const sfu = new SfuManager(events);

    sfu.setPeerTracks('peer-1', 'their-sess', [{ kind: 'cam', trackName: 'cam' }]);
    await flush();

    expect(pulls()).toBe(4); // first try + 3 retries, then give up
    expect(events.onFailed).toHaveBeenCalledTimes(1);
  });
});

describe('SfuManager peer session change keeps the tile up (no group-wide blink)', () => {
  // deferStreamRemoval is the only setTimeout here; capture it so the test can
  // decide when the grace elapses.
  let timeoutSpy: ReturnType<typeof spyOn>;
  let sweeps: (() => void)[];
  beforeEach(() => {
    sweeps = [];
    timeoutSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: () => void,
      ms?: number,
    ) => {
      if (ms) sweeps.push(fn);
      else queueMicrotask(fn);
      return 0;
    }) as unknown as typeof setTimeout);
  });
  afterEach(() => timeoutSpy.mockRestore());

  const flush = async () => {
    for (let i = 0; i < 50; i++) await new Promise<void>((r) => queueMicrotask(r));
  };
  const currentPc = () => createdPcs[createdPcs.length - 1]!;

  it('defers the old tile removal and skips it once the re-pull replaces it', async () => {
    const { events } = makeEvents();
    const sfu = new SfuManager(events);

    sfu.setPeerTracks('peer-1', 'sess-A', [{ kind: 'cam', trackName: 'cam' }]);
    await flush();
    currentPc().emitTrack('0', 'trk-a'); // the SFU delivers the pulled track
    expect(events.onRemoteStream).toHaveBeenCalledTimes(1);

    // The peer rebuilt (new session): the tile must NOT be torn down now.
    sfu.setPeerTracks('peer-1', 'sess-B', [{ kind: 'cam', trackName: 'cam' }]);
    await flush();
    expect(events.onRemoteStreamRemoved).not.toHaveBeenCalled();
    expect(sweeps).toHaveLength(1);

    // The re-pull lands and replaces the tile in place (new stream id).
    currentPc().emitTrack('1', 'trk-b');
    // The grace elapses: the deferred removal targets the OLD stream, which is no
    // longer current, so it is skipped — the tile never blinked.
    sweeps[0]!();
    expect(events.onRemoteStreamRemoved).not.toHaveBeenCalled();
    expect(events.onFailed).not.toHaveBeenCalled();
  });

  it('removes the stale tile after the grace when the re-pull never brings it back', async () => {
    const { events } = makeEvents();
    const sfu = new SfuManager(events);

    sfu.setPeerTracks('peer-1', 'sess-A', [{ kind: 'cam', trackName: 'cam' }]);
    await flush();
    currentPc().emitTrack('0', 'trk-a');

    // The peer rebuilt AND dropped the camera: nothing re-pulls the cam tile.
    sfu.setPeerTracks('peer-1', 'sess-B', [{ kind: 'mic', trackName: 'mic' }]);
    await flush();
    expect(events.onRemoteStreamRemoved).not.toHaveBeenCalled();

    // Grace elapses with no replacement → the frozen tile is finally swept.
    expect(sweeps).toHaveLength(1);
    sweeps[0]!();
    expect(events.onRemoteStreamRemoved).toHaveBeenCalledWith('peer-1', 'ms-trk-a');
    expect(events.onFailed).not.toHaveBeenCalled();
  });
});

describe('SfuManager send caps by uplink tier (shrink, never stop)', () => {
  it('shrinks every live camera layer in place — no new transceiver, no repush', async () => {
    const { events, waitPublish } = makeEvents();
    const sfu = new SfuManager(events);
    const published = waitPublish();
    sfu.addLocalStream(makeStream('cam'), 'cam');
    await published;
    const pc = createdPcs[0];
    fetchMock.mockClear();

    sfu.setSendCaps(sfuCamLayersForTier(3, true), sfuScreenCapForTier(3));
    await settle();

    const encs = pc.lastSender!._params().encodings as {
      rid?: string;
      maxBitrate?: number;
      maxFramerate?: number;
      scaleResolutionDownBy?: number;
      active?: boolean;
    }[];
    // All three rids are still there and still sending, just thinner — at the
    // same resolution, so the encoder is not restarted (#311).
    expect(encs.map((e) => e.rid)).toEqual(['f', 'h', 'q']);
    const want = sfuCamLayersForTier(3, true);
    encs.forEach((e, i) => {
      expect(e.active).not.toBe(false);
      expect(e.maxBitrate).toBe(want[i].maxBitrate);
      expect(e.maxFramerate).toBe(8);
      expect(e.scaleResolutionDownBy).toBe(SFU_CAM_LAYERS[i].scaleResolutionDownBy);
    });
    expect(pc.transceiverCount).toBe(1);
    expect(fetchMock.mock.calls.some((c) => String(c[0]).includes('/tracks/new'))).toBe(false);
    expect(events.onFailed).not.toHaveBeenCalled();
  });

  it('a camera published while the uplink is bad starts on the shrunk layers', async () => {
    const { events, waitPublish } = makeEvents();
    const sfu = new SfuManager(events);
    sfu.setSendCaps(sfuCamLayersForTier(2), sfuScreenCapForTier(2));
    const published = waitPublish();
    sfu.addLocalStream(makeStream('cam'), 'cam');
    await published;
    const encs = createdPcs[0].lastSender!._params().encodings as { maxBitrate?: number }[];
    expect(encs.map((e) => e.maxBitrate)).toEqual(sfuCamLayersForTier(2).map((l) => l.maxBitrate));
  });

  it('caps the screen share and keeps it after the share tuning', async () => {
    const { events, waitPublish } = makeEvents();
    const sfu = new SfuManager(events);
    sfu.setSendCaps(sfuCamLayersForTier(3), sfuScreenCapForTier(3));
    const published = waitPublish();
    sfu.addLocalStream(makeStream('screen', '', { width: 1920, height: 1080 }), 'screen');
    await published;
    const enc = createdPcs[0].lastSender!._params().encodings[0] as {
      maxBitrate?: number;
      maxFramerate?: number;
    };
    expect(enc.maxBitrate).toBe(sfuScreenCapForTier(3).maxBitrate);
    expect(enc.maxFramerate).toBe(sfuScreenCapForTier(3).maxFramerate);
  });
});

describe('SfuManager ops superseded by closeAll (issue #196)', () => {
  it('a rebuild mid-op neither trips onFailed nor lets the stale op touch the new transport', async () => {
    // Hold the first session/new so the publish op is mid-await when the App
    // rebuilds the transport (closeAll → re-publish, as in onSfuFailed).
    let releaseFirst!: () => void;
    let sessionCalls = 0;
    const bodies: string[] = [];
    fetchMock = mock(async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (typeof init?.body === 'string') bodies.push(init.body);
      if (u.includes('/api/turn-credentials')) return jsonRes([]);
      if (u.includes('/sessions/new')) {
        sessionCalls++;
        if (sessionCalls === 1) {
          await new Promise<void>((r) => (releaseFirst = r));
          return jsonRes({ sessionId: 'sess-old' });
        }
        return jsonRes({ sessionId: 'sess-new' });
      }
      if (u.includes('/tracks/new')) {
        return jsonRes({
          sessionDescription: { type: 'answer', sdp: 'v=0\r\n' },
          tracks: [{ mid: '0' }],
        });
      }
      return jsonRes({});
    });
    globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;

    const { events, waitPublish } = makeEvents();
    const sfu = new SfuManager(events);
    sfu.addLocalStream(makeStream('mic'), 'mic');
    // Queued behind the held op, before the rebuild: must not run afterwards.
    sfu.setPeerTracks('peer-1', 'their-old', [{ kind: 'cam', trackName: 'cam' }]);
    await settle();
    expect(sessionCalls).toBe(1);

    // Rebuild while the publish is mid-flight.
    sfu.closeAll();
    const published = waitPublish();
    sfu.addLocalStream(makeStream('mic'), 'mic');
    releaseFirst();
    await published;
    for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));

    // The stale op bailed quietly: no spurious failure (→ a stacked rebuild).
    expect(events.onFailed).not.toHaveBeenCalled();
    // Only the rebuilt session was announced; the stale one never leaked in.
    expect(events.onPublished).toHaveBeenCalledTimes(1);
    expect(events.onPublished).toHaveBeenLastCalledWith('sess-new', [
      { kind: 'mic', trackName: 'mic' },
    ]);
    // The pre-rebuild pull was skipped rather than replayed against the new PC.
    expect(bodies.some((b) => b.includes('their-old'))).toBe(false);
  });

  it('closeAll while the PC awaits ICE leaves no ghost PC behind', async () => {
    resetIceCache();
    let releaseIce!: () => void;
    fetchMock = mock(async (url: string) => {
      if (String(url).includes('/api/turn-credentials')) {
        await new Promise<void>((r) => (releaseIce = r));
        return jsonRes([]);
      }
      return jsonRes({ sessionId: 'sess-1' });
    });
    globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;

    const { events } = makeEvents();
    const sfu = new SfuManager(events);
    sfu.addLocalStream(makeStream('cam'), 'cam');
    await settle();

    // Group disperses while ensurePc is still fetching credentials.
    sfu.closeAll();
    releaseIce();
    for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));

    expect(createdPcs).toHaveLength(0);
    expect(sfu.active).toBe(false);
    expect(events.onFailed).not.toHaveBeenCalled();
  });
});

describe('SfuManager control-plane timeout (issue #194)', () => {
  it('aborts a request that never answers and retries instead of stalling the op chain', async () => {
    // Each attempt's deadline signal is handed to the test so it can fire the
    // timeout by hand instead of waiting SFU_API_TIMEOUT_MS in real time.
    const deadlines: { ms: number; ctl: AbortController }[] = [];
    const timeoutSpy = spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
      const ctl = new AbortController();
      deadlines.push({ ms, ctl });
      return ctl.signal;
    });
    try {
      let sessionCalls = 0;
      fetchMock = mock(async (url: string, init?: RequestInit) => {
        const u = String(url);
        if (u.includes('/sessions/new')) {
          sessionCalls++;
          // First attempt hangs until its deadline fires (half-open TCP).
          if (sessionCalls === 1) {
            return new Promise<Response>((_res, rej) => {
              init?.signal?.addEventListener('abort', () =>
                rej(new DOMException('timed out', 'TimeoutError')),
              );
            });
          }
          return jsonRes({ sessionId: 'sess-1' });
        }
        if (u.includes('/tracks/new')) {
          return jsonRes({
            sessionDescription: { type: 'answer', sdp: 'v=0\r\n' },
            tracks: [{ mid: '0' }],
          });
        }
        return jsonRes({});
      });
      globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;

      const { events, waitPublish } = makeEvents();
      const sfu = new SfuManager(events);
      const published = waitPublish();
      sfu.addLocalStream(makeStream('mic'), 'mic');
      await settle();

      // The hung request carries the control-plane deadline; firing it lets the
      // retry go through and the publish completes.
      expect(sessionCalls).toBe(1);
      const first = deadlines.find((d) => d.ms === SFU_API_TIMEOUT_MS);
      expect(first).toBeDefined();
      first!.ctl.abort();
      await published;

      expect(sessionCalls).toBe(2);
      expect(events.onFailed).not.toHaveBeenCalled();
    } finally {
      timeoutSpy.mockRestore();
    }
  });
});

describe('SfuManager rejected pull is isolated to that peer (issue #250)', () => {
  // Fire scheduled retries immediately so the backoff doesn't slow the test.
  let timeoutSpy: ReturnType<typeof spyOn>;
  let delays: number[];
  beforeEach(() => {
    delays = [];
    timeoutSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: () => void,
      ms?: number,
    ) => {
      if (ms) delays.push(ms);
      queueMicrotask(fn);
      return 0;
    }) as unknown as typeof setTimeout);
  });
  afterEach(() => timeoutSpy.mockRestore());

  const flush = async () => {
    for (let i = 0; i < 50; i++) await new Promise<void>((r) => queueMicrotask(r));
  };

  // tracks/new answers with a per-track error for the first `rejects` pulls.
  function rejectPulls(rejects: number) {
    let pulls = 0;
    fetchMock = mock(async (url: string) => {
      const u = String(url);
      if (u.includes('/api/turn-credentials')) return jsonRes([]);
      if (u.includes('/sessions/new')) return jsonRes({ sessionId: 'sess-1' });
      if (u.includes('/tracks/new')) {
        pulls++;
        if (pulls <= rejects) return jsonRes({ tracks: [{ errorCode: 'not_found' }] });
        return jsonRes({
          sessionDescription: { type: 'answer', sdp: 'v=0\r\n' },
          tracks: [{ mid: '0' }],
        });
      }
      return jsonRes({});
    });
    globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;
    return () => pulls;
  }

  it('retries a rejected pull with backoff instead of failing the transport', async () => {
    const pulls = rejectPulls(2);
    const { events } = makeEvents();
    const sfu = new SfuManager(events);

    sfu.setPeerTracks('peer-1', 'their-sess', [{ kind: 'cam', trackName: 'cam' }]);
    await flush();

    expect(pulls()).toBe(3);
    expect(delays).toEqual([1000, 2000]);
    expect(events.onFailed).not.toHaveBeenCalled();
  });

  it('drops the retry once a newer directory for the peer arrives', async () => {
    const pulls = rejectPulls(1);
    const { events } = makeEvents();
    const sfu = new SfuManager(events);

    // Hold the retry so a fresh directory can land first.
    const pending: (() => void)[] = [];
    timeoutSpy.mockImplementation(((fn: () => void, ms?: number) => {
      if (ms) pending.push(fn);
      else queueMicrotask(fn);
      return 0;
    }) as unknown as typeof setTimeout);

    sfu.setPeerTracks('peer-1', 'old-sess', [{ kind: 'cam', trackName: 'cam' }]);
    await flush();
    expect(pending).toHaveLength(1);

    // The peer rebuilt: its new directory pulls from the new session.
    sfu.setPeerTracks('peer-1', 'new-sess', [{ kind: 'cam', trackName: 'cam' }]);
    await flush();
    expect(pulls()).toBe(2);

    // The stale retry fires but must not pull the old session again.
    pending[0]!();
    await flush();
    expect(pulls()).toBe(2);
    expect(events.onFailed).not.toHaveBeenCalled();
  });

  it('falls back to the failure path once retries are exhausted', async () => {
    const pulls = rejectPulls(Number.POSITIVE_INFINITY);
    const { events } = makeEvents();
    const sfu = new SfuManager(events);

    sfu.setPeerTracks('peer-1', 'their-sess', [{ kind: 'cam', trackName: 'cam' }]);
    await flush();

    expect(pulls()).toBe(4); // first try + 3 retries
    expect(events.onFailed).toHaveBeenCalledTimes(1);
  });
});

describe('SfuManager keeps a healthy transport when one peer stays rejected', () => {
  // Hold every backoff timer so the test steps through retries explicitly
  // (with a healthy transport they never run out).
  let timeoutSpy: ReturnType<typeof spyOn>;
  let pending: { fn: () => void; ms: number }[];
  beforeEach(() => {
    pending = [];
    timeoutSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: () => void,
      ms?: number,
    ) => {
      if (ms) pending.push({ fn, ms });
      else queueMicrotask(fn);
      return 0;
    }) as unknown as typeof setTimeout);
  });
  afterEach(() => timeoutSpy.mockRestore());

  const flush = async () => {
    for (let i = 0; i < 50; i++) await new Promise<void>((r) => queueMicrotask(r));
  };
  const fireNext = async () => {
    pending.shift()!.fn();
    await flush();
  };

  // tracks/new rejects every pull from the 'stale' session and accepts the rest.
  function rejectStaleSession() {
    let mids = 0;
    fetchMock = mock(async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes('/api/turn-credentials')) return jsonRes([]);
      if (u.includes('/sessions/new')) return jsonRes({ sessionId: 'sess-1' });
      if (u.includes('/tracks/new')) {
        return jsonRes({
          sessionDescription: { type: 'answer', sdp: 'v=0\r\n' },
          tracks: requestedTracks(init).map((t) =>
            t.sessionId === 'stale' ? { errorCode: 'not_found' } : { mid: String(mids++) },
          ),
        });
      }
      return jsonRes({});
    });
    globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;
    return () =>
      fetchMock.mock.calls
        .filter((c) => String(c[0]).includes('/tracks/new'))
        .filter((c) => requestedTracks(c[1] as RequestInit)[0]?.sessionId === 'stale').length;
  }

  it('retries the stale peer slowly instead of rebuilding while others play', async () => {
    const stalePulls = rejectStaleSession();
    const { events } = makeEvents();
    const sfu = new SfuManager(events);

    sfu.setPeerTracks('peer-ok', 'good', [{ kind: 'cam', trackName: 'cam' }]);
    await flush();
    createdPcs[createdPcs.length - 1]!.emitTrack('0', 'trk-ok'); // its media arrives
    sfu.setPeerTracks('peer-stale', 'stale', [{ kind: 'cam', trackName: 'cam' }]);
    await flush();

    for (let i = 0; i < 5; i++) await fireNext();

    expect(stalePulls()).toBe(6); // first try + 3 backoff retries + 2 slow retries
    expect(pending[0]?.ms).toBe(SFU_PULL_SLOW_RETRY_MS);
    expect(events.onFailed).not.toHaveBeenCalled();
  });

  it('still takes the failure path when no other peer media is flowing', async () => {
    const stalePulls = rejectStaleSession();
    const { events } = makeEvents();
    const sfu = new SfuManager(events);

    sfu.setPeerTracks('peer-stale', 'stale', [{ kind: 'cam', trackName: 'cam' }]);
    await flush();
    for (let i = 0; i < 3; i++) await fireNext();

    expect(stalePulls()).toBe(4);
    expect(events.onFailed).toHaveBeenCalledTimes(1);
  });
});

describe('SfuManager batched, mic-first pulls (issue #254)', () => {
  const flush = async () => {
    for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
  };
  const pullBodies = () =>
    fetchMock.mock.calls
      .filter((c) => String(c[0]).includes('/tracks/new'))
      .map((c) => requestedTracks(c[1] as RequestInit));

  it('pulls every peer in two requests: all mics first, then all video', async () => {
    const { events } = makeEvents();
    const sfu = new SfuManager(events);
    const both = [
      { kind: 'cam' as const, trackName: 'cam' },
      { kind: 'mic' as const, trackName: 'mic' },
    ];
    sfu.setPeerTracks('peer-1', 'sess-A', both);
    sfu.setPeerTracks('peer-2', 'sess-B', both);
    await flush();

    const bodies = pullBodies();
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toEqual([
      { location: 'remote', sessionId: 'sess-A', trackName: 'mic' },
      { location: 'remote', sessionId: 'sess-B', trackName: 'mic' },
    ] as never);
    expect(bodies[1].map((t) => t.trackName)).toEqual(['cam', 'cam']);
    expect(events.onFailed).not.toHaveBeenCalled();
  });

  it('a per-track rejection in a batch keeps the other peers pulled', async () => {
    let calls = 0;
    fetchMock = mock(async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes('/api/turn-credentials')) return jsonRes([]);
      if (u.includes('/sessions/new')) return jsonRes({ sessionId: 'sess-1' });
      if (u.includes('/tracks/new')) {
        calls++;
        return jsonRes({
          sessionDescription: { type: 'answer', sdp: 'v=0\r\n' },
          tracks: requestedTracks(init).map((t) =>
            t.sessionId === 'stale' ? { errorCode: 'not_found' } : { mid: String(calls) },
          ),
        });
      }
      return jsonRes({});
    });
    globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;
    const { events } = makeEvents();
    const sfu = new SfuManager(events);

    sfu.setPeerTracks('peer-1', 'stale', [{ kind: 'mic', trackName: 'mic' }]);
    sfu.setPeerTracks('peer-2', 'fresh', [{ kind: 'mic', trackName: 'mic' }]);
    await flush();

    // One batched request; only peer-1 waits for a retry (peer-2 isn't re-pulled).
    expect(calls).toBe(1);
    expect(events.onFailed).not.toHaveBeenCalled();
    sfu.closeAll(); // cancel the pending retry
  });

  it('a request-level rejection splits the batch so one bad track cannot block the rest', async () => {
    fetchMock = mock(async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes('/api/turn-credentials')) return jsonRes([]);
      if (u.includes('/sessions/new')) return jsonRes({ sessionId: 'sess-1' });
      if (u.includes('/tracks/new')) {
        const tracks = requestedTracks(init);
        if (tracks.some((t) => t.sessionId === 'stale')) {
          return jsonRes({ errorCode: 'bad_request', errorDescription: 'no such session' });
        }
        return jsonRes({
          sessionDescription: { type: 'answer', sdp: 'v=0\r\n' },
          tracks: tracks.map(() => ({ mid: String(nextMid++) })),
        });
      }
      return jsonRes({});
    });
    globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;
    const { events } = makeEvents();
    const sfu = new SfuManager(events);

    sfu.setPeerTracks('peer-1', 'stale', [{ kind: 'mic', trackName: 'mic' }]);
    sfu.setPeerTracks('peer-2', 'fresh', [{ kind: 'mic', trackName: 'mic' }]);
    await flush();

    // Batch (2) refused → each alone: stale refused, fresh pulled.
    expect(pullBodies().map((b) => b.length)).toEqual([2, 1, 1]);
    expect(events.onFailed).not.toHaveBeenCalled();
    sfu.closeAll();
  });
});

describe('SfuManager closeAll keepTiles (issue #254)', () => {
  it('suppresses the closure events so a rebuild keeps the tiles up', async () => {
    const { events } = makeEvents();
    const sfu = new SfuManager(events);
    sfu.setPeerTracks('peer-1', 'their-sess', [{ kind: 'cam', trackName: 'cam' }]);
    await settle();

    sfu.closeAll({ keepTiles: true });
    expect(events.onPeerClosed).not.toHaveBeenCalled();
    expect(events.onRemoteStreamRemoved).not.toHaveBeenCalled();
  });
});

describe('SfuManager setPreferredLayer reports a real change (issue #312)', () => {
  it('returns true only when the rid of a pulled camera changes', async () => {
    const { events } = makeEvents();
    const sfu = new SfuManager(events);
    sfu.setPeerTracks('peer-1', 'sess-A', [{ kind: 'cam', trackName: 'cam' }]);
    for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0));

    expect(sfu.setPreferredLayer('nobody', 'cam', 'h')).toBe(false);
    expect(sfu.setPreferredLayer('peer-1', 'cam', 'h')).toBe(true);
    expect(sfu.setPreferredLayer('peer-1', 'cam', 'h')).toBe(false);
    expect(sfu.setPreferredLayer('peer-1', 'cam', 'q')).toBe(true);
    for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0));
    expect(events.onFailed).not.toHaveBeenCalled();
  });
});

describe('SfuManager muted mic stays in the directory', () => {
  it('mute keeps the mic announced; unmute is replaceTrack only', async () => {
    const { events, waitPublish } = makeEvents();
    const sfu = new SfuManager(events);
    const published = waitPublish();
    const mic = makeStream('mic');
    sfu.addLocalStream(mic, 'mic');
    await published;
    const sender = createdPcs[0].lastSender!;
    events.onPublished.mockClear();
    fetchMock.mockClear();

    sfu.removeLocalStream(mic);
    await settle();
    // Sending stopped, but listeners are not told to drop their pull.
    expect(sender._replaced()).toContain(null);
    expect(events.onPublished).not.toHaveBeenCalled();

    const mic2 = makeStream('mic', '-2');
    sfu.addLocalStream(mic2, 'mic');
    await settle();
    expect(sender._replaced()).toContain(mic2.getAudioTracks()[0]);
    // Nothing is sent to the SFU, and the directory announced is unchanged.
    expect(fetchMock).not.toHaveBeenCalled();
    expect(events.onPublished).toHaveBeenLastCalledWith('sess-1', [
      { kind: 'mic', trackName: 'mic' },
    ]);
    expect(createdPcs[0].transceiverCount).toBe(1);
  });

  // Cloudflare drops a pushed track whose first packet does not arrive within
  // 30 seconds, so the reserved slot has to send something from the start. A
  // mic that has already carried media may go quiet: it survives the pause.
  it('the reserved mic slot sends silence until the mic is turned on', async () => {
    const silence = { kind: 'audio', id: 'silence' } as unknown as MediaStreamTrack;
    const { events, waitPublish } = makeEvents();
    const sfu = new SfuManager(events, () => silence);
    let published = waitPublish();
    sfu.addLocalStream(makeStream('cam'), 'cam');
    await published;
    const slot = createdPcs[0].reservedSlots[0];
    expect(slot._replaced()).toEqual([silence]);

    published = waitPublish();
    const mic = makeStream('mic');
    sfu.addLocalStream(mic, 'mic');
    await published;
    expect(slot._replaced().at(-1)).toBe(mic.getAudioTracks()[0]);

    sfu.removeLocalStream(mic);
    await settle();
    expect(slot._replaced().at(-1)).toBe(null);
  });

  // A listener who never published has no slot from a video push: reserve one
  // before the first pull, so their first mic-on is a replaceTrack rather than
  // a re-offer that renegotiates every pulled track.
  it('reserves the mic slot before the first pull, and mic-on reuses it', async () => {
    const silence = { kind: 'audio', id: 'silence' } as unknown as MediaStreamTrack;
    const { events, waitPublish } = makeEvents();
    const sfu = new SfuManager(events, () => silence);
    sfu.setPeerTracks('peer-1', 'their-sess', [{ kind: 'mic', trackName: 'mic' }]);
    await settle();
    const pc = createdPcs[0];
    expect(pc.reservedSlots.length).toBe(1);
    expect(pc.reservedSlots[0]._replaced()).toEqual([silence]);
    const bodies = fetchMock.mock.calls
      .filter((c) => String(c[0]).includes('/tracks/new'))
      .map((c) => JSON.parse((c[1] as { body: string }).body).tracks[0].location);
    expect(bodies).toEqual(['local', 'remote']);

    // A second pull does not reserve again.
    sfu.setPeerTracks('peer-2', 'sess-2', [{ kind: 'mic', trackName: 'mic' }]);
    await settle();
    expect(pc.reservedSlots.length).toBe(1);

    const published = waitPublish();
    const mic = makeStream('mic');
    sfu.addLocalStream(mic, 'mic');
    await published;
    expect(pc.transceiverCount).toBe(0);
    expect(pc.reservedSlots[0]._replaced().at(-1)).toBe(mic.getAudioTracks()[0]);
  });

  it('skips the reservation when no silent track is available', async () => {
    const { events } = makeEvents();
    const sfu = new SfuManager(events, () => null);
    sfu.setPeerTracks('peer-1', 'their-sess', [{ kind: 'mic', trackName: 'mic' }]);
    await settle();
    expect(createdPcs[0].reservedSlots.length).toBe(0);
  });

  it('a camera turned off still leaves the directory', async () => {
    const { events, waitPublish } = makeEvents();
    const sfu = new SfuManager(events);
    let published = waitPublish();
    const cam = makeStream('cam');
    sfu.addLocalStream(cam, 'cam');
    await published;

    published = waitPublish();
    sfu.removeLocalStream(cam);
    await published;
    expect(events.onPublished).toHaveBeenLastCalledWith('sess-1', []);
  });
});

describe('SfuManager batches layer requests', () => {
  it('sends every layer change made in one tick as a single tracks/update', async () => {
    const { events } = makeEvents();
    const sfu = new SfuManager(events);
    for (const id of ['a', 'b', 'c']) {
      sfu.setPeerTracks(id, `sess-${id}`, [{ kind: 'cam', trackName: 'cam' }]);
    }
    await settle();
    fetchMock.mockClear();

    for (const id of ['a', 'b', 'c']) sfu.setPreferredLayer(id, 'cam', 'h');
    // A change superseded before the request goes out is sent once, as the last.
    sfu.setPreferredLayer('c', 'cam', 'q');
    await settle();

    const updates = fetchMock.mock.calls.filter((c) => String(c[0]).includes('/tracks/update'));
    expect(updates.length).toBe(1);
    const body = JSON.parse((updates[0][1] as RequestInit).body as string) as {
      tracks: { mid: string; simulcast: { preferredRid: string } }[];
    };
    expect(body.tracks.map((t) => t.simulcast.preferredRid)).toEqual(['h', 'h', 'q']);
    expect(new Set(body.tracks.map((t) => t.mid)).size).toBe(3);
  });
});

describe('SfuManager paused camera pulls', () => {
  const pulled = () =>
    fetchMock.mock.calls
      .filter((c) => String(c[0]).includes('/tracks/new'))
      .flatMap((c) => requestedTracks(c[1] as RequestInit).map((t) => t.trackName));
  const closes = () =>
    fetchMock.mock.calls.filter((c) => String(c[0]).includes('/tracks/close')).length;

  it('drops a paused camera, keeps the mic, and pulls the camera again on resume', async () => {
    const { events } = makeEvents();
    const sfu = new SfuManager(events);
    sfu.setPeerTracks('peer-1', 'their-sess', [
      { kind: 'mic', trackName: 'mic' },
      { kind: 'cam', trackName: 'cam' },
    ]);
    await settle();
    expect(pulled()).toEqual(['mic', 'cam']);
    fetchMock.mockClear();

    sfu.setCamPaused('peer-1', true);
    await settle();
    expect(closes()).toBe(1); // the camera only
    expect(pulled()).toEqual([]);

    // A fresh directory while paused still leaves the camera alone.
    sfu.setPeerTracks('peer-1', 'their-sess', [
      { kind: 'mic', trackName: 'mic' },
      { kind: 'cam', trackName: 'cam' },
    ]);
    await settle();
    expect(pulled()).toEqual([]);

    sfu.setCamPaused('peer-1', false);
    await settle();
    expect(pulled()).toEqual(['cam']);
    expect(events.onFailed).not.toHaveBeenCalled();
  });

  it('is a no-op when the state does not change', async () => {
    const { events } = makeEvents();
    const sfu = new SfuManager(events);
    sfu.setPeerTracks('peer-1', 'their-sess', [{ kind: 'cam', trackName: 'cam' }]);
    await settle();
    fetchMock.mockClear();
    sfu.setCamPaused('peer-1', false);
    await settle();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('SfuManager pull request failure on a live transport', () => {
  let timeoutSpy: ReturnType<typeof spyOn>;
  beforeEach(() => {
    timeoutSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void) => {
      queueMicrotask(fn);
      return 0;
    }) as unknown as typeof setTimeout);
  });
  afterEach(() => {
    timeoutSpy.mockRestore();
    fakeConnectionState = 'new';
  });
  const flush = async () => {
    for (let i = 0; i < 80; i++) await new Promise<void>((r) => queueMicrotask(r));
  };

  // tracks/new answers 503 for its first `failures` calls.
  function failPulls(failures: number) {
    let calls = 0;
    fetchMock = mock(async (url: string) => {
      const u = String(url);
      if (u.includes('/api/turn-credentials')) return jsonRes([]);
      if (u.includes('/sessions/new')) return jsonRes({ sessionId: 'sess-1' });
      if (u.includes('/tracks/new')) {
        calls++;
        if (calls <= failures) return { ok: false, status: 503 } as unknown as Response;
        return jsonRes({
          sessionDescription: { type: 'answer', sdp: 'v=0\r\n' },
          tracks: [{ mid: '0' }],
        });
      }
      return jsonRes({});
    });
    globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;
    return () => calls;
  }

  it('retries the pull instead of rebuilding while our media is connected', async () => {
    fakeConnectionState = 'connected';
    const calls = failPulls(3); // one whole request, every attempt
    const { events } = makeEvents();
    const sfu = new SfuManager(events);
    sfu.setPeerTracks('peer-1', 'their-sess', [{ kind: 'cam', trackName: 'cam' }]);
    await flush();

    expect(calls()).toBe(4); // 3 failed attempts, then the per-peer retry lands
    expect(events.onFailed).not.toHaveBeenCalled();
  });

  it('still fails the transport when it is not connected', async () => {
    failPulls(Number.POSITIVE_INFINITY);
    const { events } = makeEvents();
    const sfu = new SfuManager(events);
    sfu.setPeerTracks('peer-1', 'their-sess', [{ kind: 'cam', trackName: 'cam' }]);
    await flush();
    expect(events.onFailed).toHaveBeenCalledTimes(1);
  });
});
