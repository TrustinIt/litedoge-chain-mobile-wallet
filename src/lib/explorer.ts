import { isIosApp, isNativeAppAvailable, isNativeHttpGetAvailable, nativeHttpGet } from './native';
import { parsePeerList, type AppSettings } from './wallet';
import { ChainServiceError, type ChainBackend, type ChainHistoryTx, type ChainStatus, type WalletData } from './chain';

/**
 * Read-only chain source for an eIquidus-style block explorer (for example the LiteDoge explorer
 * from nerdlabs-dev/eiquidus-lab). It only sends HTTP GET requests to the explorer's public API.
 * It does not talk to the LiteDoge node and does not change any node or blockchain setting.
 *
 * eIquidus does not offer a transaction broadcast endpoint, so this source cannot send payments.
 */

const EXPLORER_STATUS_TIMEOUT_MS = 8_000;
const EXPLORER_DATA_TIMEOUT_MS = 15_000;
const ADDRESS_CONCURRENCY = 4;
const MAX_TX_DETAILS = 120;
/** The explorer updates its database about once a minute. A small lag still counts as synced. */
const MAX_LAG_BLOCKS = 2;

export function normalizeExplorerUrl(input: string): string {
  return input.trim().replace(/\/+$/, '');
}

/** Check an explorer address and return it in normalized form. Throws a clear error when it is not valid. */
export function checkExplorerUrl(input: string): string {
  const url = normalizeExplorerUrl(input || '');
  if (!url) throw new ChainServiceError('Add your LiteDoge explorer address in Settings to use explorer mode.');
  if (!/^https?:\/\//i.test(url)) throw new ChainServiceError('The explorer address must start with http:// or https://.');
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ChainServiceError('Enter a full explorer address, for example http://192.168.1.50:3002.');
  }
  if (!parsed.hostname) throw new ChainServiceError('Enter a full explorer address, for example http://192.168.1.50:3002.');
  if (parsed.username || parsed.password) throw new ChainServiceError('Do not put a user name or password in the explorer address.');
  if (parsed.search || parsed.hash) throw new ChainServiceError('Remove the ? and # parts from the explorer address.');
  return url;
}

function amountText(value: unknown): string {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if (typeof obj.$numberDecimal === 'string' || typeof obj.$numberDecimal === 'number') return String(obj.$numberDecimal);
    if (typeof obj.$numberLong === 'string' || typeof obj.$numberLong === 'number') return String(obj.$numberLong);
  }
  return '';
}

/** Parse a coin amount from the explorer (for example "1.55615") into satoshis, without floating point. */
export function coinsToSat(value: unknown): bigint {
  const text = amountText(value).trim();
  const match = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(text);
  if (!match) throw new ChainServiceError('The explorer returned an amount that the wallet cannot read.');
  const negative = match[1] === '-';
  const frac = match[3] ?? '';
  const digits = BigInt(match[2] + frac);
  const exp = (match[4] ? Number(match[4]) : 0) - frac.length + 8;
  let sat: bigint;
  if (exp >= 0) {
    sat = digits * 10n ** BigInt(exp);
  } else {
    const div = 10n ** BigInt(-exp);
    sat = (digits + div / 2n) / div;
  }
  return negative ? -sat : sat;
}

/** Parse an amount in satoshis from the explorer. It is a whole number, sometimes wrapped by Mongo Decimal128. */
function parseSatoshi(value: unknown): bigint {
  const text = amountText(value).trim();
  if (/^-?\d+$/.test(text)) return BigInt(text);
  const decimal = /^(-?)(\d+)\.(\d+)$/.exec(text);
  if (!decimal) return 0n;
  const roundUp = /^[5-9]/.test(decimal[3]);
  const sat = BigInt(decimal[2]) + (roundUp ? 1n : 0n);
  return decimal[1] === '-' ? -sat : sat;
}

function toInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return Number(value.trim());
  return null;
}

/**
 * Use the app's own HTTP client, which does not apply the browser CORS rule. The iPhone app keeps
 * plain http:// addresses on the WKWebView fetch path (App Transport Security blocks them natively).
 */
