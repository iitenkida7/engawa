// A silent audio track that keeps an idle SFU mic slot alive.
//
// Cloudflare garbage-collects a pushed track that receives no media packets for
// 30 seconds, and a collected track does not come back when packets resume: the
// mic then "turns on" for the speaker while nobody hears it. Two of our paths
// park a mic slot without sending — the slot reserved with the first video push
// and a muted mic that stays in the directory (see rtc/sfu.ts) — so both feed
// this track instead of nothing. We disable Opus DTX (rtc/sdp.ts), so silence
// still goes out as a steady trickle of small packets.
//
// One shared track for the app's lifetime: it is only ever attached to senders,
// never played or recorded.

let ctx: AudioContext | null = null;
let track: MediaStreamTrack | null = null;

// The shared silent track, or null where Web Audio is unavailable (tests, very
// old browsers) — callers then park the slot empty, as before.
export function silentAudioTrack(): MediaStreamTrack | null {
  if (typeof AudioContext === 'undefined') return null;
  try {
    if (!ctx || !track || track.readyState !== 'live') {
      ctx = new AudioContext();
      const dest = ctx.createMediaStreamDestination();
      // A running source with zero gain: a destination with nothing connected
      // is not guaranteed to render frames at all.
      const source = ctx.createConstantSource();
      const gain = ctx.createGain();
      gain.gain.value = 0;
      source.connect(gain).connect(dest);
      source.start();
      track = dest.stream.getAudioTracks()[0] ?? null;
    }
    // Callers run from a mic/camera click, so a context the autoplay policy
    // left suspended can resume here.
    if (ctx.state === 'suspended') void ctx.resume().catch(() => {});
    return track;
  } catch (err) {
    console.warn('[sfu] silent track unavailable', err);
    return null;
  }
}
