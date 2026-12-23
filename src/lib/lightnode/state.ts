/** Persistent state for the in-app LiteDoge light node. Kept per wallet in IndexedDB. */

export interface LightUtxo {
  txid: string;
  vout: number;
  address: string;
  valueSat: string;
  height: number;
  time: number;
  /** True for coinbase and coinstake outputs, which need 501 confirmations. */
  protectedOutput: boolean;
}

export interface LightHistoryEntry {
  txid: string;
  height: number;
  time: number;
  deltaSat: string;
}

export interface LightUndo {
  height: number;
  created: { txid: string; vout: number }[];
  spent: LightUtxo[];
  txids: string[];
  /** Pending payments that confirmed in (or conflicted with) this block. Restored if the block is rolled back. */
  resolvedPending?: LightPending[];
  /** Wallet addresses first seen in this block. Removed again if the block is rolled back. */
  used?: string[];
}

export interface LightPending {
  txid: string;
  rawHex: string;
  submittedAt: number;
  lastSentAt: number;
  inputs: { txid: string; vout: number }[];
  deltaSat: string;
  feeSat: string;
  /** 'failed' means the peer rejected the payment or it expired. Its coins are free again. */
  status?: 'pending' | 'failed';
  rejectReason?: string;
  failedAt?: number;
}

export interface RecentHeader {
  height: number;
  hash: string;
}

export type StartMode = 'new' | 'full' | 'tip';

export interface LightState {
  version: 1;
  walletId: string;
  anchorHeight: number;
  anchorHash: string;
  headerHeight: number;
  headerHash: string;
  headerTime: number;
  recentHeaders: RecentHeader[];
  startMode: StartMode;
  /** First block height this wallet scans. Null until the chain tip is known for 'new'/'tip'. */
  scanStartHeight: number | null;
  /** Highest block height already scanned. */
  scanHeight: number;
  /** Hash of the block at scanHeight. Lets a stopped scan resume without the old header hashes. */
  scanHash?: string;
  /** Hash of the block at scanStartHeight - 1. */
  scanStartHash?: string;
  /**
   * Set while headers are fetched again for a saved scan that has no scanHash (older app versions).
   * Scanning waits until the new headers reach this height and match this hash.
   */
  verifyHeaderHeight?: number;
  verifyHeaderHash?: string;
  utxos: LightUtxo[];
  history: LightHistoryEntry[];
  undos: LightUndo[];
  pending: LightPending[];
  /** Wallet addresses that have at least one transaction in scanned blocks. */
  usedAddresses?: string[];
  updatedAt: number;
}

export interface StateStore {
  load(walletId: string): Promise<LightState | null>;
  save(state: LightState): Promise<void>;
  remove(walletId: string): Promise<void>;
}

export function outpointKey(txid: string, vout: number): string {
  return `${txid}:${vout}`;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** In-memory store for tests and for browsers where IndexedDB is blocked. */
export class MemoryStateStore implements StateStore {
  private readonly states = new Map<string, string>();

  async load(walletId: string): Promise<LightState | null> {
    const raw = this.states.get(walletId);
    return raw ? (JSON.parse(raw) as LightState) : null;
  }

  async save(state: LightState): Promise<void> {
    this.states.set(state.walletId, JSON.stringify(state));
  }

  async remove(walletId: string): Promise<void> {
    this.states.delete(walletId);
  }
}

const DB_NAME = 'litedoge-lightnode';
const DB_VERSION = 1;
const STORE_NAME = 'wallets';

function openLightDb(): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is not available.'));
      return;
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME, { keyPath: 'walletId' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Cannot open local light-node storage.'));
    request.onblocked = () => reject(new Error('Local light-node storage is blocked.'));
  });
}

export class IndexedDbStateStore implements StateStore {
  private dbPromise: Promise<IDBDatabase> | null = null;

  private openDb(): Promise<IDBDatabase> {
    if (!this.dbPromise) {
      this.dbPromise = openLightDb().catch((error) => {
        this.dbPromise = null;
        throw error;
      });
    }
    return this.dbPromise;
  }

  private async run<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    const db = await this.openDb();
    return new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, mode);
      const request = action(tx.objectStore(STORE_NAME));
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error('Local light-node storage failed.'));
      tx.onabort = () => reject(tx.error || new Error('Local light-node storage was aborted.'));
    });
  }

  async load(walletId: string): Promise<LightState | null> {
    try {
      const value = await this.run<LightState | undefined>('readonly', (store) => store.get(walletId));
      if (!value || value.version !== 1 || value.walletId !== walletId) return null;
      return clone(value);
    } catch {
      return null;
    }
  }

  async save(state: LightState): Promise<void> {
    try {
      await this.run('readwrite', (store) => store.put(clone(state)));
    } catch {
      // The light node keeps working in memory if storage is full or blocked.
    }
  }

  async remove(walletId: string): Promise<void> {
    try {
      await this.run('readwrite', (store) => store.delete(walletId));
    } catch {
      // Ignore.
    }
  }
}

export function createDefaultStateStore(): StateStore {
  if (typeof indexedDB !== 'undefined') return new IndexedDbStateStore();
  return new MemoryStateStore();
}

/** Remove every light-node state record on this device (used when a wallet is deleted or reset). */
export async function clearAllLightState(): Promise<void> {
  try {
    const db = await openLightDb();
    try {
      await new Promise<void>((resolve) => {
        try {
          const tx = db.transaction(STORE_NAME, 'readwrite');
          tx.objectStore(STORE_NAME).clear();
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
          tx.onabort = () => resolve();
        } catch {
          resolve();
        }
      });
    } finally {
      db.close();
    }
  } catch {
    // Clearing local chain data is best effort.
  }
}