function useNativeHttpGet(url: string): boolean {
  if (!isNativeHttpGetAvailable()) return false;
  return !isIosApp() || /^https:\/\//i.test(url);
}

const EXPLORER_OFFLINE_MESSAGE =
  'The wallet could not reach the explorer. Check your internet connection and the explorer address. If the explorer is on a local network, connect to that network.';

function nativeFailureMessage(error?: string): string {
  if (error && /https|certificate/i.test(error)) return error;
  return EXPLORER_OFFLINE_MESSAGE;
}

async function explorerFetch(url: string, timeoutMs: number): Promise<{ text: string; json: unknown }> {
  let status: number;
  let text = '';
  if (useNativeHttpGet(url)) {
    const native = await nativeHttpGet(url, timeoutMs);
    if (!native || !native.ok) {
      if (native && !native.ok && native.timedOut) throw new ChainServiceError('The explorer did not answer in time.');
      throw new ChainServiceError(native && !native.ok ? native.error : 'Cannot reach the explorer.');
    }
    status = native.status;
    text = native.body;
  } else {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(url, {
        signal: controller.signal,
        cache: 'no-store',
        headers: { accept: 'application/json, text/plain, */*' },
      });
      status = response.status;
      text = await response.text();
    } catch (error) {
      if ((error as Error)?.name === 'AbortError') throw new ChainServiceError('The explorer did not answer in time.');
      throw new ChainServiceError('Cannot reach the explorer. Check the address, your connection, and that the explorer allows cross-origin reads (CORS).');
    } finally {
      clearTimeout(timer);
    }
  }
  if (status < 200 || status >= 300) throw new ChainServiceError(`The explorer returned an error (${status}).`);
  let json: unknown = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  return { text, json };
}

async function mapLimit<T, R>(items: T[], limit: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index]);
    }
  });
  await Promise.all(runners);
  return results;
}

interface ExplorerAddressInfo {
  address: string;
  balanceSat: bigint;
  txids: string[];
}

interface ExplorerTxRecord {
  txid: string;
  height: number;
  time: number;
  /** Node block count when the transaction was read. Used for confirmations when no status was read yet. */
  blockCount: number | null;
  vin: { address: string; amount: bigint }[];
  vout: { address: string; amount: bigint }[];
}

function addressEntries(value: unknown): { address: string; amount: bigint }[] {
  const out: { address: string; amount: bigint }[] = [];
  if (!Array.isArray(value)) return out;
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const raw = row.addresses;
    const addresses = Array.isArray(raw) ? raw.filter((a): a is string => typeof a === 'string') : typeof raw === 'string' ? [raw] : [];
    const amount = parseSatoshi(row.amount);
    for (const address of addresses) out.push({ address, amount });
  }
  return out;
}

export class ExplorerClient implements ChainBackend {
  readonly kind = 'explorer' as const;
  private readonly base: string;
  private readonly txCache = new Map<string, ExplorerTxRecord>();
  private lastChainHeight: number | null = null;

  constructor(settings: AppSettings) {
    this.base = checkExplorerUrl(settings.explorerUrl || '');
  }

  private async getJson(path: string, timeoutMs = EXPLORER_DATA_TIMEOUT_MS): Promise<unknown> {
    const { json } = await explorerFetch(`${this.base}${path}`, timeoutMs);
    if (json === null) {
      throw new ChainServiceError('The explorer did not return data. Check that the explorer is running and its public API is on.');
    }
    return json;
  }

