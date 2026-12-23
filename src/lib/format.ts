import { formatLdoge } from './litedoge';
import type { ChainHistoryTx } from './chain';

export function formatDateTime(seconds: number): string {
  if (!seconds) return 'Unknown time';
  const date = new Date(seconds * 1000);
  const now = new Date();
  const sameYear = date.getFullYear() === now.getFullYear();
  return date.toLocaleString(undefined, {
    ...(sameYear ? {} : { year: 'numeric' }),
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

export function formatSignedLdoge(deltaSat: bigint, hidden = false): string {
  if (hidden) return '••••';
  const sign = deltaSat > 0n ? '+' : deltaSat < 0n ? '−' : '';
  const abs = deltaSat < 0n ? -deltaSat : deltaSat;
  return `${sign}${formatLdoge(abs, { minDecimals: 2, maxDecimals: 8 })}`;
}

export function confirmationsText(tx: Pick<ChainHistoryTx, 'pending' | 'confirmations'>): string {
  if (tx.pending) return 'Pending · waiting for a block';
  const n = tx.confirmations;
  if (n <= 0) return 'Not confirmed';
  return `${n} ${n === 1 ? 'confirmation' : 'confirmations'}`;
}

export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall back to the selection method below.
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.left = '-9999px';
    document.body.appendChild(area);
    area.select();
    area.setSelectionRange(0, text.length);
    const ok = document.execCommand('copy');
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}

export function percent(value: number): string {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0));
  return `${Math.floor(clamped * 100)}%`;
}

export function compactNumber(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—';
  return Math.max(0, Math.floor(n)).toLocaleString('en-US');
}

/** Short text for a large number kept as text by the explorer (for example money supply or hashrate). */
export function compactDecimal(value: number | string | null | undefined): string {
  if (value === null || value === undefined) return '—';
  const n = typeof value === 'string' ? Number(value.replace(/,/g, '').trim()) : value;
  if (!Number.isFinite(n)) return typeof value === 'string' && value.trim() ? value : '—';
  const abs = Math.abs(n);
  if (abs >= 1e15) return `${(n / 1e15).toFixed(2)}Q`;
  if (abs >= 1e12) return `${(n / 1e12).toFixed(2)}T`;
  if (abs >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (abs >= 1e4) return `${(n / 1e3).toFixed(2)}K`;
  return n.toLocaleString('en-US', { maximumFractionDigits: 2 });
}
