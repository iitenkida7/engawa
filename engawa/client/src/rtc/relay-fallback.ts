// Per-peer "go through TURN" fallback for mesh pairs.
//
// When a pair never connects directly (UDP silently dropped by a firewall /
// endpoint-security agent: connectivity checks go out, nothing comes back), a
// retry with the same settings just fails the same way for another ~15s. After
// such a failure the next attempt is built with iceTransportPolicy 'relay', so
// it only uses TURN (which also reaches us over TCP/443). The mark expires, so
// a pair that later gets a clean network goes back to the lower-latency direct
// path. Pure and clock-injected so it is unit-testable.

// A pair that closes before connecting after at least this long was genuinely
// stuck; a pair torn down within moments (group dissolved) says nothing.
export const RELAY_FAILURE_MIN_AGE_MS = 8_000;
// How long a failed pair keeps using relay before trying direct again.
export const RELAY_FALLBACK_TTL_MS = 10 * 60 * 1000;

export function hasTurnServer(servers: readonly RTCIceServer[]): boolean {
  return servers.some((s) => {
    const urls = Array.isArray(s.urls) ? s.urls : [s.urls];
    return urls.some((u) => /^turns?:/i.test(u));
  });
}

export class RelayFallback {
  private until = new Map<string, number>();

  // Record the end of an attempt. `connected` pairs clear nothing (a working
  // relay mark should keep applying); only a stuck, never-connected attempt sets it.
  noteClosed(id: string, connected: boolean, ageMs: number, now: number) {
    if (connected || ageMs < RELAY_FAILURE_MIN_AGE_MS) return;
    this.until.set(id, now + RELAY_FALLBACK_TTL_MS);
  }

  shouldRelay(id: string, now: number): boolean {
    const t = this.until.get(id);
    if (t === undefined) return false;
    if (now >= t) {
      this.until.delete(id);
      return false;
    }
    return true;
  }
}