  async getStatus(): Promise<ChainStatus> {
    const now = Date.now();
    try {
      const stats = await this.getJson('/ext/getbasicstats', EXPLORER_STATUS_TIMEOUT_MS);
      const blockCount = stats && typeof stats === 'object' ? toInt((stats as Record<string, unknown>).block_count) : null;
      if (blockCount === null) throw new ChainServiceError('The explorer did not return its block count.');

      // The live node height is optional. Without it, use the explorer height for both values.
      let nodeCount: number | null = null;
      try {
        const { text } = await explorerFetch(`${this.base}/api/getblockcount`, EXPLORER_STATUS_TIMEOUT_MS);
        const parsed = toInt(text.trim());
        if (parsed !== null && parsed >= 0) nodeCount = parsed;
      } catch {
        nodeCount = null;
      }

      const scannedHeight = Math.max(0, blockCount);
      const chainHeight = nodeCount !== null && nodeCount > scannedHeight ? nodeCount : scannedHeight;
      this.lastChainHeight = chainHeight;
      const lag = chainHeight - scannedHeight;
      const synced = scannedHeight > 0 && lag <= MAX_LAG_BLOCKS;
      const progress = synced ? 1 : chainHeight > 0 ? Math.max(0, Math.min(0.99, scannedHeight / chainHeight)) : 0;
      let message: string | null = null;
      if (!synced) {
        message =
          scannedHeight === 0
            ? 'The explorer is still building its database.'
            : `The explorer is ${lag} block${lag === 1 ? '' : 's'} behind the node. It updates about once a minute.`;
      }
      return {
        kind: 'explorer',
        demo: false,
        available: true,
        syncing: !synced,
        synced,
        nodeConnected: true,
        chainHeight,
        scannedHeight,
        progress,
        pendingCount: 0,
        backend: 'explorer',
        message,
        error: null,
        updatedAt: now,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Cannot reach the explorer.';
      return {
        kind: 'explorer',
        demo: false,
        available: false,
        syncing: false,
        synced: false,
        nodeConnected: false,
        chainHeight: null,
        scannedHeight: null,
        progress: 0,
        pendingCount: 0,
        backend: 'explorer',
        message,
        error: message,
        updatedAt: now,
      };
    }
  }

  private async fetchAddress(address: string): Promise<ExplorerAddressInfo | null> {
    const raw = await this.getJson(`/ext/getaddress/${encodeURIComponent(address)}`);
    if (!raw || typeof raw !== 'object') throw new ChainServiceError('The explorer did not return address data.');
    const obj = raw as Record<string, unknown>;
    if (typeof obj.address !== 'string' || obj.balance === undefined || obj.balance === null) {
      // eIquidus answers { error: 'address not found.' } for an address with no history.
      if (typeof obj.error === 'string') return null;
      throw new ChainServiceError('The explorer did not return address data.');
    }
    let balanceSat = coinsToSat(obj.balance);
    // A negative balance is an explorer bookkeeping error. Do not show it as a negative wallet balance.
    if (balanceSat < 0n) balanceSat = 0n;
    const txids: string[] = [];
    if (Array.isArray(obj.last_txs)) {
      for (const item of obj.last_txs) {
        if (!item || typeof item !== 'object') continue;
        const txid = (item as Record<string, unknown>).addresses;
        if (typeof txid === 'string' && txid) txids.push(txid);
      }
    }
    return { address: obj.address, balanceSat, txids };
  }

  private async fetchTxRecord(txid: string): Promise<ExplorerTxRecord | null> {
    const cached = this.txCache.get(txid);
    if (cached) return cached;
    const raw = await this.getJson(`/ext/gettx/${encodeURIComponent(txid)}`);
    if (!raw || typeof raw !== 'object') return null;
    const obj = raw as Record<string, unknown>;
    if (obj.error) return null;
    const tx = obj.tx && typeof obj.tx === 'object' ? (obj.tx as Record<string, unknown>) : null;
    if (!tx) return null;
    const record: ExplorerTxRecord = {
      txid: typeof tx.txid === 'string' ? tx.txid : txid,
      height: toInt(tx.blockindex) ?? 0,
      time: toInt(tx.timestamp) ?? 0,
      blockCount: toInt(obj.blockcount),
      vin: addressEntries(tx.vin),
      vout: addressEntries(tx.vout),
    };
    this.txCache.set(txid, record);
    return record;
  }

  async getWalletData(addresses: string[], limit = 80): Promise<WalletData> {
    const list = addresses.filter((address) => typeof address === 'string' && address);
    const infos = await mapLimit(list, ADDRESS_CONCURRENCY, (address) => this.fetchAddress(address));
    const used = infos.filter((info): info is ExplorerAddressInfo => info !== null);

    let balanceSat = 0n;
    for (const info of used) balanceSat += info.balanceSat;

    // Collect the newest transaction IDs from every used address. Round-robin keeps the cap fair
    // between addresses, because eIquidus returns each address's history newest first.
    const txids: string[] = [];
    const seen = new Set<string>();
    const queues = used.map((info) => info.txids);
    for (let round = 0; txids.length < MAX_TX_DETAILS; round++) {
      let any = false;
      for (const queue of queues) {
        const txid = queue[round];
        if (!txid) continue;
        any = true;
        if (seen.has(txid)) continue;
        seen.add(txid);
        txids.push(txid);
        if (txids.length >= MAX_TX_DETAILS) break;
      }
      if (!any) break;
    }

    const records = await mapLimit(txids, ADDRESS_CONCURRENCY, async (txid) => {
      try {
        return await this.fetchTxRecord(txid);
      } catch {
        // The balance is the important part. One unreadable transaction detail must not hide it.
        return null;
      }
    });

    const own = new Set(list);
    let tip = this.lastChainHeight;
    const txs: ChainHistoryTx[] = [];
    for (const record of records) {
      if (!record) continue;
      if (tip === null) tip = record.blockCount ?? record.height;
      let deltaSat = 0n;
      for (const out of record.vout) if (own.has(out.address)) deltaSat += out.amount;
      for (const input of record.vin) if (own.has(input.address)) deltaSat -= input.amount;
      const confirmations = record.height > 0 ? Math.max(0, (this.lastChainHeight ?? record.blockCount ?? record.height) - record.height + 1) : 0;
      txs.push({
        txid: record.txid,
        height: record.height,
        time: record.time,
        deltaSat,
        confirmations,
        pending: false,
      });
    }
    txs.sort((a, b) => b.height - a.height || b.time - a.time);

    return {
      synced: true,
      balanceSat,
      // eIquidus keeps address totals, not the spendable coin set, so the wallet cannot build payments from it.
      spendableSat: 0n,
      immatureSat: 0n,
      utxos: [],
      txs: txs.slice(0, Math.max(0, limit)),
      chainHeight: tip,
      scannedHeight: tip,
      usedAddresses: used.map((info) => info.address),
    };
  }

  async broadcast(_rawHex: string): Promise<{ txid: string }> {
    throw new ChainServiceError('The LiteDoge explorer is read-only. To send coins, switch to the built-in light node or a chain service in Settings.');
  }
}

// ---------------------------------------------------------------------------
// Read-only reads for the in-app Explorer section. They use the same public
// explorer API as ExplorerClient. They never call RPC and never write anything.

const EXPLORER_PAGE_LIMIT = 8;
const EXPLORER_LOOKUP_TX_LIMIT = 8;

function numText(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'string') {
    const text = value.trim();
    if (/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(text)) return text;
  }
  return null;
}

