import { describe, expect, it } from 'bun:test';
import {
  hasTurnServer,
  RELAY_FAILURE_MIN_AGE_MS,
  RELAY_FALLBACK_TTL_MS,
  RelayFallback,
} from '@/rtc/relay-fallback';

describe('hasTurnServer', () => {
  it('needs a turn:/turns: url', () => {
    expect(hasTurnServer([{ urls: 'stun:a' }])).toBe(false);
    expect(hasTurnServer([{ urls: ['stun:a', 'turns:b:443?transport=tcp'] }])).toBe(true);
    expect(hasTurnServer([{ urls: 'turn:b:3478' }])).toBe(true);
  });
});

describe('RelayFallback', () => {
  it('starts direct', () => {
    expect(new RelayFallback().shouldRelay('p', 0)).toBe(false);
  });

  it('switches to relay after a stuck, never-connected attempt', () => {
    const r = new RelayFallback();
    r.noteClosed('p', false, RELAY_FAILURE_MIN_AGE_MS, 1000);
    expect(r.shouldRelay('p', 1001)).toBe(true);
    expect(r.shouldRelay('q', 1001)).toBe(false);
  });

  it('ignores quick teardowns and connected pairs', () => {
    const r = new RelayFallback();
    r.noteClosed('a', false, RELAY_FAILURE_MIN_AGE_MS - 1, 0);
    r.noteClosed('b', true, 60_000, 0);
    expect(r.shouldRelay('a', 1)).toBe(false);
    expect(r.shouldRelay('b', 1)).toBe(false);
  });

  it('expires so the pair can go direct again', () => {
    const r = new RelayFallback();
    r.noteClosed('p', false, 20_000, 0);
    expect(r.shouldRelay('p', RELAY_FALLBACK_TTL_MS - 1)).toBe(true);
    expect(r.shouldRelay('p', RELAY_FALLBACK_TTL_MS)).toBe(false);
  });
});
