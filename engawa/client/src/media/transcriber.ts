// Live meeting transcription.
//
// One tap per person — the local mic and every remote mic arrive as separate
// streams, so who said what falls out of the plumbing instead of needing
// speaker diarisation. Each tap feeds media/segmenter.ts, which cuts the audio
// at natural pauses; each utterance is encoded as 16kHz PCM (media/pcm.ts) and
// sent to Soniox (media/soniox.ts) as it is spoken, straight from the browser, so
// audio still never touches our server (invariant #1).
//
// The AudioContext is the shared one (media/speaking.ts): a per-person context
// here would stack on top of the detectors and volume routes already tapping
// the same streams, and a 5-person call would hit the browser's context cap.

import { downsample, encodePcm16, TRANSCRIBE_SAMPLE_RATE } from '@/media/pcm';
import type { PcmBlockMessage } from '@/media/pcm-tap-worklet';
import pcmTapWorkletUrl from '@/media/pcm-tap-worklet?worker&url';
import {
  BLOCK_MS,
  flushSegment,
  newSegmentState,
  PCM_TAP_WORKLET_NAME,
  pushBlock,
  type SegmentState,
} from '@/media/segmenter';
import {
  type FatalReason,
  SonioxFatalError,
  SonioxKeySource,
  transcribeAudio,
  Utterance,
} from '@/media/soniox';
import { getSharedAudioContext } from '@/media/speaking';

// Lines of previous transcript fed back as context, so repeated names and
// jargon keep one spelling across segments.
const CONTEXT_SEGMENTS = 3;
const CONTEXT_MAX_CHARS = 300;

type Tap = {
  source: MediaStreamAudioSourceNode;
  node: AudioWorkletNode;
  // Muted sink: a worklet whose output reaches nothing is not reliably pulled,
  // so the tap is connected onward at zero gain rather than left dangling.
  sink: GainNode;
  state: SegmentState;
  // The utterance being spoken right now, if any.
  utterance: Utterance | null;
  streamId: string;
};

export type TranscriberOptions = {
  // Called for each recognised utterance. `at` is when the utterance started.
  onTranscript: (speakerId: string, text: string, at: number) => void;
  // Called on an error. With a `reason`, transcription had to stop.
  onError: (message: string, reason: FatalReason | null) => void;
  // Called when Soniox answers 429; the utterance keeps retrying.
  onRateLimited: (attempt: number) => void;
  getLanguage: () => string;
  // Whether this person's tile is lit green right now (media/speaking.ts).
  // Audio only counts as speech while it is, so transcription hears exactly
  // what the call UI calls talking — near-silence that slips past the RMS
  // threshold is never uploaded.
  isSpeaking: (userId: string) => boolean;
};

export class TranscriberManager {
  private opts: TranscriberOptions;
  private taps = new Map<string, Tap>();
  private workletLoaded = false;
  private running = false;
  private keys = new SonioxKeySource();
  // One queue per speaker. A stream lasts as long as the utterance is spoken, so
  // a single queue would fall further and further behind whenever people talk
  // over each other. Only people talking at once open streams at once (an
  // account may have 10 open by default).
  private queues = new Map<string, Promise<void>>();
  private recent: string[] = [];
  private abort: AbortController | null = null;

  constructor(opts: TranscriberOptions) {
    this.opts = opts;
  }

  get active(): boolean {
    return this.running;
  }

  // Begin transcribing. Returns false when the browser can't run the tap at all
  // (no AudioWorklet), so the caller can report it instead of showing an
  // enabled-but-dead button.
  async start(streams: { userId: string; stream: MediaStream }[]): Promise<boolean> {
    if (this.running) return true;
    try {
      await this.ensureWorklet();
    } catch (err) {
      this.opts.onError(String(err), null);
      return false;
    }
    this.running = true;
    this.abort = new AbortController();
    for (const { userId, stream } of streams) this.addStream(userId, stream);
    return true;
  }

  stop() {
    if (!this.running) return;
    this.running = false;
    // Drop anything still queued or in flight: results arriving after the user
    // switched it off would be a surprise, and we no longer have consent.
    this.abort?.abort();
    this.abort = null;
    for (const userId of [...this.taps.keys()]) this.removeStream(userId);
    this.queues.clear();
    this.recent = [];
  }