function difficultyText(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'string') {
    const text = value.trim();
    if (text && text !== '-') return text; // plain number or a label such as "POS: 1.25"
  }
  return null;
}

async function explorerPlainText(base: string, path: string, timeoutMs = EXPLORER_STATUS_TIMEOUT_MS): Promise<string | null> {
  try {
    const { text } = await explorerFetch(`${base}${path}`, timeoutMs);
    const trimmed = text.trim();
    if (!trimmed || /disabled/i.test(trimmed)) return null;
    return trimmed;
  } catch {
    return null;
  }
}

/** Read an optional explorer API. Returns null when the endpoint is off, missing or returns no JSON. */
async function explorerOptionalJson(base: string, path: string, timeoutMs = EXPLORER_STATUS_TIMEOUT_MS): Promise<unknown> {
  try {
    return (await explorerFetch(`${base}${path}`, timeoutMs)).json;
  } catch {
    return null;
  }
}

/** Read an explorer API for a user lookup. Network errors are thrown; HTTP 404 returns null. */
async function explorerLookupJson(base: string, path: string): Promise<unknown> {
  try {
    return (await explorerFetch(`${base}${path}`, EXPLORER_DATA_TIMEOUT_MS)).json;
  } catch (error) {
    if (error instanceof ChainServiceError && /error \(404\)/.test(error.message)) return null;
    throw error;
  }
}

export interface ExplorerTxIo {
  address: string;
  amountSat: bigint;
}

