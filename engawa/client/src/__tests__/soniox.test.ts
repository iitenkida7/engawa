import { afterEach, describe, expect, it } from 'bun:test';
import {
  classifyStreamError,
  finalText,
  retryDelayMs,
  SonioxFatalError,
  SonioxKeySource,
  SonioxRequestError,
  transcribeAudio,
  Utterance,
} from '@/media/soniox';

const realFetch = globalThis.fetch;
const realWarn = console.warn;
let server: ReturnType<typeof Bun.serve> | null = null;

afterEach(async () => {
  globalThis.fetch = realFetch;
  console.warn = realWarn;
  await server?.stop(true);
  server = null;
});

type Received = { protocols: string | null; frames: (string | number)[] };

// A stand-in for Soniox: records what each connection sent and, once the audio
// is declared over, answers with the next scripted list of messages (an empty
// list hangs up without a word).
function fakeSoniox(replies: object[][]) {
  const streams: Received[] = [];
  server = Bun.serve<Received, never>({
    port: 0,
    fetch(req, srv) {
      const data = { protocols: req.headers.get('sec-websocket-protocol'), frames: [] };
      const headers = { 'Sec-WebSocket-Protocol': 'soniox-api-key' };
      return srv.upgrade(req, { data, headers }) ? undefined : new Response('no', { status: 400 });
    },
    websocket: {
      open(ws) {
        streams.push(ws.data);
      },
      message(ws, message) {
        ws.data.frames.push(typeof message === 'string' ? message : message.byteLength);
        if (message !== '') return;
        for (const reply of replies.shift() ?? []) ws.send(JSON.stringify(reply));
        ws.close();
      },
    },
  });
  return { url: `ws://localhost:${server.port}`, streams };
}

function fakeKeys(url: string) {
  let issued = 1;
  return {
    get: async () => ({ apiKey: `key-${issued}`, url }),
    invalidate: () => {
      issued++;
    },
  };
}

// An utterance that is already over, in two chunks.
function spoken() {
  const utterance = new Utterance();
  utterance.append(new ArrayBuffer(3200));
  utterance.append(new ArrayBuffer(1600));
  utterance.end();
  return utterance;
}

describe('finalText', () => {
  it('joins settled tokens, skipping provisional ones and markers', () => {
    const tokens = [
      { text: 'こん', is_final: true },
      { text: 'にちは', is_final: true },
      { text: '<fin>', is_final: true },
      { text: '仮', is_final: false },
    ];
    expect(finalText({ tokens })).toBe('こんにちは');
  });

  it('copes with a message that has no tokens', () => {
    expect(finalText({})).toBe('');
  });
});

describe('classifyStreamError', () => {
  it('stops for what only the operator can fix', () => {
    const quota = classifyStreamError(402, 'organization_balance_exhausted', '');
    expect(quota).toBeInstanceOf(SonioxFatalError);
    expect((quota as SonioxFatalError).reason).toBe('quota');
    const denied = classifyStreamError(403, 'permission_denied', '');
    expect((denied as SonioxFatalError).reason).toBe('auth');
  });

  it('gives up on a malformed request but retries the rest', () => {
    expect(classifyStreamError(400, 'invalid_request', '')).toBeInstanceOf(SonioxRequestError);
    for (const [code, type] of [
      [401, 'unauthenticated'],
      [403, 'temp_api_key_session_expired'],
      [408, 'request_timeout'],
      [429, 'limit_exceeded'],
      [503, 'service_unavailable'],
    ] as const) {
      const err = classifyStreamError(code, type, '');
      expect(err).not.toBeInstanceOf(SonioxFatalError);
      expect(err).not.toBeInstanceOf(SonioxRequestError);
    }
  });
});

describe('retryDelayMs', () => {
  it('backs off exponentially, capped at 30s', () => {
    expect([1, 2, 3, 20].map(retryDelayMs)).toEqual([800, 1_600, 3_200, 30_000]);
  });
});

