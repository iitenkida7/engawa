import { describe, expect, it } from 'bun:test';
import { summarizeSignal } from '@/rtc/signal-log';

const cand = (line: string) => ({ candidate: { candidate: line, sdpMid: '0', sdpMLineIndex: 0 } });

describe('summarizeSignal', () => {
  it('recognises offers and answers', () => {
    expect(summarizeSignal({ type: 'offer', sdp: 'x' })).toEqual({ kind: 'offer' });
    expect(summarizeSignal({ type: 'answer', sdp: 'x' })).toEqual({ kind: 'answer' });
  });

  it('summarises a host candidate without the address', () => {
    const s = summarizeSignal(cand('candidate:1 1 udp 2113937151 192.168.0.5 56432 typ host'));
    expect(s).toEqual({ kind: 'candidate', type: 'host', proto: 'udp', addr: 'ipv4' });
    expect(JSON.stringify(s)).not.toContain('192.168');
  });

  it('flags an mDNS-obfuscated host candidate', () => {
    const s = summarizeSignal(cand('candidate:1 1 udp 2113937151 a1b2c3.local 56432 typ host'));
    expect(s.addr).toBe('mdns');
  });

  it('reads srflx / relay types and IPv6', () => {
    const srflx = cand('candidate:2 1 udp 1677729535 1.2.3.4 5 typ srflx raddr 0.0.0.0 rport 0');
    expect(summarizeSignal(srflx).type).toBe('srflx');
    expect(summarizeSignal(cand('candidate:3 1 udp 41885439 fe80::1 5 typ relay')).addr).toBe(
      'ipv6',
    );
  });

  it('accepts a bare candidate string and ignores junk', () => {
    expect(summarizeSignal({ candidate: 'candidate:1 1 tcp 1 10.0.0.1 9 typ host' }).proto).toBe(
      'tcp',
    );
    expect(summarizeSignal(null)).toEqual({ kind: 'other' });
    expect(summarizeSignal({ foo: 1 })).toEqual({ kind: 'other' });
  });
});

describe('summarizeCandidatePairs', () => {
  it('labels pairs by candidate type without addresses', async () => {
    const { summarizeCandidatePairs } = await import('@/rtc/signal-log');
    const out = summarizeCandidatePairs([
      {
        id: 'L1',
        type: 'local-candidate',
        protocol: 'udp',
        candidateType: 'host',
        address: '192.168.0.1',
      },
      { id: 'R1', type: 'remote-candidate', protocol: 'udp', candidateType: 'srflx' },
      {
        id: 'P',
        type: 'candidate-pair',
        localCandidateId: 'L1',
        remoteCandidateId: 'R1',
        state: 'in-progress',
        requestsSent: 9,
      },
    ]);
    expect(out).toEqual(['udp/host→udp/srflx in-progress req=9 resp=0']);
  });
});