export interface ExplorerTxDetail {
  txid: string;
  height: number | null;
  time: number | null;
  confirmations: number | null;
  totalSat: bigint | null;
  vin: ExplorerTxIo[];
  vout: ExplorerTxIo[];
}

export interface ExplorerRecentTx {
  txid: string;
  height: number;
  time: number;
  amountSat: bigint;
  recipients: number;
}

export interface ExplorerOverview {
  explorerHeight: number | null;
  nodeHeight: number | null;
  supply: string | null;
  difficulty: string | null;
  hashrate: string | null;
  connections: number | null;
  latestTxs: ExplorerRecentTx[];
  latestTxsError: string | null;
}

export type ExplorerLookupResult =
  | { kind: 'tx'; tx: ExplorerTxDetail }
  | { kind: 'address'; address: string; balanceSat: bigint; receivedSat: bigint; sentSat: bigint; txs: ExplorerTxDetail[] }
  | { kind: 'notfound'; message: string };

function parseExplorerTxDetail(raw: unknown, fallbackTxid: string): ExplorerTxDetail | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (obj.error) return null;
  const tx = obj.tx && typeof obj.tx === 'object' ? (obj.tx as Record<string, unknown>) : null;
  if (!tx) return null;
  const toIo = (value: unknown) => addressEntries(value).map((entry) => ({ address: entry.address, amountSat: entry.amount }));
  return {
    txid: typeof tx.txid === 'string' && tx.txid ? tx.txid : fallbackTxid,
    height: toInt(tx.blockindex),
    time: toInt(tx.timestamp),
    confirmations: toInt(obj.confirmations),
    totalSat: tx.total === undefined || tx.total === null ? null : parseSatoshi(tx.total),
    vin: toIo(tx.vin),
    vout: toIo(tx.vout),
  };
}

/** Read the explorer summary (or the basic endpoints as a fallback) and the latest transactions. */
export async function fetchExplorerOverview(baseUrl: string): Promise<ExplorerOverview> {
  const base = checkExplorerUrl(baseUrl);
  let explorerHeight: number | null = null;
  let supply: string | null = null;
  let difficulty: string | null = null;
  let hashrate: string | null = null;
  let connections: number | null = null;

  const summary = await explorerOptionalJson(base, '/ext/getsummary');
  const sum = summary && typeof summary === 'object' ? (summary as Record<string, unknown>) : null;
  if (sum && (toInt(sum.blockcount) !== null || sum.supply !== undefined)) {
    explorerHeight = toInt(sum.blockcount);
    supply = numText(sum.supply);
    difficulty = difficultyText(sum.difficulty);
    hashrate = numText(sum.hashrate);
    connections = toInt(sum.connections);
  } else {
    // Some explorer setups turn getsummary off. Fall back to the basic endpoints.
    const { json } = await explorerFetch(`${base}/ext/getbasicstats`, EXPLORER_STATUS_TIMEOUT_MS);
    const stats = json && typeof json === 'object' ? (json as Record<string, unknown>) : null;
    explorerHeight = stats ? toInt(stats.block_count) : null;
    if (!stats || explorerHeight === null) {
      throw new ChainServiceError('The explorer did not return data. Check that the explorer is running and its public API is on.');
    }
    supply = numText(stats.money_supply);
    const [diffText, hashText, connText] = await Promise.all([
      explorerPlainText(base, '/api/getdifficulty'),
      explorerPlainText(base, '/api/getnetworkhashps'),
      explorerPlainText(base, '/api/getconnectioncount'),
    ]);
    difficulty = diffText;
    hashrate = numText(hashText);
    connections = connText !== null ? toInt(connText) : null;
  }

  const nodeRaw = await explorerPlainText(base, '/api/getblockcount');
  const nodeHeight = nodeRaw !== null ? toInt(nodeRaw) : null;

  let latestTxs: ExplorerRecentTx[] = [];
  let latestTxsError: string | null = null;
  try {
    const raw = await explorerOptionalJson(base, `/ext/getlasttxs/0/0/${EXPLORER_PAGE_LIMIT}`, EXPLORER_DATA_TIMEOUT_MS);
    if (!Array.isArray(raw)) throw new ChainServiceError('Latest transactions are not available on this explorer.');
    latestTxs = raw
      .map((item) => {
        const row = item && typeof item === 'object' ? (item as Record<string, unknown>) : {};
        let amountSat = 0n;
        try {
          amountSat = coinsToSat(row.amount ?? '0');
        } catch {
          amountSat = 0n;
        }
        return {
          txid: typeof row.txid === 'string' ? row.txid : '',
          height: toInt(row.blockindex) ?? 0,
          time: toInt(row.timestamp) ?? 0,
          amountSat,
          recipients: toInt(row.recipients) ?? 0,
        };
      })
      .filter((tx) => tx.txid);
  } catch (error) {
    latestTxsError = error instanceof Error ? error.message : 'Latest transactions are not available.';
  }

  return { explorerHeight, nodeHeight, supply, difficulty, hashrate, connections, latestTxs, latestTxsError };
}

