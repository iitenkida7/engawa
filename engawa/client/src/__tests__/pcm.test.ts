import { describe, expect, it } from 'bun:test';
import { downsample, encodePcm16 } from '@/media/pcm';

// Audio encoding for speech-to-text: 16kHz mono 16-bit PCM.

describe('downsample', () => {
  it('reduces 48kHz to 16kHz by averaging every three samples', () => {
    const input = new Float32Array([0, 0.3, 0.6, 1, 1, 1]);
    const out = downsample(input, 48_000, 16_000);
    expect(out.length).toBe(2);
    expect(out[0]).toBeCloseTo(0.3, 5);
    expect(out[1]).toBeCloseTo(1, 5);
  });

  it('handles the non-integer ratio of a 44.1kHz device', () => {
    const input = new Float32Array(441).fill(0.5);
    const out = downsample(input, 44_100, 16_000);
    expect(out.length).toBe(160);
    for (const v of out) expect(v).toBeCloseTo(0.5, 5);
  });

  it('leaves audio alone when it is already at or below the target rate', () => {
    const input = new Float32Array([0.1, 0.2]);
    expect(downsample(input, 16_000, 16_000)).toBe(input);
    expect(downsample(input, 8_000, 16_000)).toBe(input);
  });

  it('never reads past the end of the input', () => {
    // 10 samples at a ratio of 3 leaves a partial final window.
    const out = downsample(new Float32Array(10).fill(1), 48_000, 16_000);
    for (const v of out) expect(Number.isFinite(v)).toBe(true);
  });
});

describe('encodePcm16', () => {
  const encode = (samples: number[]) => {
    const view = new DataView(encodePcm16(new Float32Array(samples)));
    return samples.map((_, i) => view.getInt16(i * 2, true));
  };

  it('scales samples to the full int16 range, little-endian', () => {
    expect(encode([0, 1, -1])).toEqual([0, 32_767, -32_768]);
  });

  it('clamps out-of-range samples instead of letting them wrap', () => {
    expect(encode([2.5, -2.5])).toEqual([32_767, -32_768]);
  });

  it('is nothing but samples', () => {
    expect(encodePcm16(new Float32Array(100)).byteLength).toBe(200);
    expect(encodePcm16(new Float32Array(0)).byteLength).toBe(0);
  });
});
