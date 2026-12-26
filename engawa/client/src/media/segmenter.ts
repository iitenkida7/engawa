// Utterance segmentation for speech-to-text: decide where one chunk of speech
// ends and the next begins, so each stream to the API is a whole thought rather
// than an arbitrary slice of the clock.
//
// The tap worklet (media/pcm-tap-worklet.ts) hands us fixed 100ms blocks with
// their loudness already measured; everything here is pure state-machine work
// on that sequence, so it unit-tests without Web Audio. Mirrors how
// media/voice-gate.ts splits its logic from the worklet that drives it.

// Registered name of the tap AudioWorkletProcessor. Lives here rather than in
// the worklet module because importing that on the main thread would run its
// registerProcessor() call (same reason as NOISE_WORKLET_NAME).
export const PCM_TAP_WORKLET_NAME = 'engawa-pcm-tap';

// Block size the worklet accumulates before posting, in milliseconds. Also the
// resolution of every threshold below.
export const BLOCK_MS = 100;

// Loudness (RMS, 0..1) above which a block counts as speech. Deliberately low:
// this only has to beat a quiet room, because the mic we tap has already been
// through RNNoise and the voice gate, which mute non-speech outright.
// The transcriber also zeroes a block's level while the speaker's tile isn't lit
// green (media/speaking.ts), so this is a floor, not the main speech test.
export const SPEECH_RMS = 0.01;

// Silence this long ends an utterance. Long enough to ride over the pauses
// inside a sentence, short enough that a reply lands in its own segment.
export const SILENCE_MS = 900;

// Hard cap on one segment, so someone who talks without pausing still sees their
// words appear, and a stream stays well inside the server's per-stream cap
// (server soniox.ts).
export const MAX_SEGMENT_MS = 25_000;

// A segment is sent from the moment it holds this much actual speech; one that
// ends with less is dropped unsent: a cough or a
// chair creak that cleared the RMS threshold for a moment costs a request and
// returns noise (or a hallucinated line). Counted over the blocks that crossed
// the threshold, not the span from first to last, so two creaks with near
// silence between them don't add up to an "utterance".
export const MIN_SEGMENT_MS = 400;

// Blocks of room tone kept ahead of the first speech block. The RMS threshold
// trips a little after a word actually starts, so without this the leading
// consonant is clipped and "そうですね" arrives as "うですね".
export const PREROLL_BLOCKS = 3;

export type SegmentState = {
  // Blocks held back until the segment has proved to be speech, oldest first.
  // Empty once it has started: from then on every block is handed over at once.
  held: Float32Array[];
  // Whether the segment has started, i.e. is being sent.
  started: boolean;
  // Blocks in this segment, held or sent.
  totalBlocks: number;
  // Consecutive trailing blocks below the speech threshold.
  silentBlocks: number;
  // How many blocks in this segment crossed the speech threshold.
  voicedBlocks: number;
};

export function newSegmentState(): SegmentState {
  return { held: [], started: false, totalBlocks: 0, silentBlocks: 0, voicedBlocks: 0 };
}

export type SegmentAction =
  // Nothing to send (yet).
  | { type: 'hold' }
  // Someone is talking: open a segment with everything held so far.
  | { type: 'start'; blocks: Float32Array[] }
  // Add this block to the open segment.
  | { type: 'append' }
  // Add this block to the open segment, which is now complete.
  | { type: 'end' }
  // The segment ended but was too short to be worth sending.
  | { type: 'discard' };

// Pure: fold one block into the segment and say what to do with it. The state
// is mutated in place (like GatedDenoiser's buffers, to avoid churning arrays
// 10× a second).
export function pushBlock(state: SegmentState, block: Float32Array, rms: number): SegmentAction {
  const isSpeech = rms >= SPEECH_RMS;

  if (state.voicedBlocks === 0 && !isSpeech) {
    // Still waiting for someone to talk: keep just enough room tone to protect
    // the start of the first word.
    state.held.push(block);
    if (state.held.length > PREROLL_BLOCKS) state.held.shift();
    state.totalBlocks = state.held.length;
    return { type: 'hold' };
  }

  state.totalBlocks++;
  if (isSpeech) {
    state.voicedBlocks++;
    state.silentBlocks = 0;
  } else {
    state.silentBlocks++;
  }

  if (!state.started) {
    state.held.push(block);
    if (state.voicedBlocks * BLOCK_MS >= MIN_SEGMENT_MS) {
      const blocks = state.held;
      state.held = [];
      state.started = true;
      return { type: 'start', blocks };
    }
  }

  const over =
    state.silentBlocks * BLOCK_MS >= SILENCE_MS || state.totalBlocks * BLOCK_MS >= MAX_SEGMENT_MS;
  if (!over) return { type: state.started ? 'append' : 'hold' };

  const type = state.started ? 'end' : 'discard';
  reset(state);
  return { type };
}

// Pure: end the current segment early (mic switched off, call ended). True when
// one was being sent and so has to be closed.
export function flushSegment(state: SegmentState): boolean {
  const { started } = state;
  reset(state);
  return started;
}

function reset(state: SegmentState) {
  Object.assign(state, newSegmentState());
}

// Pure: root-mean-square loudness of a block, 0..1.
export function rms(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
  return Math.sqrt(sum / samples.length);
}
