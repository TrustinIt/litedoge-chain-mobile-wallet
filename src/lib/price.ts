/**
 * Read-only LDOGE price in USD from the public CoinPaprika API.
 * The app calls this only when the user turns on "Show balance value in USD" in Settings.
 */

export const COINPAPRIKA_TICKER_URL = 'https://api.coinpaprika.com/v1/tickers/ldoge-litedoge?quotes=USD';
const PRICE_TIMEOUT_MS = 8_000;

function readUsdPrice(json: unknown): number | null {
  if (!json || typeof json !== 'object') return null;
  const usd = (json as { quotes?: { USD?: { price?: unknown } } }).quotes?.USD?.price;
  return typeof usd === 'number' && Number.isFinite(usd) && usd >= 0 ? usd : null;
}

/** Read the LDOGE price in USD from CoinPaprika. Sends one GET request. */
export async function fetchLdogePrice(timeoutMs = PRICE_TIMEOUT_MS): Promise<number> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response: Response;
  try {
    response = await fetch(COINPAPRIKA_TICKER_URL, {
      signal: controller.signal,
      cache: 'no-store',
      headers: { accept: 'application/json' },
    });
  } catch (error) {
    if ((error as Error)?.name === 'AbortError') throw new Error('The price service did not answer in time.');
    throw new Error('Cannot reach the price service.');
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) throw new Error(`The price service returned an error (${response.status}).`);
  let json: unknown;
  try {
    json = await response.json();
  } catch {
    throw new Error('The price service returned data that the app cannot read.');
  }
  const usd = readUsdPrice(json);
  if (usd === null) throw new Error('The price service did not return an LDOGE price.');
  return usd;
}

/** USD value of an LDOGE amount in satoshis. */
export function ldogeUsdValue(sat: bigint, priceUsd: number): number {
  return (Number(sat) / 1e8) * priceUsd;
}

/** Format a USD price, for example $0.00000232. */
export function formatUsdPrice(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '$0.00';
  const digits = value >= 1 ? 2 : 8;
  return `$${value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: digits })}`;
}

/** Format a USD balance value. A small non-zero value shows as "< $0.01". */
export function formatUsdValue(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '$0.00';
  if (value < 0.01) return '< $0.01';
  return `$${value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
