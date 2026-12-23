import type { AppSettings } from './wallet';

export type ChainMode = 'service' | 'lightnode' | 'explorer';

export type PeerConsensus = 'agree' | 'split' | 'disagree' | 'unknown';

export interface ChainStatus {
  kind: ChainMode;
  demo: boolean;
  available: boolean;
  syncing: boolean;
  synced: boolean;
  nodeConnected: boolean;
  chainHeight: number | null;
  scannedHeight: number | null;
  progress: number;
  connectedPeers?: number;
  totalPeers?: number;
  /** How many peers answered the chain check (including the connected peer's chain). */
  peersChecked?: number;
  peersAgree?: number;
  peersDisagree?: number;
  consensus?: PeerConsensus;
  pendingCount?: number;
  backend?: string;
  message?: string | null;
  error?: string | null;
  updatedAt: number;
}

export interface ChainUtxo {
  txid: string;
  vout: number;
  address: string;
  valueSat: bigint;
  height: number;
  time: number;
  confirmations: number;
  coinbase: boolean;
  spendable: boolean;
  pending?: boolean;
}

export interface ChainHistoryTx {
  txid: string;
  height: number;
  time: number;
  deltaSat: bigint;
  confirmations: number;
  pending: boolean;
  feeSat?: bigint;
  /** The network rejected this payment. It is not counted in the balance and its coins are free again. */
  failed?: boolean;
  rejectReason?: string;
  /** Signed raw transaction for pending and failed payments. Used to retry them. */
  rawHex?: string;
}

export interface WalletData {
  synced: boolean;
  balanceSat: bigint;
  spendableSat: bigint;
  immatureSat: bigint;
  utxos: ChainUtxo[];
  txs: ChainHistoryTx[];
  chainHeight: number | null;
  scannedHeight: number | null;
  /** Addresses that have at least one transaction in history. */
  usedAddresses?: string[];
}

/** Common interface used by the wallet UI for both chain-data service mode and light-node mode. */
export interface ChainBackend {
  getStatus(): Promise<ChainStatus>;
  getWalletData(addresses: string[], limit?: number): Promise<WalletData>;
  broadcast(rawHex: string): Promise<{ txid: string }>;
  /** Remove a pending or failed payment from the wallet's local list. */
  dismissPending?(txid: string): Promise<void>;
}

export class ChainServiceError extends Error {
  constructor(message: string, public readonly statusCode?: number) {
    super(message);
    this.name = 'ChainServiceError';
  }
}

interface ApiUtxo {
  txid: string;
  vout: number;
  address: string;
  valueSat: string;
  height: number;
  time?: number;
  confirmations: number;
  coinbase: boolean;
  spendable: boolean;
}

interface ApiTx {
  txid: string;
  height: number;
  time: number;
  deltaSat: string;
  confirmations: number;
  pending?: boolean;
  failed?: boolean;
  rejectReason?: string;
  rawHex?: string;
}

interface ApiWalletResponse {
  ok: boolean;
  synced: boolean;
  mode: string;
  demo?: boolean;
  chainHeight: number | null;
  scannedHeight: number | null;
  balanceSat: string;
  spendableSat: string;
  immatureSat: string;
  utxos: ApiUtxo[];
  txs: ApiTx[];
  usedAddresses?: string[];
}

export function serviceBaseUrl(settings: AppSettings): string {
  const custom = (settings.customServiceUrl || '').trim().replace(/\/+$/, '');
  return custom;
}

async function fetchJson<T>(url: string, init?: RequestInit, timeoutMs = 20_000): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response: Response;
  try {
    response = await fetch(url, { ...init, signal: controller.signal, headers: { accept: 'application/json', ...(init?.body ? { 'content-type': 'application/json' } : {}), ...(init?.headers || {}) } });
  } catch (error) {
    clearTimeout(timer);
    if ((error as Error)?.name === 'AbortError') throw new ChainServiceError('The chain service did not answer in time.');
    throw new ChainServiceError('Cannot reach the chain service. Check your connection and the service address.');
  }
  clearTimeout(timer);
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  if (!response.ok) {
    const message = (body as { error?: string } | null)?.error;
    throw new ChainServiceError(message || `The chain service returned an error (${response.status}).`, response.status);
  }
  return body as T;
}

/** Consumer client for the chain-data service. It does not expose or know about RPC. */
export class HttpChainClient implements ChainBackend {
  readonly kind = 'service' as const;
  private readonly base: string;

