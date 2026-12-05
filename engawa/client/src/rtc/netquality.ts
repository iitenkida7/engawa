// Network-tier classification and the audio-first degradation ladder (issue
// #185). Pure: the App samples QualitySample every 5s (netlog cadence), folds
// it through updateTierState (hysteresis so one bad sample doesn't flap the
// picture), and applies the tier to the existing cam/screen send ceilings.
//
// Policy: voice is the last thing to give. Under pressure the ladder sheds, in
// order, video bitrate → resolution/framerate → the camera itself (the App
// auto-pauses it at tier 3 and auto-resumes on recovery). The mic ceiling is
// never touched here — mesh senders already carry priority 'high' so the
// browser starves video first within each connection; this ladder is what
// protects audio ACROSS connections, which no per-PC priority can do (each
// mesh peer is its own PeerConnection with its own congestion controller).

import type { CamEncoding, ScreenEncoding } from '@/rtc/cam-bitrate';
import type { QualitySample } from '@/rtc/rtcstats';

// 0 = good, 1 = fair (mild pressure), 2 = poor (real congestion), 3 = bad
// (voice at risk — video must go).
export type NetTier = 0 | 1 | 2 | 3;

// Loss / RTT thresholds per tier. Loss is the primary signal (it is what makes
// audio break up); RTT catches bufferbloat before loss shows. Values are the
// worst across connections (one bad link is what the user hears).
const LOSS_TIER_PCT = [2, 5, 10] as const; // ≥ → tier 1 / 2 / 3
const RTT_TIER_MS = [250, 500, 800] as const;

// Uplink-estimate thresholds (kbps, min across connections). Below ~250kbps
// even audio + a floor-quality video don't fit; GCC's estimate reacts faster
// than loss reaches the remote-inbound reports.
const AVAIL_TIER_KBPS = [900, 500, 250] as const; // < → tier 1 / 2 / 3

// The uplink estimate is only meaningful while we actually push enough traffic
// for the bandwidth estimator to probe. In an audio-only call (~40kbps) Chrome's
// BWE idles near its ~300kbps start estimate on ANY link, which would misread a
// gigabit connection as tier 1-2 — so below this send rate the estimate is
// ignored and loss/RTT carry the classification alone.
export const AVAIL_SIGNAL_MIN_SEND_KBPS = 200;

// Pure: the tier one sample classifies to, taking the worst of the signals.
export function classifySample(s: QualitySample): NetTier {
  const loss = Math.max(s.sendLossPct ?? 0, s.recvLossPct ?? 0);
  const rtt = s.rttMs ?? 0;
  let tier = 0;
  for (let i = 0; i < 3; i++) {
    if (loss >= LOSS_TIER_PCT[i] || rtt >= RTT_TIER_MS[i]) tier = i + 1;
  }
  if (s.availableOutgoingKbps !== undefined && s.sendKbps >= AVAIL_SIGNAL_MIN_SEND_KBPS) {
    for (let i = 0; i < 3; i++) {
      if (s.availableOutgoingKbps < AVAIL_TIER_KBPS[i]) tier = Math.max(tier, i + 1);
    }
  }
  // CPU-bound encoder (#261): the machine is overloaded (e.g. decoding many camera
  // tiles in a big call), so shed load — floor at tier 2, which forces the low
  // receive layer (lighter decode) and throttles our own send. Everyone stays
  // visible; a device that's *also* network-starved (loss/RTT) still escalates to
  // tier 3 (auto camera-off + audio-only receive) through the signals above.
  if (s.cpuLimited) tier = Math.max(tier, 2);
  return tier as NetTier;
}

// Hysteresis: downgrade after 2 consecutive worse samples (~10s — fast, the
// user is already suffering), upgrade only after 6 consecutive better samples
// (~30s — climbing back too eagerly re-congests the link and pulses the
// picture). Both directions move ONE step at a time: a collapsing link must
// actually try the intermediate rungs (600kbps, then 120kbps/15fps/half-res)
// before tier 3 pulls the camera ~30s in, so a link that recovers on a lower
// ceiling keeps its video instead of jumping straight to a black tile (issue
// #273). It matters most in a 2-person call, where no peer-count throttle
// applies and the camera sends at its full ceiling until this ladder lowers it.
export const TIER_DOWNGRADE_SAMPLES = 2;
export const TIER_UPGRADE_SAMPLES = 6;

// Relapse backoff. A flaky Wi-Fi link recovers for half a minute, the ladder
// climbs (restoring the camera), the extra traffic or the next dip knocks it
// back down — and the tier flaps every minute or so, blinking the camera on
// and off. So a downgrade soon after an upgrade doubles how long the next
// climb must stay good (6 → 12 → 24 → 48 samples, ≤4 min). Only the climb is
// slowed: reacting to a worsening link stays as fast as before, since that is
// what protects the voice. Five calm minutes back at tier 0 reset the hold.
export const TIER_RELAPSE_WINDOW_SAMPLES = 24; // downgrade ≤2 min after an upgrade
export const TIER_UPGRADE_MAX_SAMPLES = 48;
export const TIER_HOLD_RESET_SAMPLES = 60;

