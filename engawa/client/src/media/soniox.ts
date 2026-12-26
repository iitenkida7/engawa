// Speech-to-text through Soniox's real-time websocket.
//
// The audio goes from the browser straight to Soniox — it never passes through
// our own server (invariant #1). The server holds the API key and hands out
// temporary ones (/api/transcribe-key, invariant #3).
//
// Soniox bills for as long as a stream is open, silence included, so instead of
// one long stream per person each utterance (media/segmenter.ts) gets a short
// stream of its own, opened once someone is talking and fed as they speak. That
// way most of the recognition is done by the time they stop.

import { mediaAuthHeaders } from '@/core/media-auth';

const SONIOX_MODEL = 'stt-rt-v6';

// One stream, connect to last token. Utterances are capped at 25s, and one sent
// late in one go takes Soniox about that long again.
const STREAM_TIMEOUT_MS = 60_000;
const KEY_TIMEOUT_MS = 10_000;
// Replace a key this long before it expires, so it can't lapse mid-connect.
const KEY_MARGIN_MS = 30_000;

// Transient failures are retried until they succeed or the user stops: dropping
// an utterance loses words from the meeting record, while waiting only delays
// them (the queued audio is small, see media/transcriber.ts).
const RETRY_BASE_MS = 800;
const RETRY_MAX_MS = 30_000;

// Pure: how long to wait before retry number `attempt` (1-based).
export function retryDelayMs(attempt: number): number {
  return Math.min(RETRY_BASE_MS * 2 ** (attempt - 1), RETRY_MAX_MS);
}

// Why transcription can't go on until someone fixes the server's setup:
// no key, a key Soniox refuses, or an account out of credit.
export type FatalReason = 'disabled' | 'auth' | 'quota';

export class SonioxFatalError extends Error {
  constructor(
    readonly reason: FatalReason,
    message: string,
  ) {
    super(message);
  }
}

// This one utterance was refused; sending it again would fail the same way.
export class SonioxRequestError extends Error {}

class RateLimitError extends Error {}

// Pure: turn an error message from the stream into the right kind of error.
// Anything returned as a plain Error is worth retrying.
export function classifyStreamError(code: number, type: string, message: string): Error {
  const text = `Soniox error ${code} ${type}: ${message}`;
  if (code === 402) return new SonioxFatalError('quota', text);
  if (code === 403 && type === 'permission_denied') return new SonioxFatalError('auth', text);
  if (code === 429) return new RateLimitError(text);
  if (code === 400) return new SonioxRequestError(text);
  // 401 included: a temporary key that lapsed is replaced on the retry, and a
  // bad long-lived key is reported by our server when it asks for that one.
  return new Error(text);
}

type StreamMessage = {
  tokens?: { text?: unknown; is_final?: unknown }[];
  finished?: unknown;
  error_code?: unknown;
  error_type?: unknown;
  error_message?: unknown;
};

// Control markers Soniox puts in the token stream (<fin>, <end>).
const MARKER = /^<\w+>$/;

// Pure: the settled text in one message. Provisional tokens are skipped — each
// is sent again as final before the stream finishes.
export function finalText(msg: StreamMessage): string {
  if (!Array.isArray(msg.tokens)) return '';
  let out = '';
  for (const token of msg.tokens) {
    if (token.is_final !== true || typeof token.text !== 'string') continue;
    if (!MARKER.test(token.text)) out += token.text;
  }
  return out;
}

// A temporary key and the endpoint it works on, which depends on the region the
// server's Soniox project is in.
export type SonioxCredential = { apiKey: string; url: string };

// The temporary key, reused across utterances until it is about to expire.
export class SonioxKeySource {
  private key: SonioxCredential | null = null;
  private expiresAt = 0;

