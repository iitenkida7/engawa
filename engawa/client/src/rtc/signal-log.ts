// A compact, privacy-safe summary of one WebRTC signaling message for the
// connection log (see core/netlog.ts). Used to tell WHY a pair stays in ICE
// 'checking': which candidate types each side offered (host / srflx / relay),
// whether the host address was hidden behind an mDNS name, and whether a
// candidate arrived for a peer we no longer (or do not yet) have. Candidate
// addresses are never logged — the log is meant to be pasted into bug reports.

export type SignalSummary = {
  kind: 'offer' | 'answer' | 'candidate' | 'renegotiate' | 'other';
  // Candidates only: host | srflx | prflx | relay.
  type?: string;
  proto?: string;
  // Candidates only: how the address was written, without the address itself.
  addr?: 'mdns' | 'ipv4' | 'ipv6';
};

// "candidate:842163049 1 udp 1677729535 192.168.0.5 56432 typ srflx raddr ..."
// → fields: [foundation, component, proto, priority, address, port, 'typ', type].
export function summarizeSignal(data: unknown): SignalSummary {
  if (!data || typeof data !== 'object') return { kind: 'other' };
  const d = data as { type?: unknown; candidate?: unknown; renegotiate?: unknown };
  if (d.type === 'offer' || d.type === 'answer') return { kind: d.type };
  if (d.renegotiate) return { kind: 'renegotiate' };
  const cand = d.candidate;
  const line =
    typeof cand === 'string'
      ? cand
      : cand &&
          typeof cand === 'object' &&
          typeof (cand as { candidate?: unknown }).candidate === 'string'
        ? (cand as { candidate: string }).candidate
        : null;
  if (line === null) return { kind: 'other' };
  const f = line
    .replace(/^a=/, '')
    .replace(/^candidate:/, '')
    .trim()
    .split(/\s+/);
  const address = f[4] ?? '';
  const addr = address.endsWith('.local') ? 'mdns' : address.includes(':') ? 'ipv6' : 'ipv4';
  return { kind: 'candidate', type: f[7], proto: f[2]?.toLowerCase(), addr };
}

type StatEntry = Record<string, unknown> & { id?: string; type?: string };

// Collapse a getStats report into one line per ICE candidate pair (types and
// counters only, never addresses). Shows whether connectivity checks were sent
// and whether any answer ever came back, e.g. "udp host→host waiting req=12 resp=0".
export function summarizeCandidatePairs(stats: Iterable<StatEntry>): string[] {
  const all = [...stats];
  const byId = new Map<string, StatEntry>();
  for (const s of all) if (s.id) byId.set(s.id, s);
  const label = (id: unknown) => {
    const c = typeof id === 'string' ? byId.get(id) : undefined;
    return c ? `${String(c.protocol ?? '?')}/${String(c.candidateType ?? '?')}` : '?';
  };
  return all
    .filter((s) => s.type === 'candidate-pair')
    .map(
      (p) =>
        `${label(p.localCandidateId)}→${label(p.remoteCandidateId)} ${String(p.state)}${p.nominated ? ' nominated' : ''} req=${Number(p.requestsSent ?? 0)} resp=${Number(p.responsesReceived ?? 0)}`,
    );
}