  // Attach (or re-attach) one person's audio. Safe to call for a stream that is
  // already tapped — a stream swap (SFU↔mesh, device change) replaces it.
  addStream(userId: string, stream: MediaStream) {
    if (!this.running) return;
    if (!stream.getAudioTracks().length) return;
    const existing = this.taps.get(userId);
    if (existing) {
      if (existing.streamId === stream.id) return;
      this.removeStream(userId);
    }
    const ctx = getSharedAudioContext();
    try {
      const source = ctx.createMediaStreamSource(stream);
      const node = new AudioWorkletNode(ctx, PCM_TAP_WORKLET_NAME, {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
        channelCount: 1,
        channelCountMode: 'explicit',
      });
      const sink = ctx.createGain();
      sink.gain.value = 0;
      source.connect(node).connect(sink).connect(ctx.destination);
      const tap: Tap = {
        source,
        node,
        sink,
        state: newSegmentState(),
        utterance: null,
        streamId: stream.id,
      };
      node.port.onmessage = (e: MessageEvent<PcmBlockMessage>) => {
        this.onBlock(userId, tap, e.data);
      };
      this.taps.set(userId, tap);
    } catch (err) {
      this.opts.onError(String(err), null);
    }
  }

  removeStream(userId: string) {
    const tap = this.taps.get(userId);
    if (!tap) return;
    this.taps.delete(userId);
    // Close whatever was mid-sentence before tearing down, so a thought isn't
    // lost because someone walked out of range as they finished it.
    if (flushSegment(tap.state)) tap.utterance?.end();
    tap.utterance = null;
    tap.node.port.onmessage = null;
    tap.node.port.postMessage('destroy');
    tap.source.disconnect();
    tap.node.disconnect();
    tap.sink.disconnect();
  }

  private onBlock(userId: string, tap: Tap, block: PcmBlockMessage) {
    if (!this.running) return;
    const level = this.opts.isSpeaking(userId) ? block.rms : 0;
    const action = pushBlock(tap.state, block.samples, level);
    switch (action.type) {
      case 'start': {
        tap.utterance = new Utterance();
        for (const held of action.blocks) tap.utterance.append(this.encode(held));
        // Timestamp when they began speaking, not when it was recognised.
        this.enqueue(userId, tap.utterance, Date.now() - action.blocks.length * BLOCK_MS);
        break;
      }
      case 'append':
        tap.utterance?.append(this.encode(block.samples));
        break;
      case 'end':
        tap.utterance?.append(this.encode(block.samples));
        tap.utterance?.end();
        tap.utterance = null;
        break;
    }
  }

  // Encode block by block: a waiting utterance is then held as the 16kHz 16-bit
  // PCM it will be sent as, about 1/6 of the 48kHz float samples, so a backlog
  // while Soniox is rate-limiting or the network is down stays small.
  private encode(samples: Float32Array): ArrayBuffer {
    return encodePcm16(downsample(samples, getSharedAudioContext().sampleRate));
  }

  private enqueue(userId: string, utterance: Utterance, startedAt: number) {
    const signal = this.abort?.signal;
    const previous = this.queues.get(userId) ?? Promise.resolve();
    const next = previous.then(async () => {
      if (!this.running || signal?.aborted) return;
      try {
        const text = await transcribeAudio(utterance, {
          keys: this.keys,
          sampleRate: TRANSCRIBE_SAMPLE_RATE,
          language: this.opts.getLanguage(),
          context: this.recent.join(' ').slice(-CONTEXT_MAX_CHARS) || undefined,
          signal,
          onRateLimited: (attempt) => this.opts.onRateLimited(attempt),
        });
        if (!text || !this.running) return;
        this.recent.push(text);
        if (this.recent.length > CONTEXT_SEGMENTS) this.recent.shift();
        this.opts.onTranscript(userId, text, startedAt);
      } catch (err) {
        if (signal?.aborted) return;
        const reason = err instanceof SonioxFatalError ? err.reason : null;
        this.opts.onError(err instanceof Error ? err.message : String(err), reason);
        if (reason) this.stop();
      }
    });
    this.queues.set(userId, next);
  }

  private async ensureWorklet() {
    if (this.workletLoaded) return;
    const ctx = getSharedAudioContext();
    if (!ctx.audioWorklet) throw new Error('AudioWorklet unsupported');
    await ctx.audioWorklet.addModule(pcmTapWorkletUrl);
    this.workletLoaded = true;
  }
}
