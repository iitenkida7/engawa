import { describe, expect, it } from 'bun:test';
import {
  computeCamEncoding,
  computeScreenEncoding,
  SFU_CAM_LAYERS,
  SFU_SCREEN_MAX_BITRATE,
} from '@/rtc/cam-bitrate';
import {
  AVAIL_SIGNAL_MIN_SEND_KBPS,
  applyNetTierToCam,
  applyNetTierToScreen,
  classifyDownlink,
  classifySample,
  classifyUplink,
  INITIAL_TIER_STATE,
  type NetTier,
  sfuCamLayersForTier,
  sfuScreenCapForTier,
  TIER_DOWNGRADE_SAMPLES,
  TIER_HOLD_RESET_SAMPLES,
  TIER_RELAPSE_WINDOW_SAMPLES,
  TIER_UPGRADE_MAX_SAMPLES,
  TIER_UPGRADE_SAMPLES,
  type TierState,
  updateTierState,
} from '@/rtc/netquality';
import type { QualitySample } from '@/rtc/rtcstats';
import {
  computeJitterTargetMs,
  JITTER_BUFFER_TARGET_MAX_MS,
  JITTER_BUFFER_TARGET_MS,
} from '@/rtc/tune';

const sample = (over: Partial<QualitySample> = {}): QualitySample => ({
  conns: 1,
  sendKbps: 100,
  recvKbps: 100,
  ...over,
});

describe('classifySample', () => {
  it('is tier 0 on a healthy link', () => {
    expect(classifySample(sample({ rttMs: 40, sendLossPct: 0.5 }))).toBe(0);
  });

  it('tiers up on loss (worst of send/recv)', () => {
    expect(classifySample(sample({ sendLossPct: 2 }))).toBe(1);
    expect(classifySample(sample({ recvLossPct: 5 }))).toBe(2);
    expect(classifySample(sample({ sendLossPct: 1, recvLossPct: 10 }))).toBe(3);
  });

  it('tiers up on RTT', () => {
    expect(classifySample(sample({ rttMs: 250 }))).toBe(1);
    expect(classifySample(sample({ rttMs: 500 }))).toBe(2);
    expect(classifySample(sample({ rttMs: 800 }))).toBe(3);
  });

  it('tiers up when the uplink estimate collapses under real send load', () => {
    const loaded = { sendKbps: AVAIL_SIGNAL_MIN_SEND_KBPS };
    expect(classifySample(sample({ ...loaded, availableOutgoingKbps: 850 }))).toBe(1);
    expect(classifySample(sample({ ...loaded, availableOutgoingKbps: 400 }))).toBe(2);
    expect(classifySample(sample({ ...loaded, availableOutgoingKbps: 200 }))).toBe(3);
    // No estimate → the signal simply doesn't contribute.
    expect(classifySample(sample(loaded))).toBe(0);
  });

  it('floors at tier 2 when the encoder is CPU-bound (#261)', () => {
    expect(classifySample(sample({ cpuLimited: true }))).toBe(2);
    // A worse signal still wins — a starved CPU-bound device reaches tier 3.
    expect(classifySample(sample({ cpuLimited: true, rttMs: 800 }))).toBe(3);
  });

  it('ignores the uplink estimate in (near) audio-only calls where BWE never probes', () => {
    // ~40kbps of audio on a gigabit link still reports a low idle estimate;
    // that must not be read as congestion.
    expect(classifySample(sample({ sendKbps: 40, availableOutgoingKbps: 300 }))).toBe(0);
    // Loss/RTT still classify on their own.
    expect(classifySample(sample({ sendKbps: 40, recvLossPct: 5 }))).toBe(2);
  });

  it('takes the worst of the signals', () => {
    expect(
      classifySample(
        sample({
          sendKbps: AVAIL_SIGNAL_MIN_SEND_KBPS,
          rttMs: 260,
          availableOutgoingKbps: 200,
        }),
      ),
    ).toBe(3);
  });
});

