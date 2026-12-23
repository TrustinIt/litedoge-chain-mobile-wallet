import { isValidAddress } from './litedoge';

/**
 * Public address list kept on the device so the wallet can keep watching for payments while it is
 * locked. It holds only addresses (no keys, no seed, no password). It is removed when the wallet
 * is deleted.
 */

const WATCH_PREFIX = 'litedoge.watch.v1:';
const MAX_WATCH_ADDRESSES = 4000;

function storageKey(addressHint: string): string {
  return WATCH_PREFIX + addressHint;
}

export function saveWatchAddresses(addressHint: string, addresses: string[]): void {
  if (!addressHint) return;
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const address of addresses) {
    if (typeof address !== 'string' || !isValidAddress(address) || seen.has(address)) continue;
    seen.add(address);
    unique.push(address);
    if (unique.length >= MAX_WATCH_ADDRESSES) break;
  }
  if (!unique.length) return;
  try {
    localStorage.setItem(storageKey(addressHint), JSON.stringify(unique));
  } catch {
    // The address cache is optional. Without it, background sync waits for the next unlock.
  }
}

export function loadWatchAddresses(addressHint: string): string[] {
  if (!addressHint) return [];
  try {
    const raw = localStorage.getItem(storageKey(addressHint));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const unique: string[] = [];
    const seen = new Set<string>();
    for (const item of parsed) {
      if (typeof item !== 'string' || !isValidAddress(item) || seen.has(item)) continue;
      seen.add(item);
      unique.push(item);
      if (unique.length >= MAX_WATCH_ADDRESSES) break;
    }
    return unique;
  } catch {
    return [];
  }
}

export function clearWatchAddresses(addressHint: string): void {
  if (!addressHint) return;
  try {
    localStorage.removeItem(storageKey(addressHint));
  } catch {
    // Best effort.
  }
}
