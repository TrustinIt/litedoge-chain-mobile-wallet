/** Frozen coin outpoints per wallet. Frozen coins are not spent by Send or Merge. */

const KEY_PREFIX = 'litedoge.frozen.v1:';

export function freezeKey(txid: string, vout: number): string {
  return `${txid}:${vout}`;
}

function storageKey(walletHint: string): string {
  return `${KEY_PREFIX}${walletHint || 'wallet'}`;
}

export function loadFrozen(walletHint: string): string[] {
  try {
    if (typeof localStorage === 'undefined') return [];
    const raw = localStorage.getItem(storageKey(walletHint));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

export function saveFrozen(walletHint: string, keys: string[]): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(storageKey(walletHint), JSON.stringify(Array.from(new Set(keys))));
  } catch {
    // Freezing is optional.
  }
}

export function toggleFrozen(walletHint: string, key: string): string[] {
  const current = loadFrozen(walletHint);
  const next = current.includes(key) ? current.filter((item) => item !== key) : [...current, key];
  saveFrozen(walletHint, next);
  return next;
}