describe('classifyUplink / classifyDownlink', () => {
  it('keeps receive loss off the uplink tier and send loss off the downlink tier', () => {
    const badDown = sample({ recvLossPct: 10 });
    expect(classifyDownlink(badDown)).toBe(3);
    expect(classifyUplink(badDown)).toBe(0);
    const badUp = sample({ sendLossPct: 10 });
    expect(classifyUplink(badUp)).toBe(3);
    expect(classifyDownlink(badUp)).toBe(0);
  });

  it('counts the uplink estimate only on the uplink', () => {
    const thin = sample({ sendKbps: AVAIL_SIGNAL_MIN_SEND_KBPS, availableOutgoingKbps: 200 });
    expect(classifyUplink(thin)).toBe(3);
    expect(classifyDownlink(thin)).toBe(0);
  });

  it('lets RTT and a CPU-bound encoder count on both sides', () => {
    expect(classifyUplink(sample({ rttMs: 500 }))).toBe(2);
    expect(classifyDownlink(sample({ rttMs: 500 }))).toBe(2);
    expect(classifyUplink(sample({ cpuLimited: true }))).toBe(2);
    expect(classifyDownlink(sample({ cpuLimited: true }))).toBe(2);
  });

  it('classifySample is the worse of the two', () => {
    expect(classifySample(sample({ sendLossPct: 2, recvLossPct: 10 }))).toBe(3);
  });
});

describe('sfuCamLayersForTier — shrink, never stop', () => {
  const total = (tier: NetTier, deep = false) =>
    sfuCamLayersForTier(tier, deep).reduce((sum, l) => sum + l.maxBitrate, 0);

  it('is the normal ladder at tier 0', () => {
    expect(sfuCamLayersForTier(0)).toEqual(SFU_CAM_LAYERS);
  });

  it('keeps every rid at every tier, in the same order', () => {
    const rids = SFU_CAM_LAYERS.map((l) => l.rid);
    for (const tier of [0, 1, 2, 3] as NetTier[]) {
      expect(sfuCamLayersForTier(tier).map((l) => l.rid)).toEqual(rids);
      expect(sfuCamLayersForTier(tier, true).map((l) => l.rid)).toEqual(rids);
    }
  });

  it('only ever shrinks as the tier rises, down to the deep tier-3 step', () => {
    const steps = [total(0), total(1), total(2), total(3), total(3, true)];
    for (let i = 1; i < steps.length; i++) expect(steps[i]).toBeLessThan(steps[i - 1]);
    expect(total(3, true)).toBeLessThanOrEqual(90_000);
    for (const tier of [1, 2, 3] as NetTier[]) {
      sfuCamLayersForTier(tier).forEach((l, i) => {
        const base = SFU_CAM_LAYERS[i];
        expect(l.maxBitrate).toBeLessThanOrEqual(base.maxBitrate);
        expect(l.maxFramerate).toBeLessThanOrEqual(base.maxFramerate);
        // Resolution never moves: a scale change restarts the encoder (#311).
        expect(l.scaleResolutionDownBy).toBe(base.scaleResolutionDownBy);
      });
    }
  });

  it('ignores `deep` below tier 3', () => {
    expect(sfuCamLayersForTier(2, true)).toEqual(sfuCamLayersForTier(2));
  });
});

describe('sfuScreenCapForTier', () => {
  it('starts at the SFU share ceiling and only tightens', () => {
    expect(sfuScreenCapForTier(0).maxBitrate).toBe(SFU_SCREEN_MAX_BITRATE);
    const rates = ([0, 1, 2, 3] as NetTier[]).map((t) => sfuScreenCapForTier(t).maxBitrate);
    for (let i = 1; i < rates.length; i++) expect(rates[i]).toBeLessThan(rates[i - 1]);
    expect(sfuScreenCapForTier(3).maxFramerate).toBeLessThanOrEqual(
      sfuScreenCapForTier(2).maxFramerate,
    );
  });
});