describe('transcribeAudio', () => {
  it('sends config, audio and the end marker, and returns the settled text', async () => {
    const { url, streams } = fakeSoniox([
      [
        { tokens: [{ text: ' こんに', is_final: true }] },
        { tokens: [{ text: 'ちは', is_final: true }] },
        { tokens: [], finished: true },
      ],
    ]);
    const text = await transcribeAudio(spoken(), {
      keys: fakeKeys(url),
      sampleRate: 16_000,
      language: 'ja',
      context: '前の発言',
    });
    expect(text).toBe('こんにちは');
    expect(streams[0].protocols).toBe('soniox-api-key, key-1');
    const [config, ...rest] = streams[0].frames;
    expect(JSON.parse(config as string)).toEqual({
      model: 'stt-rt-v6',
      audio_format: 'pcm_s16le',
      sample_rate: 16_000,
      num_channels: 1,
      language_hints: ['ja'],
      context: { text: '前の発言' },
    });
    expect(rest).toEqual([3200, 1600, '']);
  });

  it('sends an utterance while it is still being spoken', async () => {
    const { url, streams } = fakeSoniox([
      [{ tokens: [{ text: 'はい', is_final: true }], finished: true }],
    ]);
    const utterance = new Utterance();
    utterance.append(new ArrayBuffer(3200));
    const run = transcribeAudio(utterance, { keys: fakeKeys(url), sampleRate: 16_000 });
    while ((streams[0]?.frames.length ?? 0) < 2) await Bun.sleep(1);
    expect(streams[0].frames.slice(1)).toEqual([3200]);
    utterance.append(new ArrayBuffer(1600));
    utterance.end();
    expect(await run).toBe('はい');
    expect(streams[0].frames.slice(1)).toEqual([3200, 1600, '']);
  });

  it('retries a dropped stream from scratch with a fresh key', async () => {
    console.warn = () => {};
    const { url, streams } = fakeSoniox([
      [{ tokens: [{ text: '途中', is_final: true }] }],
      [{ tokens: [{ text: '全部', is_final: true }], finished: true }],
    ]);
    const text = await transcribeAudio(spoken(), { keys: fakeKeys(url), sampleRate: 16_000 });
    expect(text).toBe('全部');
    expect(streams[1].frames.slice(1)).toEqual([3200, 1600, '']);
    expect(streams.map((s) => s.protocols)).toEqual([
      'soniox-api-key, key-1',
      'soniox-api-key, key-2',
    ]);
  });

  it('reports a rate limit and keeps the key', async () => {
    console.warn = () => {};
    const { url, streams } = fakeSoniox([
      [{ error_code: 429, error_type: 'limit_exceeded', error_message: 'busy' }],
      [{ tokens: [], finished: true }],
    ]);
    const attempts: number[] = [];
    const text = await transcribeAudio(spoken(), {
      keys: fakeKeys(url),
      sampleRate: 16_000,
      onRateLimited: (n) => attempts.push(n),
    });
    expect(text).toBe('');
    expect(attempts).toEqual([1]);
    expect(streams[1].protocols).toBe('soniox-api-key, key-1');
  });

  it('does not retry an exhausted account', async () => {
    const { url, streams } = fakeSoniox([
      [{ error_code: 402, error_type: 'organization_balance_exhausted', error_message: '' }],
    ]);
    const run = transcribeAudio(spoken(), { keys: fakeKeys(url), sampleRate: 16_000 });
    await expect(run).rejects.toBeInstanceOf(SonioxFatalError);
    expect(streams).toHaveLength(1);
  });

  it('stops waiting to retry when aborted', async () => {
    const ctl = new AbortController();
    console.warn = () => ctl.abort();
    const { url, streams } = fakeSoniox([[]]);
    const run = transcribeAudio(spoken(), {
      keys: fakeKeys(url),
      sampleRate: 16_000,
      signal: ctl.signal,
    });
    await expect(run).rejects.toThrow('aborted');
    expect(streams).toHaveLength(1);
  });
});

describe('SonioxKeySource', () => {
  function stubKeys(expiresInSec: number) {
    let n = 0;
    globalThis.fetch = (async () =>
      Response.json({
        apiKey: `k${++n}`,
        url: 'wss://x',
        expiresInSec,
      })) as unknown as typeof fetch;
  }

  it('reuses a key until it is invalidated', async () => {
    stubKeys(300);
    const keys = new SonioxKeySource();
    expect((await keys.get()).apiKey).toBe('k1');
    expect((await keys.get()).apiKey).toBe('k1');
    keys.invalidate();
    expect((await keys.get()).apiKey).toBe('k2');
  });

  it('replaces a key that is about to expire', async () => {
    stubKeys(10);
    const keys = new SonioxKeySource();
    expect((await keys.get()).apiKey).toBe('k1');
    expect((await keys.get()).apiKey).toBe('k2');
  });

  it('is fatal when the server has no usable key, transient otherwise', async () => {
    const reply = (status: number, errorCode: string) => {
      globalThis.fetch = (async () =>
        Response.json({ errorCode }, { status })) as unknown as typeof fetch;
      return new SonioxKeySource().get();
    };
    await expect(reply(503, 'transcription_disabled')).rejects.toBeInstanceOf(SonioxFatalError);
    await expect(reply(502, 'transcription_auth')).rejects.toBeInstanceOf(SonioxFatalError);
    await expect(reply(502, 'transcription_upstream')).rejects.not.toBeInstanceOf(SonioxFatalError);
    await expect(reply(401, 'unauthorized')).rejects.not.toBeInstanceOf(SonioxFatalError);
  });
});