export type TierState = {
  tier: NetTier;
  // Consecutive samples classifying worse / better than the current tier.
  worse: number;
  better: number;
  // Better samples the next upgrade needs (grows on relapse).
  upHold: number;
  // Samples since the last upgrade that hasn't yet been judged a relapse
  // (Infinity once judged, or before any upgrade).
  sinceUp: number;
  // Consecutive samples spent at tier 0 (for resetting upHold).
  calm: number;
};

export const INITIAL_TIER_STATE: TierState = {
  tier: 0,
  worse: 0,
  better: 0,
  upHold: TIER_UPGRADE_SAMPLES,
  sinceUp: Number.POSITIVE_INFINITY,
  calm: 0,
};

// Pure: advance the hysteresis state machine by one classified sample.
export function updateTierState(state: TierState, sample: NetTier): TierState {
  const sinceUp = state.sinceUp + 1;
  if (sample > state.tier) {
    const worse = state.worse + 1;
    if (worse >= TIER_DOWNGRADE_SAMPLES) {
      // Count one relapse per upgrade: a single fall through several tiers
      // doubles the hold once, not once per step.
      const relapse = sinceUp <= TIER_RELAPSE_WINDOW_SAMPLES;
      return {
        tier: (state.tier + 1) as NetTier,
        worse: 0,
        better: 0,
        upHold: relapse ? Math.min(state.upHold * 2, TIER_UPGRADE_MAX_SAMPLES) : state.upHold,
        sinceUp: Number.POSITIVE_INFINITY,
        calm: 0,
      };
    }
    // A lone bad sample is noise: it neither downgrades nor breaks the calm.
    return { ...state, worse, better: 0, sinceUp };
  }
  if (sample < state.tier) {
    const better = state.better + 1;
    if (better >= state.upHold) {
      return { ...state, tier: (state.tier - 1) as NetTier, worse: 0, better: 0, sinceUp: 0 };
    }
    return { ...state, worse: 0, better, sinceUp };
  }
  // Steady. Long enough at tier 0 and the relapse history is forgotten.
  const calm = state.tier === 0 ? state.calm + 1 : 0;
  const upHold = calm >= TIER_HOLD_RESET_SAMPLES ? TIER_UPGRADE_SAMPLES : state.upHold;
  return { ...state, worse: 0, better: 0, sinceUp, calm, upHold };
}

// ─── Applying the tier to the send ceilings ────────────────────────────────
// These wrap the existing peer-count/speaker policies (cam-bitrate.ts): the
// base ceiling is computed as before, then shrunk by the network tier. Only
// ever tightens — a bad network must never raise a ceiling the group policy
// lowered.

// Camera floor while tier 3 is (briefly) still sending, before the App's
// auto-pause lands: barely-moving thumbnail, but voice keeps its headroom.
const CAM_TIER3: CamEncoding = { maxBitrate: 80_000, maxFramerate: 8, scaleResolutionDownBy: 2 };

export function applyNetTierToCam(base: CamEncoding, tier: NetTier): CamEncoding {
  switch (tier) {
    case 0:
      return base;
    case 1:
      return { ...base, maxBitrate: Math.round(base.maxBitrate * 0.6) };
    case 2:
      return {
        maxBitrate: Math.min(base.maxBitrate, 120_000),
        maxFramerate: Math.min(base.maxFramerate, 15),
        scaleResolutionDownBy: Math.max(base.scaleResolutionDownBy, 2),
      };
    case 3:
      return {
        maxBitrate: Math.min(base.maxBitrate, CAM_TIER3.maxBitrate),
        maxFramerate: Math.min(base.maxFramerate, CAM_TIER3.maxFramerate),
        scaleResolutionDownBy: Math.max(
          base.scaleResolutionDownBy,
          CAM_TIER3.scaleResolutionDownBy,
        ),
      };
  }
}

export function applyNetTierToScreen(base: ScreenEncoding, tier: NetTier): ScreenEncoding {
  switch (tier) {
    case 0:
      return base;
    case 1:
      return { ...base, maxBitrate: Math.round(base.maxBitrate * 0.7) };
    case 2:
      return {
        maxBitrate: Math.min(base.maxBitrate, 800_000),
        maxFramerate: Math.min(base.maxFramerate, 8),
        maxLongEdge: Math.min(base.maxLongEdge, 1280),
      };
    case 3:
      return {
        maxBitrate: Math.min(base.maxBitrate, 500_000),
        maxFramerate: Math.min(base.maxFramerate, 5),
        maxLongEdge: Math.min(base.maxLongEdge, 1280),
      };
  }
}
