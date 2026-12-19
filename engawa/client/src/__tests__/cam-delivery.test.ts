import { describe, expect, it } from 'bun:test';
import type { CamReceipt } from '@/core/types';
import {
  CamDelivery,
  NOT_ARRIVING_AFTER_MS,
  RECEIPT_RESEND_MS,
  ReceiptSender,
} from '@/rtc/cam-delivery';

const seen = (o: Record<string, CamReceipt>) => new Map(Object.entries(o));

describe('ReceiptSender', () => {
  it('sends on change only, and repeats slowly', () => {
    const r = new ReceiptSender();
    expect(r.due(seen({ a: 'missing' }), 0)).toEqual([['a', 'missing']]);
    expect(r.due(seen({ a: 'missing' }), 500)).toEqual([]);
    expect(r.due(seen({ a: 'seen' }), 1000)).toEqual([['a', 'seen']]);
    expect(r.due(seen({ a: 'seen' }), 1000 + RECEIPT_RESEND_MS - 1)).toEqual([]);
    expect(r.due(seen({ a: 'seen' }), 1000 + RECEIPT_RESEND_MS)).toEqual([['a', 'seen']]);
  });

  it('starts over when a camera goes off and on', () => {
    const r = new ReceiptSender();
    r.due(seen({ a: 'seen' }), 0);
    expect(r.due(seen({}), 500)).toEqual([]);
    expect(r.due(seen({ a: 'seen' }), 1000)).toEqual([['a', 'seen']]);
  });
});

describe('CamDelivery', () => {
  it('sorts the members by what they reported', () => {
    const d = new CamDelivery();
    d.receive('a', 'seen', 0);
    d.receive('b', 'missing', 0);
    d.receive('c', 'unknown', 0);
    const s = d.summarize(['a', 'b', 'c', 'silent'], 0, NOT_ARRIVING_AFTER_MS);
    expect(s).toEqual({ seeing: ['a'], waiting: [], notArriving: ['b'], unknown: ['c', 'silent'] });
  });

  it('calls it a problem only once it has lasted, repeats included', () => {
    const d = new CamDelivery();
    expect(d.receive('a', 'missing', 0)).toBe(true);
    expect(d.summarize(['a'], 0, NOT_ARRIVING_AFTER_MS - 1).waiting).toEqual(['a']);
    expect(d.receive('a', 'missing', NOT_ARRIVING_AFTER_MS - 1)).toBe(false);
    expect(d.summarize(['a'], 0, NOT_ARRIVING_AFTER_MS).notArriving).toEqual(['a']);
  });

  it('counts the wait from when the camera was turned on', () => {
    const d = new CamDelivery();
    d.receive('a', 'missing', 0);
    expect(d.summarize(['a'], 60_000, 60_500).waiting).toEqual(['a']);
  });

  it('forgets people who left the call', () => {
    const d = new CamDelivery();
    d.receive('a', 'seen', 0);
    d.summarize([], 0, 1);
    expect(d.summarize(['a'], 0, 2).unknown).toEqual(['a']);
  });
});