/** Look up one address or transaction ID on the explorer. Read-only. */
export async function lookupExplorer(baseUrl: string, query: string): Promise<ExplorerLookupResult> {
  const base = checkExplorerUrl(baseUrl);
  const q = query.trim();
  if (/^[0-9a-fA-F]{64}$/.test(q)) {
    const raw = await explorerLookupJson(base, `/ext/gettx/${q}`);
    const tx = parseExplorerTxDetail(raw, q);
    if (!tx) return { kind: 'notfound', message: 'No transaction with this ID is in the explorer yet.' };
    return { kind: 'tx', tx };
  }
  if (/^[A-Za-z0-9]{26,48}$/.test(q)) {
    const raw = await explorerLookupJson(base, `/ext/getaddress/${encodeURIComponent(q)}`);
    if (raw === null) {
      throw new ChainServiceError('The explorer did not return data. Check that the explorer is running and its public API is on.');
    }
    const row = raw as Record<string, unknown>;
    if (typeof row.error === 'string' || typeof row.address !== 'string') {
      return { kind: 'notfound', message: 'No address found in the explorer. Check the address text.' };
    }
    const satOrZero = (value: unknown): bigint => {
      try {
        const sat = coinsToSat(value ?? '0');
        return sat > 0n ? sat : 0n;
      } catch {
        return 0n;
      }
    };
    const txids: string[] = [];
    if (Array.isArray(row.last_txs)) {
      for (const item of row.last_txs) {
        if (!item || typeof item !== 'object') continue;
        const txid = (item as Record<string, unknown>).addresses;
        if (typeof txid === 'string' && txid && !txids.includes(txid)) txids.push(txid);
        if (txids.length >= EXPLORER_LOOKUP_TX_LIMIT) break;
      }
    }
    const details = await mapLimit(txids, ADDRESS_CONCURRENCY, async (txid) => {
      try {
        return parseExplorerTxDetail(await explorerLookupJson(base, `/ext/gettx/${encodeURIComponent(txid)}`), txid);
      } catch {
        return null;
      }
    });
    const txs = details.filter((tx): tx is ExplorerTxDetail => tx !== null);
    return {
      kind: 'address',
      address: row.address,
      balanceSat: satOrZero(row.balance),
      receivedSat: satOrZero(row.received),
      sentSat: satOrZero(row.sent),
      txs,
    };
  }
  return { kind: 'notfound', message: 'Enter a LiteDoge address or a 64-character transaction ID.' };
}

// ---------------------------------------------------------------------------
// "Test explorer" check. Names the real cause of a failed read. Read-only GET
// requests only; it never sends coins or changes any setting.

export type ExplorerCheckCause = 'ok' | 'wrong-address' | 'http-on-https' | 'no-connection' | 'no-cors';

export interface ExplorerCheckResult {
  ok: boolean;
  cause: ExplorerCheckCause;
  title: string;
  /** Plain explanation and the next step. */
  message: string;
  /** The checked address in normalized form, when the address is valid. */
  url: string | null;
}

const EXPLORER_TIMEOUT_MESSAGE = 'The explorer did not answer in time. Check your internet connection and the explorer address, then try again.';

