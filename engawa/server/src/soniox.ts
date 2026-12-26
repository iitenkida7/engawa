// Speech-to-text credentials (Soniox).
//
// The API key stays on this server (invariant #3). A browser that transcribes
// is handed a temporary key and opens its own websocket to Soniox with it, so
// the audio never passes through here (invariant #1).

// A key belongs to the region its Soniox project was created in, and every other
// region's endpoints reject it. Audio is processed and stored in that region.
const REGION_DOMAINS: Record<string, string> = {
  us: 'soniox.com',
  eu: 'eu.soniox.com',
  jp: 'jp.soniox.com',
  in: 'in.soniox.com',
};
const FETCH_TIMEOUT_MS = 8000;

// How long a key can open new streams. Clients reuse one across utterances and
// come back for another, so short is cheap — and it is how long a key keeps
// working after its holder has left the office.
export const TEMPORARY_KEY_TTL_S = 300;

// Cap on one stream. The client opens a stream per utterance (25s at most, see
// client media/segmenter.ts), so this only bites on a key used for anything else.
const MAX_STREAM_S = 120;

export type TranscribeKeyResult = { status: number; body: unknown };

// Environment only: not a setting a control plane can supply (docs/control-plane.md).
function apiKey(): string {
  return process.env.SONIOX_API_KEY?.trim() ?? '';
}

// null when SONIOX_REGION names no region we know.
function regionDomain(): string | null {
  const region = process.env.SONIOX_REGION?.trim().toLowerCase() || 'us';
  return REGION_DOMAINS[region] ?? null;
}

export function isTranscriptionEnabled(): boolean {
  return apiKey() !== '';
}

function failure(status: number, errorCode: string, errorDescription: string): TranscribeKeyResult {
  return { status, body: { errorCode, errorDescription } };
}

/**
 * Mint a temporary key for one browser. A rejected API key is reported apart
 * from an outage: the client retries the second, but the first won't clear by
 * itself.
 */
export async function createTranscribeKey(): Promise<TranscribeKeyResult> {
  const key = apiKey();
  if (!key) return failure(503, 'transcription_disabled', 'SONIOX_API_KEY is not set');
  const domain = regionDomain();
  if (!domain) {
    const known = Object.keys(REGION_DOMAINS).join(', ');
    console.error(`SONIOX_REGION must be one of ${known}`);
    return failure(503, 'transcription_disabled', 'SONIOX_REGION is not a known region');
  }

  try {
    const res = await fetch(`https://api.${domain}/v1/auth/temporary-api-key`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        usage_type: 'transcribe_websocket',
        expires_in_seconds: TEMPORARY_KEY_TTL_S,
        max_session_duration_seconds: MAX_STREAM_S,
      }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) {
      console.error('Soniox temporary key request failed:', res.status, await res.text());
      return res.status === 401 || res.status === 403
        ? failure(502, 'transcription_auth', 'Soniox rejected the API key')
        : failure(502, 'transcription_upstream', 'Soniox is unavailable');
    }
    const data = (await res.json()) as { api_key?: unknown };
    if (typeof data.api_key !== 'string') {
      console.error('Soniox temporary key response had no api_key');
      return failure(502, 'transcription_upstream', 'Soniox is unavailable');
    }
    // A duration rather than Soniox's expires_at, so a wrong client clock
    // doesn't matter.
    return {
      status: 200,
      body: {
        apiKey: data.api_key,
        expiresInSec: TEMPORARY_KEY_TTL_S,
        url: `wss://stt-rt.${domain}/transcribe-websocket`,
      },
    };
  } catch (err) {
    console.error('Soniox temporary key fetch error:', err);
    return failure(502, 'transcription_upstream', 'Soniox is unavailable');
  }
}
