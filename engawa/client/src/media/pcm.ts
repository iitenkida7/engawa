// Audio encoding for speech-to-text: turn raw Web Audio samples into 16kHz mono
// 16-bit PCM, which Soniox takes as is.
//
// Encoding PCM ourselves rather than using MediaRecorder (media/recorder.ts)
// lets us cut the audio wherever an utterance ends, and downsampling 48kHz →
// 16kHz cuts the upload to a third with no loss that matters to speech
// recognition.
//
// Both functions are pure so they can be unit-tested without an AudioContext.

export const TRANSCRIBE_SAMPLE_RATE = 16_000;

// Int16 range: negative values reach one step further than positive ones.
const INT16_MIN = -32_768;
const INT16_MAX = 32_767;

// Resample to 16kHz by averaging each source window into one output sample.
// A box filter is crude as filters go, but it doubles as the anti-alias
// low-pass the decimation needs, and speech lives well below the 8kHz Nyquist
// limit that survives. Handles non-integer ratios (44.1kHz devices) too.
export function downsample(
  input: Float32Array,
  inputRate: number,
  outputRate = TRANSCRIBE_SAMPLE_RATE,
): Float32Array {
  if (inputRate <= outputRate) return input;
  const ratio = inputRate / outputRate;
  const outLength = Math.floor(input.length / ratio);
  const out = new Float32Array(outLength);
  for (let i = 0; i < outLength; i++) {
    const start = Math.floor(i * ratio);
    // Guard the tail: the last window can run past the input on fractional ratios.
    const end = Math.min(Math.floor((i + 1) * ratio), input.length);
    let sum = 0;
    for (let j = start; j < end; j++) sum += input[j];
    out[i] = end > start ? sum / (end - start) : 0;
  }
  return out;
}

// Convert mono float samples (-1..1) to little-endian 16-bit PCM.
export function encodePcm16(samples: Float32Array): ArrayBuffer {
  const buffer = new ArrayBuffer(samples.length * 2);
  const view = new DataView(buffer);
  for (let i = 0; i < samples.length; i++) {
    // Clamp before scaling: a sample over 1.0 (gain stacking) would otherwise
    // wrap around to full-scale noise of the opposite sign.
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(i * 2, Math.round(clamped * (clamped < 0 ? -INT16_MIN : INT16_MAX)), true);
  }
  return buffer;
}
