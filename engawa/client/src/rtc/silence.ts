// A silent audio track that keeps the reserved SFU mic slot alive.
//
// Cloudflare garbage-collects a pushed track that receives no media packets for
// 30 seconds. Measured against the real SFU: a track that has carried media
// once survives a pause of 10 minutes and resumes for old and new subscribers
// alike, but a track whose FIRST packet arrives later than that is gone for
// good — every pull answers not_found_track_error however long it then sends.
// The mic slot reserved with the first video push (see rtc/sfu.ts) is exactly
// that: with the camera on and the mic turned on a minute later, the speaker
// saw a live mic that nobody could hear. So the slot is fed this track from the
// start. We disable Opus DTX (rtc/sdp.ts), so silence still goes out as a
// steady trickle of small packets; nobody pulls the slot until the mic is
// really published, so it costs uplink only.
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