type ExplorerProbe =
  | { kind: 'answer'; status: number; text: string }
  | { kind: 'failed'; timedOut: boolean; error?: string };

async function probeExplorer(url: string, timeoutMs: number): Promise<ExplorerProbe> {
  if (useNativeHttpGet(url)) {
    const native = await nativeHttpGet(url, timeoutMs);
    if (native && native.ok) return { kind: 'answer', status: native.status, text: native.body };
    return { kind: 'failed', timedOut: Boolean(native && !native.ok && native.timedOut), error: native && !native.ok ? native.error : undefined };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      cache: 'no-store',
      headers: { accept: 'application/json, text/plain, */*' },
    });
    return { kind: 'answer', status: response.status, text: await response.text() };
  } catch (error) {
    return { kind: 'failed', timedOut: (error as Error)?.name === 'AbortError' };
  } finally {
    clearTimeout(timer);
  }
}

/** A no-cors read tells "no CORS" apart from "no connection" in a web browser. */
async function probeExplorerNoCors(url: string, timeoutMs: number): Promise<{ reached: boolean; timedOut: boolean }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    await fetch(url, { mode: 'no-cors', signal: controller.signal, cache: 'no-store' });
    return { reached: true, timedOut: false };
  } catch (error) {
    return { reached: false, timedOut: (error as Error)?.name === 'AbortError' };
  } finally {
    clearTimeout(timer);
  }
}

const EXPLORER_ENDPOINTS = [
  {
    path: '/ext/getbasicstats',
    valid: (row: Record<string, unknown>) => toInt(row.block_count) !== null || toInt(row.blockcount) !== null,
  },
  {
    path: '/ext/getsummary',
    valid: (row: Record<string, unknown>) => toInt(row.blockcount) !== null || row.supply !== undefined,
  },
];

/**
 * Test read-only access to an eIquidus explorer and name the cause of a failure:
 * wrong address, http:// blocked on an https:// page, no connection, or no CORS.
 */
export async function testExplorer(input: string, timeoutMs = EXPLORER_STATUS_TIMEOUT_MS): Promise<ExplorerCheckResult> {
  let base: string;
  try {
    base = checkExplorerUrl(input || '');
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'Enter a full explorer address.';
    return {
      ok: false,
      cause: 'wrong-address',
      title: 'Wrong address',
      message: `${detail} Enter a full address, for example http://172.76.92.138:60001.`,
      url: null,
    };
  }

  // Browsers block http:// reads from an https:// page. The mobile apps allow them: the Android
  // WebView allows mixed content and the iPhone app serves the page over http://.
  if (typeof window !== 'undefined' && window.location.protocol === 'https:' && /^http:\/\//i.test(base) && !isNativeAppAvailable()) {
    return {
      ok: false,
      cause: 'http-on-https',
      title: 'Blocked on an HTTPS page',
      message:
        'This page uses https://, so the browser blocks reads from an http:// explorer address. Open the wallet in the Android or iPhone app, serve this page over http://, or change the explorer address to an https:// address in Settings.',
      url: base,
    };
  }

  let lastStatus = 0;
  let invalidAnswer = false;

  // Probe the same public endpoints the Explorer tab reads. Some explorers turn getbasicstats off
  // and answer getsummary only, so a second endpoint success still counts.
  for (const endpoint of EXPLORER_ENDPOINTS) {
    const probe = await probeExplorer(`${base}${endpoint.path}`, timeoutMs);
    if (probe.kind === 'failed') {
      if (probe.timedOut) {
        return { ok: false, cause: 'no-connection', title: 'No connection', message: EXPLORER_TIMEOUT_MESSAGE, url: base };
      }
      // The app's own HTTP client has no CORS rule, so a failed read there is a connection problem.
      if (useNativeHttpGet(base)) {
        return { ok: false, cause: 'no-connection', title: 'No connection', message: nativeFailureMessage(probe.error), url: base };
      }
      // A browser CORS read that throws can mean no connection or missing CORS headers. A no-cors
      // read tells them apart: it resolves with an opaque answer when the server is reachable, and
      // fails when it is not.
      const noCors = await probeExplorerNoCors(`${base}/ext/getbasicstats`, timeoutMs);
      if (noCors.reached) {
        return {
          ok: false,
          cause: 'no-cors',
          title: 'No CORS on the explorer',
          message:
            'The address answered, but this browser blocked the read because the explorer does not send CORS headers. The Android and iPhone apps can read this explorer without CORS. For the web version, turn on CORS on the explorer (webserver.cors.enabled in settings.json) and restart only the explorer web process (pm2 restart litedoge-explorer).',
          url: base,
        };
      }
      return {
        ok: false,
        cause: 'no-connection',
        title: 'No connection',
        message: noCors.timedOut ? EXPLORER_TIMEOUT_MESSAGE : EXPLORER_OFFLINE_MESSAGE,
        url: base,
      };
    }
    lastStatus = probe.status;
    if (probe.status < 200 || probe.status >= 300) continue;
    let json: unknown = null;
    try {
      json = JSON.parse(probe.text);
    } catch {
      json = null;
    }
    if (json && typeof json === 'object' && endpoint.valid(json as Record<string, unknown>)) {
      return {
        ok: true,
        cause: 'ok',
        title: 'Explorer works',
        message: 'The explorer answered and allows reads from this wallet. Explorer mode only reads; it cannot send coins.',
        url: base,
      };
    }
    invalidAnswer = true;
  }

  if (invalidAnswer) {
    return {
      ok: false,
      cause: 'wrong-address',
      title: 'Wrong address',
      message: 'The address answered, but not like a LiteDoge explorer. Check the address and port (for example http://172.76.92.138:60001).',
      url: base,
    };
  }

  return {
    ok: false,
    cause: 'wrong-address',
    title: 'Wrong address',
    message: `The server at this address answered with an error (HTTP ${lastStatus}). Check the address and port. It may not be a LiteDoge explorer, or its public API is off.`,
    url: base,
  };
}

