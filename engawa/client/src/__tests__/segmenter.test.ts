import { describe, expect, it } from 'bun:test';
import {
  BLOCK_MS,
  flushSegment,
  MAX_SEGMENT_MS,
  MIN_SEGMENT_MS,
  newSegmentState,
  PREROLL_BLOCKS,
  pushBlock,
  rms,
  SILENCE_MS,
  SPEECH_RMS,
} from '@/media/segmenter';

// Utterance segmentation: where one chunk of speech ends and the next begins.

const LOUD = SPEECH_RMS * 2;
const QUIET = SPEECH_RMS / 2;
const block = () => new Float32Array(16);

// Feed n blocks at one loudness and return the last action.
function feed(state: ReturnType<typeof newSegmentState>, n: number, level: number) {
  let action = pushBlock(state, block(), level);
  for (let i = 1; i < n; i++) action = pushBlock(state, block(), level);
  return action;
}

const SPEECH_BLOCKS = MIN_SEGMENT_MS / BLOCK_MS;
const SILENCE_BLOCKS = SILENCE_MS / BLOCK_MS;

describe('pushBlock', () => {
  it('holds while nobody is talking, keeping only a short preroll', () => {
    const state = newSegmentState();
    expect(feed(state, 50, QUIET).type).toBe('hold');
    // Silence must not accumulate without bound — only the preroll is kept.
    expect(state.held.length).toBe(PREROLL_BLOCKS);
  });

  it('starts as soon as there is enough speech, preroll included', () => {
    const state = newSegmentState();
    feed(state, 50, QUIET);
    expect(feed(state, SPEECH_BLOCKS - 1, LOUD).type).toBe('hold');
    const action = pushBlock(state, block(), LOUD);
    expect(action.type).toBe('start');
    // The preroll keeps the start of the first word from being clipped.
    if (action.type === 'start') {
      expect(action.blocks.length).toBe(PREROLL_BLOCKS + SPEECH_BLOCKS);
    }
  });

  it('hands over every block after that, without keeping any', () => {
    const state = newSegmentState();
    feed(state, SPEECH_BLOCKS, LOUD);
    expect(pushBlock(state, block(), LOUD).type).toBe('append');
    expect(pushBlock(state, block(), QUIET).type).toBe('append');
    expect(state.held.length).toBe(0);
  });

  it('rides over short pauses and ends on a long enough one', () => {
    const state = newSegmentState();
    feed(state, 10, LOUD);
    expect(feed(state, SILENCE_BLOCKS - 1, QUIET).type).toBe('append');
    pushBlock(state, block(), LOUD);
    expect(feed(state, SILENCE_BLOCKS - 1, QUIET).type).toBe('append');
    expect(pushBlock(state, block(), QUIET).type).toBe('end');
    // State resets so the next utterance starts clean.
    expect(state).toEqual(newSegmentState());
  });

  it('discards a blip too short to be worth a request', () => {
    const state = newSegmentState();
    pushBlock(state, block(), LOUD); // one 100ms block, under MIN_SEGMENT_MS
    expect(feed(state, SILENCE_BLOCKS, QUIET).type).toBe('discard');
  });

  it('discards blips with near silence between them', () => {
    // Two short sounds, each pause just under SILENCE_MS: the span from first
    // to last is long, but almost none of it is speech.
    const state = newSegmentState();
    pushBlock(state, block(), LOUD);
    feed(state, SILENCE_BLOCKS - 1, QUIET);
    pushBlock(state, block(), LOUD);
    expect(feed(state, SILENCE_BLOCKS, QUIET).type).toBe('discard');
  });

  it('cuts a monologue at the maximum segment length', () => {
    const state = newSegmentState();
    expect(feed(state, MAX_SEGMENT_MS / BLOCK_MS - 1, LOUD).type).toBe('append');
    expect(pushBlock(state, block(), LOUD).type).toBe('end');
  });
});

describe('flushSegment', () => {
  it('reports a segment that was being sent, and resets', () => {
    const state = newSegmentState();
    feed(state, SPEECH_BLOCKS, LOUD);
    expect(flushSegment(state)).toBe(true);
    expect(state).toEqual(newSegmentState());
  });

  it('has nothing to close for silence or a too-short sound', () => {
    const state = newSegmentState();
    feed(state, 3, QUIET);
    pushBlock(state, block(), LOUD);
    expect(flushSegment(state)).toBe(false);
  });
});

describe('rms', () => {
  it('is zero for silence and one for full scale', () => {
    expect(rms(new Float32Array(8))).toBe(0);
    expect(rms(new Float32Array([1, -1, 1, -1]))).toBeCloseTo(1, 5);
  });

  it('is zero for an empty buffer', () => {
    expect(rms(new Float32Array(0))).toBe(0);
  });
});
