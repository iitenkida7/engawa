import type { CamReceipt } from '@/core/types';

// "Is my camera actually reaching people?" The sender cannot tell: a camera can
// be on, its connection healthy and its packets leaving, while somebody sees a
// black tile. Only the viewers know, so each tells the sender what it sees (a
// cam-receipt, relayed 1:1) and the sender sums the answers up on its own
// preview. Both halves are here, pure and clock-injected.

// A receipt is sent when it changes, and repeated this often in case the sender
// was briefly disconnected when it went out.
export const RECEIPT_RESEND_MS = 30_000;
// A picture missing for less than this is still "on its way": connecting takes a
// moment, and a brief hiccup must not read as a broken call.
export const NOT_ARRIVING_AFTER_MS = 5_000;

// Viewer half: which receipts are due, given what we see of every call member
// whose camera is on.
export class ReceiptSender {
  private sent = new Map<string, { receipt: CamReceipt; at: number }>();

  due(seen: ReadonlyMap<string, CamReceipt>, now: number): [string, CamReceipt][] {
    for (const id of [...this.sent.keys()]) if (!seen.has(id)) this.sent.delete(id);
    const out: [string, CamReceipt][] = [];
    for (const [id, receipt] of seen) {
      const last = this.sent.get(id);
      if (last && last.receipt === receipt && now - last.at < RECEIPT_RESEND_MS) continue;
      this.sent.set(id, { receipt, at: now });
      out.push([id, receipt]);
    }
    return out;
  }
}

export type CamDeliverySummary = {
  seeing: string[];
  // Not there yet, but not for long enough to call it a problem.
  waiting: string[];
  notArriving: string[];
  // No answer, or the viewer cannot tell (their tab or our tile is out of view).
  unknown: string[];
};

// Sender half: the latest receipt per viewer.
export class CamDelivery {
  private receipts = new Map<string, { receipt: CamReceipt; since: number }>();

  // Returns whether this viewer's answer changed (a repeat keeps its start time).
  receive(from: string, receipt: CamReceipt, now: number): boolean {
    if (this.receipts.get(from)?.receipt === receipt) return false;
    this.receipts.set(from, { receipt, since: now });
    return true;
  }

  // `camOnAt`: when our camera (re)started; a receipt older than that is about
  // the previous picture, so the waiting time counts from here at the earliest.
  summarize(members: Iterable<string>, camOnAt: number, now: number): CamDeliverySummary {
    const s: CamDeliverySummary = { seeing: [], waiting: [], notArriving: [], unknown: [] };
    const present = new Set(members);
    for (const id of [...this.receipts.keys()]) if (!present.has(id)) this.receipts.delete(id);
    for (const id of present) {
      const r = this.receipts.get(id);
      if (!r || r.receipt === 'unknown') s.unknown.push(id);
      else if (r.receipt === 'seen') s.seeing.push(id);
      else if (now - Math.max(r.since, camOnAt) < NOT_ARRIVING_AFTER_MS) s.waiting.push(id);
      else s.notArriving.push(id);
    }
    return s;
  }
}