describe('updateTierState', () => {
  const runSamples = (state: TierState, tiers: NetTier[]): TierState => {
    let s = state;
    for (const t of tiers) s = updateTierState(s, t);
    return s;
  };

  it('downgrades only after consecutive worse samples', () => {
    let s = INITIAL_TIER_STATE;
    s = updateTierState(s, 1);
    expect(s.tier).toBe(0); // one bad sample is noise
    s = updateTierState(s, 1);
    expect(s.tier).toBe(1); // two in a row is a trend
  });

  it('a good sample in between resets the downgrade streak', () => {
    const s = runSamples(INITIAL_TIER_STATE, [2, 0, 2]);
    expect(s.tier).toBe(0);
  });

  it('upgrades one step only after a long streak of better samples', () => {
    let s: TierState = { ...INITIAL_TIER_STATE, tier: 3 };
    s = runSamples(s, Array(TIER_UPGRADE_SAMPLES - 1).fill(0) as NetTier[]);
    expect(s.tier).toBe(3);
    s = updateTierState(s, 0);
    expect(s.tier).toBe(2); // one step, not straight to 0
  });

  it('needs TIER_DOWNGRADE_SAMPLES to move down', () => {
    const s = runSamples(INITIAL_TIER_STATE, Array(TIER_DOWNGRADE_SAMPLES).fill(3) as NetTier[]);
    expect(s.tier).toBe(1);
  });

  it('walks down one tier at a time even when the link collapses (#273)', () => {
    // A link that classifies straight to tier 3 still has to pass through the
    // 600kbps and 120kbps rungs before the smallest ceiling at tier 3.
    const step = Array(TIER_DOWNGRADE_SAMPLES).fill(3) as NetTier[];
    let s = runSamples(INITIAL_TIER_STATE, step);
    expect(s.tier).toBe(1);
    s = runSamples(s, step);
    expect(s.tier).toBe(2);
    s = runSamples(s, step);
    expect(s.tier).toBe(3);
  });

  it('a recovery mid-collapse stops the descent before the smallest ceiling', () => {
    // Two bad samples drop us to tier 1; the lower ceiling lets the link
    // recover, so tier 3 is never reached.
    let s = runSamples(INITIAL_TIER_STATE, [3, 3]);
    expect(s.tier).toBe(1);
    s = runSamples(s, Array(TIER_UPGRADE_SAMPLES).fill(0) as NetTier[]);
    expect(s.tier).toBe(0);
  });
});

describe('updateTierState relapse backoff', () => {
  const run = (state: TierState, tiers: NetTier[]): TierState => {
    let s = state;
    for (const t of tiers) s = updateTierState(s, t);
    return s;
  };
  const fill = (n: number, t: NetTier) => Array(n).fill(t) as NetTier[];
  const down = fill(TIER_DOWNGRADE_SAMPLES, 3);

  it('a first collapse does not lengthen the climb', () => {
    const s = run(INITIAL_TIER_STATE, [...down, ...down, ...down]);
    expect(s.tier).toBe(3);
    expect(s.upHold).toBe(TIER_UPGRADE_SAMPLES);
  });

  it('falling back soon after a climb doubles the next climb', () => {
    let s = run({ ...INITIAL_TIER_STATE, tier: 2 }, fill(TIER_UPGRADE_SAMPLES, 0));
    expect(s.tier).toBe(1);
    s = run(s, down); // relapse right after the climb
    expect(s.tier).toBe(2);
    expect(s.upHold).toBe(TIER_UPGRADE_SAMPLES * 2);
    s = run(s, fill(TIER_UPGRADE_SAMPLES, 0));
    expect(s.tier).toBe(2); // the old 30s is no longer enough
    s = run(s, fill(TIER_UPGRADE_SAMPLES, 0));
    expect(s.tier).toBe(1);
  });

  it('one relapse through several tiers doubles the hold only once', () => {
    let s = run({ ...INITIAL_TIER_STATE, tier: 2 }, fill(TIER_UPGRADE_SAMPLES, 0));
    s = run(s, [...down, ...down]);
    expect(s.tier).toBe(3);
    expect(s.upHold).toBe(TIER_UPGRADE_SAMPLES * 2);
  });

  it('a downgrade long after the climb is not a relapse', () => {
    let s = run({ ...INITIAL_TIER_STATE, tier: 2 }, fill(TIER_UPGRADE_SAMPLES, 0));
    s = run(s, fill(TIER_RELAPSE_WINDOW_SAMPLES, 1));
    s = run(s, down);
    expect(s.upHold).toBe(TIER_UPGRADE_SAMPLES);
  });

  it('the hold is capped', () => {
    let s: TierState = { ...INITIAL_TIER_STATE, tier: 1, upHold: TIER_UPGRADE_MAX_SAMPLES };
    s = run(s, fill(TIER_UPGRADE_MAX_SAMPLES, 0));
    expect(s.tier).toBe(0);
    s = run(s, fill(TIER_DOWNGRADE_SAMPLES, 1));
    expect(s.upHold).toBe(TIER_UPGRADE_MAX_SAMPLES);
  });

  it('a calm stretch at tier 0 resets the hold', () => {
    let s: TierState = { ...INITIAL_TIER_STATE, upHold: 24 };
    s = run(s, fill(TIER_HOLD_RESET_SAMPLES - 1, 0));
    expect(s.upHold).toBe(24);
    s = run(s, [1]); // a lone noisy sample does not break the calm
    s = run(s, [0]);
    expect(s.upHold).toBe(TIER_UPGRADE_SAMPLES);
  });
});