/**
 * Turn the answer of the explorer's Network page endpoint (/ext/getnetworkpeers/internal) into
 * wallet peer entries. The port in that table is the connected socket port, which is temporary
 * for inbound peers, so only the IP address or host name is kept (default port 17014).
 */
export function parseExplorerPeers(json: unknown): string[] {
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    throw new ChainServiceError('The explorer did not return a peer list.');
  }
  const record = json as Record<string, unknown>;
  const lists = [record.connection_peers, record.addnode_peers, record.onetry_peers];
  if (!lists.some((list) => Array.isArray(list))) {
    throw new ChainServiceError('The explorer did not return a peer list.');
  }
  const hosts: string[] = [];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const peer = item as Record<string, unknown>;
      if (peer.ipv6 === true || typeof peer.address !== 'string') continue;
      const host = peer.address.trim();
      // The light node uses IPv4 addresses and host names only, so IPv6 entries are skipped.
      if (!host || host.includes(':')) continue;
      hosts.push(host);
    }
  }
  // parsePeerList lowercases hosts, drops invalid entries and removes duplicates.
  const peers = parsePeerList(hosts.join('\n'));
  if (peers.length === 0) throw new ChainServiceError('The explorer did not list any usable peers.');
  return peers;
}

/**
 * Read the peer list from an eIquidus explorer's Network page (endpoint /ext/getnetworkpeers/internal).
 * The apps read it with the phone's HTTP client (no CORS rule); the web page uses fetch.
 */
export async function fetchExplorerPeers(explorerUrl: string, timeoutMs = EXPLORER_STATUS_TIMEOUT_MS): Promise<string[]> {
  const base = checkExplorerUrl(explorerUrl || '');
  const { json } = await explorerFetch(`${base}/ext/getnetworkpeers/internal`, timeoutMs);
  return parseExplorerPeers(json);
}

/**
 * Add new peers from an explorer to a saved peer list. Peers already in the list (same host and
 * port, default port 17014) stay where they are. New peers go at the end, in explorer order.
 */
export function addNewPeers(saved: string[], found: string[]): { peers: string[]; added: string[] } {
  const current = parsePeerList(saved.join('\n'));
  const peers = parsePeerList([...current, ...found].join('\n'));
  const have = new Set(current);
  const added = peers.filter((peer) => !have.has(peer));
  return { peers, added };
}