  async get(signal?: AbortSignal): Promise<SonioxCredential> {
    if (this.key && Date.now() < this.expiresAt - KEY_MARGIN_MS) return this.key;
    const timeout = AbortSignal.timeout(KEY_TIMEOUT_MS);
    const res = await fetch('/api/transcribe-key', {
      method: 'POST',
      headers: mediaAuthHeaders(),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    const data = (await res.json().catch(() => ({}))) as {
      apiKey?: unknown;
      url?: unknown;
      expiresInSec?: unknown;
      errorCode?: unknown;
    };
    if (data.errorCode === 'transcription_disabled') {
      throw new SonioxFatalError('disabled', 'transcription is not configured on the server');
    }
    if (data.errorCode === 'transcription_auth') {
      throw new SonioxFatalError('auth', 'Soniox rejected the server API key');
    }
    const { apiKey, url, expiresInSec } = data;
    if (
      !res.ok ||
      typeof apiKey !== 'string' ||
      typeof url !== 'string' ||
      typeof expiresInSec !== 'number'
    ) {
      throw new Error(`temporary key request failed: ${res.status}`);
    }
    this.key = { apiKey, url };
    this.expiresAt = Date.now() + expiresInSec * 1000;
    return this.key;
  }

  invalidate() {
    this.key = null;
  }
}

// One person's utterance as mono 16-bit PCM, possibly still being spoken. All
// of it is kept, so a dropped stream can be replayed from the start.
export class Utterance {
  private chunks: ArrayBuffer[] = [];
  private ended = false;
  private listener: ((chunk: ArrayBuffer | null) => void) | null = null;

  append(chunk: ArrayBuffer) {
    this.chunks.push(chunk);
    this.listener?.(chunk);
  }

  end() {
    this.ended = true;
    this.listener?.(null);
  }

  // Hand over everything so far, then whatever follows; null marks the end.
  // One follower at a time.
  follow(listener: (chunk: ArrayBuffer | null) => void) {
    for (const chunk of this.chunks) listener(chunk);
    if (this.ended) listener(null);
    else this.listener = listener;
  }

  unfollow() {
    this.listener = null;
  }
}

export type TranscribeOptions = {
  keys: Pick<SonioxKeySource, 'get' | 'invalidate'>;
  sampleRate: number;
  // ISO-639-1 ('ja', 'en'). A hint, not a restriction.
  language?: string;
  // The last few lines of the meeting, so names and jargon stay spelled
  // consistently from one utterance to the next.
  context?: string;
  signal?: AbortSignal;
  // Called each time Soniox answers 429, with how many tries have failed so
  // far. The utterance is still retried until it goes through.
  onRateLimited?: (attempt: number) => void;
};

// Transcribe one utterance, sending it as it is spoken, and return its text once
// it is over ('' if there was none). Transient failures are retried until success or abort; throws
// SonioxFatalError when no utterance can succeed, SonioxRequestError when this
// one can't.
export async function transcribeAudio(
  utterance: Utterance,
  opts: TranscribeOptions,
): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    try {
      const credential = await opts.keys.get(opts.signal);
      return (await runStream(utterance, credential, opts)).trim();
    } catch (err) {
      if (err instanceof SonioxFatalError || err instanceof SonioxRequestError) throw err;
      if (opts.signal?.aborted) throw err;
      console.warn('[transcript]', err instanceof Error ? err.message : String(err));
      if (err instanceof RateLimitError) opts.onRateLimited?.(attempt);
      // A refused handshake looks like any dropped connection from here, so
      // never retry on a key that may be what was refused.
      else opts.keys.invalidate();
    }
    await delay(retryDelayMs(attempt), opts.signal);
  }
}

function runStream(
  utterance: Utterance,
  { apiKey, url }: SonioxCredential,
  opts: TranscribeOptions,
): Promise<string> {
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(new Error('aborted'));
      return;
    }
    // Browsers can't set headers on a websocket, so the key travels in the
    // protocols list — the form Soniox documents for temporary keys.
    const ws = new WebSocket(url, ['soniox-api-key', apiKey]);
    let text = '';

    const settle = (done: () => void) => {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      utterance.unfollow();
      ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
      ws.close();
      done();
    };
    const fail = (err: Error) => settle(() => reject(err));
    const onAbort = () => fail(new Error('aborted'));
    const timer = setTimeout(() => fail(new Error('Soniox stream timed out')), STREAM_TIMEOUT_MS);
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    ws.onopen = () => {
      ws.send(
        JSON.stringify({
          model: SONIOX_MODEL,
          audio_format: 'pcm_s16le',
          sample_rate: opts.sampleRate,
          num_channels: 1,
          ...(opts.language ? { language_hints: [opts.language] } : {}),
          ...(opts.context ? { context: { text: opts.context } } : {}),
        }),
      );
      // An empty text frame ends the audio; the rest of the tokens follow.
      utterance.follow((chunk) => ws.send(chunk ?? ''));
    };
    ws.onmessage = (e: MessageEvent) => {
      let msg: StreamMessage;
      try {
        msg = JSON.parse(String(e.data)) as StreamMessage;
      } catch {
        return;
      }
      if (typeof msg.error_code === 'number') {
        const { error_code: code, error_type: type, error_message: message } = msg;
        fail(classifyStreamError(code, String(type ?? ''), String(message ?? '')));
        return;
      }
      text += finalText(msg);
      if (msg.finished === true) settle(() => resolve(text));
    };
    // onerror carries no detail and is always followed by onclose.
    ws.onclose = (e) => fail(new Error(`Soniox connection closed (${e.code})`));
  });
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('aborted'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
