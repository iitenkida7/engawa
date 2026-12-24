import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createTranscribeKey, isTranscriptionEnabled } from '../soniox';

const realFetch = globalThis.fetch;
const realError = console.error;
const realKey = process.env.SONIOX_API_KEY;

const calls: [string, RequestInit][] = [];

function stubFetch(reply: () => Response | Promise<Response>) {
  globalThis.fetch = (async (input: string, init: RequestInit) => {
    calls.push([String(input), init]);
    return reply();
  }) as unknown as typeof fetch;
}

beforeEach(() => {
  process.env.SONIOX_API_KEY = 'long-lived-key';
  console.error = () => {};
});

afterEach(() => {
  globalThis.fetch = realFetch;
  console.error = realError;
  calls.length = 0;
  if (realKey === undefined) delete process.env.SONIOX_API_KEY;
  else process.env.SONIOX_API_KEY = realKey;
});

describe('createTranscribeKey', () => {
  test('is off, and never calls out, without an API key', async () => {
    process.env.SONIOX_API_KEY = ' ';
    stubFetch(() => Response.json({}));
    expect(isTranscriptionEnabled()).toBe(false);
    expect((await createTranscribeKey()).status).toBe(503);
    expect(calls).toHaveLength(0);
  });

  test('hands out the temporary key and never the real one', async () => {
    stubFetch(() => Response.json({ api_key: 'snx_temp_x', expires_at: 'z' }, { status: 201 }));
    const result = await createTranscribeKey();
    expect(result).toEqual({ status: 200, body: { apiKey: 'snx_temp_x', expiresInSec: 300 } });
    expect(JSON.stringify(result)).not.toContain('long-lived-key');

    const [url, init] = calls[0];
    expect(url).toBe('https://api.soniox.com/v1/auth/temporary-api-key');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer long-lived-key');
    expect(JSON.parse(init.body as string)).toEqual({
      usage_type: 'transcribe_websocket',
      expires_in_seconds: 300,
      max_session_duration_seconds: 120,
    });
  });

  test('tells a rejected key apart from an outage', async () => {
    stubFetch(() => new Response('no', { status: 401 }));
    expect(await createTranscribeKey()).toMatchObject({
      status: 502,
      body: { errorCode: 'transcription_auth' },
    });
    stubFetch(() => new Response('busy', { status: 429 }));
    expect(await createTranscribeKey()).toMatchObject({
      status: 502,
      body: { errorCode: 'transcription_upstream' },
    });
    stubFetch(() => Promise.reject(new Error('down')));
    expect(await createTranscribeKey()).toMatchObject({
      status: 502,
      body: { errorCode: 'transcription_upstream' },
    });
  });
});
