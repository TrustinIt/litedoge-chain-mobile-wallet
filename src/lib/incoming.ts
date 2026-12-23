import type { ChainHistoryTx } from './chain';
import { diagLog } from './diagnostics';
import { formatLdoge } from './litedoge';
import { notifyPayment } from './native';

/**
 * Payment alert memory. It is shared by the unlocked wallet and the watch-only sync that runs
 * while the wallet is locked, so one payment never alerts twice and old history never alerts.
 */

const SEEN_PREFIX = 'litedoge.seen.v1:';
const MAX_SEEN = 500;
const memorySeen = new Map<string, Set<string>>();

function storageKey(addressHint: string): string {
  return SEEN_PREFIX + addressHint;
}

function readSeen(addressHint: string): Set<string> | null {
  try {
    const raw = localStorage.getItem(storageKey(addressHint));
    if (raw !== null) {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        return new Set(parsed.filter((item): item is string => typeof item === 'string'));
      }
    }
  } catch {
    // Fall back to the in-memory list.
  }
  const cached = memorySeen.get(addressHint);
  return cached ? new Set(cached) : null;
}

function writeSeen(addressHint: string, seen: Set<string>): void {
  const list = Array.from(seen).slice(-MAX_SEEN);
  memorySeen.set(addressHint, new Set(list));
  try {
    localStorage.setItem(storageKey(addressHint), JSON.stringify(list));
  } catch {
    // Seen-payment memory is optional; the in-memory copy still works while the app runs.
  }
}

function incomingOnly(txs: ChainHistoryTx[]): ChainHistoryTx[] {
  return txs.filter((tx) => tx.deltaSat > 0n && !tx.pending && !tx.failed && tx.confirmations > 0);
}

/**
 * Compare a complete wallet snapshot with the payments already seen on this device.
 * The first complete snapshot only records the current payments, so old history does not alert.
 * Returns the confirmed incoming payments that are new since the last snapshot.
 */
export function detectFreshIncoming(addressHint: string, txs: ChainHistoryTx[]): ChainHistoryTx[] {
  if (!addressHint) return [];
  const incoming = incomingOnly(txs);
  const known = readSeen(addressHint);
  if (known === null) {
    writeSeen(addressHint, new Set(incoming.map((tx) => tx.txid)));
    return [];
  }
  const fresh = incoming.filter((tx) => !known.has(tx.txid));
  if (!fresh.length) return [];
  for (const tx of fresh) known.add(tx.txid);
  writeSeen(addressHint, known);
  return fresh;
}

/** Show one phone notification for a group of fresh incoming payments. Does nothing on the web. */
export function announceIncoming(fresh: ChainHistoryTx[]): void {
  if (!fresh.length) return;
  const total = fresh.reduce((sum, tx) => sum + tx.deltaSat, 0n);
  notifyPayment('LDOGE received', `+${formatLdoge(total, { minDecimals: 2, maxDecimals: 8 })} LDOGE arrived in your wallet.`);
  diagLog('notify', `Incoming payment alert for ${fresh.map((tx) => tx.txid.slice(0, 12)).join(', ')}.`);
}

export function clearIncomingSeen(addressHint: string): void {
  if (!addressHint) return;
  memorySeen.delete(addressHint);
  try {
    localStorage.removeItem(storageKey(addressHint));
  } catch {
    // Best effort.
  }
}