describe('applyNetTierToCam / applyNetTierToScreen', () => {
  const camBase = computeCamEncoding(0, true); // small-group high quality
  const screenBase = computeScreenEncoding(0);

  it('tier 0 leaves the base ceilings untouched', () => {
    expect(applyNetTierToCam(camBase, 0)).toEqual(camBase);
    expect(applyNetTierToScreen(screenBase, 0)).toEqual(screenBase);
  });

  it('each tier only ever tightens the ceilings', () => {
    let prevCam = camBase;
    let prevScreen = screenBase;
    for (const tier of [1, 2, 3] as const) {
      const cam = applyNetTierToCam(camBase, tier);
      expect(cam.maxBitrate).toBeLessThanOrEqual(prevCam.maxBitrate);
      expect(cam.maxFramerate).toBeLessThanOrEqual(prevCam.maxFramerate);
      expect(cam.scaleResolutionDownBy).toBeGreaterThanOrEqual(prevCam.scaleResolutionDownBy);
      prevCam = cam;
      const screen = applyNetTierToScreen(screenBase, tier);
      expect(screen.maxBitrate).toBeLessThanOrEqual(prevScreen.maxBitrate);
      expect(screen.maxFramerate).toBeLessThanOrEqual(prevScreen.maxFramerate);
      expect(screen.maxLongEdge).toBeLessThanOrEqual(prevScreen.maxLongEdge);
      prevScreen = screen;
    }
  });

  it('never raises a ceiling the group policy already lowered', () => {
    const quiet = computeCamEncoding(5, false); // throttled: 150k / 15fps / scale 2
    const tier2 = applyNetTierToCam(quiet, 2);
    expect(tier2.maxBitrate).toBeLessThanOrEqual(quiet.maxBitrate);
    expect(tier2.maxFramerate).toBeLessThanOrEqual(quiet.maxFramerate);
    expect(tier2.scaleResolutionDownBy).toBeGreaterThanOrEqual(quiet.scaleResolutionDownBy);
  });
});

describe('computeJitterTargetMs', () => {
  it('keeps the low-latency floor on a calm link or before stats warm up', () => {
    expect(computeJitterTargetMs(undefined)).toBe(JITTER_BUFFER_TARGET_MS);
    expect(computeJitterTargetMs(10)).toBe(JITTER_BUFFER_TARGET_MS);
    expect(computeJitterTargetMs(39)).toBe(JITTER_BUFFER_TARGET_MS);
  });

  it('widens with measured jitter up to the ceiling', () => {
    expect(computeJitterTargetMs(50)).toBe(150);
    expect(computeJitterTargetMs(100)).toBe(220);
    expect(computeJitterTargetMs(200)).toBe(JITTER_BUFFER_TARGET_MAX_MS);
    expect(computeJitterTargetMs(10_000)).toBe(JITTER_BUFFER_TARGET_MAX_MS);
  });
});