  constructor(settings: AppSettings) {
    const base = serviceBaseUrl(settings);
    // The Android app is served from a local asset host. It has no chain service of its own.
    const isLocalApp = typeof window !== 'undefined' && (window.location.protocol === 'file:' || window.location.hostname === 'appassets.androidplatform.net');
    if (!base && isLocalApp) {
      throw new ChainServiceError('Add your chain service address in Settings to use service mode in the app.');
    }
    if (base && !/^https?:\/\//i.test(base)) throw new ChainServiceError('The chain service address must start with http:// or https://.');
    this.base = base;
  }

  async getStatus(): Promise<ChainStatus> {
    let raw: Record<string, unknown>;
    try {
      raw = await fetchJson<Record<string, unknown>>(`${this.base}/api/status`, undefined, 10_000);
    } catch (error) {
      return {
        kind: 'service',
        demo: false,
        available: false,
        syncing: false,
        synced: false,
        nodeConnected: false,
        chainHeight: null,
        scannedHeight: null,
        progress: 0,
        backend: 'none',
        message: error instanceof Error ? error.message : 'Cannot reach the chain service.',
        updatedAt: Date.now(),
      };
    }
    const mode = String(raw.mode || 'offline');
    return {
      kind: 'service',
      demo: mode === 'demo' || raw.demo === true,
      available: raw.available === true,
      syncing: raw.syncing === true,
      synced: raw.synced === true,
      nodeConnected: raw.nodeConnected === true,
      chainHeight: typeof raw.chainHeight === 'number' ? raw.chainHeight : null,
      scannedHeight: typeof raw.scannedHeight === 'number' ? raw.scannedHeight : null,
      progress: typeof raw.progress === 'number' ? raw.progress : 0,
      backend: typeof raw.backend === 'string' ? raw.backend : mode,
      message: typeof raw.message === 'string' ? raw.message : raw.error ? String(raw.error) : null,
      error: typeof raw.error === 'string' ? raw.error : null,
      updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : Date.now(),
    };
  }

  async getWalletData(addresses: string[], limit = 80): Promise<WalletData> {
    const query = encodeURIComponent(addresses.join(','));
    let raw: ApiWalletResponse;
    try {
      raw = await fetchJson<ApiWalletResponse>(`${this.base}/api/addresses?addresses=${query}&limit=${limit}`);
    } catch (error) {
      if (error instanceof ChainServiceError) throw error;
      throw new ChainServiceError('Cannot load wallet data from the chain service.');
    }
    const synced = raw.synced === true;
    return {
      synced,
      balanceSat: synced ? BigInt(raw.balanceSat || '0') : 0n,
      spendableSat: synced ? BigInt(raw.spendableSat || '0') : 0n,
      immatureSat: synced ? BigInt(raw.immatureSat || '0') : 0n,
      utxos: synced
        ? (raw.utxos || []).map((u) => ({
            txid: u.txid,
            vout: u.vout,
            address: u.address,
            valueSat: BigInt(u.valueSat),
            height: u.height,
            time: u.time ?? 0,
            confirmations: u.confirmations,
            coinbase: Boolean(u.coinbase),
            spendable: Boolean(u.spendable),
          }))
        : [],
      txs: synced
        ? (raw.txs || []).map((t) => ({
            txid: t.txid,
            height: t.height,
            time: t.time,
            deltaSat: BigInt(t.deltaSat),
            confirmations: t.confirmations,
            pending: Boolean(t.pending),
            failed: Boolean(t.failed),
            rejectReason: typeof t.rejectReason === 'string' ? t.rejectReason : undefined,
            rawHex: typeof t.rawHex === 'string' ? t.rawHex : undefined,
          }))
        : [],
      usedAddresses: synced && Array.isArray(raw.usedAddresses) ? raw.usedAddresses.filter((a): a is string => typeof a === 'string') : undefined,
      chainHeight: typeof raw.chainHeight === 'number' ? raw.chainHeight : null,
      scannedHeight: typeof raw.scannedHeight === 'number' ? raw.scannedHeight : null,
    };
  }

  async broadcast(rawHex: string): Promise<{ txid: string }> {
    let raw: { ok?: boolean; txid?: string; error?: string };
    try {
      raw = await fetchJson<{ ok?: boolean; txid?: string; error?: string }>(`${this.base}/api/broadcast`, {
        method: 'POST',
        body: JSON.stringify({ rawTx: rawHex }),
      });
    } catch (error) {
      throw error instanceof ChainServiceError ? error : new ChainServiceError('The transaction could not be sent.');
    }
    if (!raw?.txid) throw new ChainServiceError(raw?.error || 'The transaction could not be sent.');
    return { txid: raw.txid };
  }
}
