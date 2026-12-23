import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { COINBASE_MATURITY, addressFromP2pkhScript, hexToBytes, parseCoins, parseLdogeTx } from './tx.mjs';
import { CoreRpcError } from './rpc.mjs';

const MEMPOOL_REFRESH_MS = 3000;
const MEMPOOL_PARSE_LIMIT = 500;
const MEMPOOL_BROADCAST_GRACE_MS = 5000;
const PARALLEL_BLOCKS = 8;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isMethodUnsupported(error) {
  return error instanceof CoreRpcError
    ? error.code === -32601 || /method not found|unknown command/i.test(error.message)
    : /method not found|unknown command|unexpected rpc method/i.test(String(error?.message || ''));
}

function nowSec() {
  return Math.floor(Date.now() / 1000);
}

/**
 * Address index for a LiteDoge Core node.
 *
 * LiteDoge Core 3.6.0.1 has no watch-only address API, so this indexer walks the
 * chain once with getblockbynumber/getblock and stores UTXOs and per-address
 * history in SQLite. It keeps an undo log so short proof-of-stake reorgs roll
 * back cleanly. It also reads the node mempool so the wallet can show pending
 * payments before the next block. The wallet never talks RPC directly; this
 * service does.
 */
export class LiteDogeIndexer {
  constructor({ rpc, dbPath, startHeight = 0, pollMs = 1500, maxBlocksPerTick = 200, maturity = COINBASE_MATURITY, logger = console }) {
    this.rpc = rpc;
    this.dbPath = dbPath;
    this.configuredStart = Math.max(0, Number.isFinite(startHeight) ? Math.floor(startHeight) : 0);
    this.pollMs = pollMs;
    this.maxBlocksPerTick = maxBlocksPerTick;
    this.maturity = maturity;
    this.logger = logger;
    this.running = false;
    this.db = null;
    this.supportsBlockByNumber = true;
    this.tipHeight = null;
    this.indexedHeight = -1;
    this.startHeight = this.configuredStart;
    this.nodeConnected = false;
    this.lastError = null;
    this.lastTipCheck = 0;
    this.loopPromise = null;
    /** Pending transactions from the node mempool: txid -> { txid, rawHex, time, tx, graceUntil? }. */
    this.mempool = new Map();
    this.mempoolDisabled = false;
    this.mempoolErrorLogged = false;
    this.lastMempoolRefresh = 0;
  }

  open() {
    mkdirSync(dirname(this.dbPath), { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS blocks (height INTEGER PRIMARY KEY, hash TEXT NOT NULL, time INTEGER NOT NULL, undo TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS utxos (
        txid TEXT NOT NULL, vout INTEGER NOT NULL, address TEXT NOT NULL, value TEXT NOT NULL,
        height INTEGER NOT NULL, tx_time INTEGER NOT NULL, coinbase INTEGER NOT NULL,
        PRIMARY KEY (txid, vout)
      );
      CREATE INDEX IF NOT EXISTS idx_utxos_address ON utxos(address);
      CREATE TABLE IF NOT EXISTS history (
        address TEXT NOT NULL, txid TEXT NOT NULL, height INTEGER NOT NULL, time INTEGER NOT NULL, delta TEXT NOT NULL,
        PRIMARY KEY (address, txid)
      );
      CREATE INDEX IF NOT EXISTS idx_history_address_height ON history(address, height DESC);
      CREATE INDEX IF NOT EXISTS idx_history_height ON history(height);
    `);
    this.getMetaStmt = this.db.prepare('SELECT value FROM meta WHERE key = ?');
    this.setMetaStmt = this.db.prepare('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
    this.getBlockStmt = this.db.prepare('SELECT hash, undo FROM blocks WHERE height = ?');
    this.putBlockStmt = this.db.prepare('INSERT INTO blocks(height, hash, time, undo) VALUES (?, ?, ?, ?)');
    this.deleteBlockStmt = this.db.prepare('DELETE FROM blocks WHERE height = ?');
    this.getUtxoStmt = this.db.prepare('SELECT txid, vout, address, value, height, tx_time, coinbase FROM utxos WHERE txid = ? AND vout = ?');
    this.putUtxoStmt = this.db.prepare(
      'INSERT INTO utxos(txid, vout, address, value, height, tx_time, coinbase) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(txid, vout) DO UPDATE SET address=excluded.address, value=excluded.value, height=excluded.height, tx_time=excluded.tx_time, coinbase=excluded.coinbase',
    );
    this.deleteUtxoStmt = this.db.prepare('DELETE FROM utxos WHERE txid = ? AND vout = ?');
    this.putHistoryStmt = this.db.prepare(
      'INSERT INTO history(address, txid, height, time, delta) VALUES (?, ?, ?, ?, ?) ON CONFLICT(address, txid) DO UPDATE SET height=excluded.height, time=excluded.time, delta=excluded.delta',
    );
    this.deleteHistoryHeightStmt = this.db.prepare('DELETE FROM history WHERE height = ?');
    this.deleteUtxosByHeightStmt = this.db.prepare('DELETE FROM utxos WHERE height = ?');
    this.hasHistoryStmt = this.db.prepare('SELECT 1 AS found FROM history WHERE address = ? LIMIT 1');

    const savedStart = this.getMeta('indexStartHeight');
    const savedIndexed = this.getMeta('indexedHeight');
    if (savedStart !== null) {
      this.startHeight = Number(savedStart);
    } else {
      this.setMeta('indexStartHeight', String(this.startHeight));
    }
    this.indexedHeight = savedIndexed !== null ? Number(savedIndexed) : this.startHeight - 1;
  }

  getMeta(key) {
    const row = this.getMetaStmt.get(key);
    return row ? row.value : null;
  }

  setMeta(key, value) {
    this.setMetaStmt.run(key, String(value));
  }

  getStatus() {
    const chainHeight = this.tipHeight;
    const scannedHeight = this.indexedHeight;
    const synced = chainHeight !== null && scannedHeight >= chainHeight;
    let progress = 0;
    if (synced) progress = 1;
    else if (chainHeight !== null && chainHeight >= this.startHeight) {
      const span = chainHeight - this.startHeight + 1;
      const done = Math.max(0, scannedHeight - this.startHeight + 1);
      progress = Math.max(0, Math.min(1, done / span));
    }
    return {
      available: this.nodeConnected || this.tipHeight !== null,
      syncing: !synced,
      synced,
      nodeConnected: this.nodeConnected,
      chainHeight,
      scannedHeight,
      indexStartHeight: this.startHeight,
      progress,
      error: this.lastError,
      mempoolSize: this.mempool.size,
      updatedAt: Date.now(),
    };
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.loopPromise = this.loop();
  }

  async stop() {
    this.running = false;
    if (this.loopPromise) await this.loopPromise.catch(() => {});
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }

  async loop() {
    while (this.running) {
      let processed = 0;
      try {
        processed = await this.tick();
        this.nodeConnected = true;
        this.lastError = null;
      } catch (error) {
        this.nodeConnected = false;
        this.lastError = error?.message || String(error);
        this.logger.error?.('[indexer]', this.lastError);
        await sleep(3000);
        continue;
      }
      await this.refreshMempool();
      await sleep(processed > 0 ? 5 : this.pollMs);
    }
  }

  // ------------------------------------------------------------------ mempool

  /** Remember a transaction this service just sent, so it shows as pending before the node lists it. */
  addBroadcast(rawHex, txid) {
    if (typeof rawHex !== 'string') return;
    try {
      const clean = rawHex.trim();
      const tx = parseLdogeTx(hexToBytes(clean));
      const id = typeof txid === 'string' && txid ? txid : tx.txid;
      this.mempool.set(id, { txid: id, rawHex: clean, time: nowSec(), tx, graceUntil: Date.now() + MEMPOOL_BROADCAST_GRACE_MS });
    } catch {
      // The node still relays the transaction. Only the pending display is skipped.
    }
  }

  /**
   * Read the node mempool. Called from the loop at most once per ~3 seconds.
   * Pass force=true (tests, operators) to refresh at once.
   */
  async refreshMempool(force = false) {
    if (!this.running || this.mempoolDisabled || !this.db) return;
    const nowMs = Date.now();
    if (!force && nowMs - this.lastMempoolRefresh < MEMPOOL_REFRESH_MS) return;
    this.lastMempoolRefresh = nowMs;

    let txids;
    try {
      txids = await this.rpc.call('getrawmempool');
    } catch (error) {
      if (isMethodUnsupported(error)) {
        this.mempoolDisabled = true;
        this.logger.warn?.('[indexer] getrawmempool is not available; pending transactions are off.');
      } else if (!this.mempoolErrorLogged) {
        this.mempoolErrorLogged = true;
        this.logger.warn?.('[indexer] mempool refresh failed:', error?.message || String(error));
      }
      return;
    }
    this.mempoolErrorLogged = false;
    const list = Array.isArray(txids) ? txids.filter((id) => typeof id === 'string') : [];
    const present = new Set(list);

    // Drop transactions that left the mempool, but keep a just-broadcast one briefly.
    for (const [txid, entry] of this.mempool) {
      if (present.has(txid)) continue;
      if (entry.graceUntil && nowMs < entry.graceUntil) continue;
      this.mempool.delete(txid);
    }

    const now = Math.floor(nowMs / 1000);
    let parsed = 0;
    for (const txid of list) {
      if (parsed >= MEMPOOL_PARSE_LIMIT) break;
      if (this.mempool.has(txid)) continue;
      parsed++;
      let rawHex;
      try {
        rawHex = await this.rpc.call('getrawtransaction', [txid, false]);
      } catch (error) {
        if (isMethodUnsupported(error)) {
          this.mempoolDisabled = true;
          this.mempool.clear();
          this.logger.warn?.('[indexer] getrawtransaction is not available; pending transactions are off.');
          return;
        }
        // The transaction may have been mined or dropped between the two calls. Try again next time.
        continue;
      }
      if (typeof rawHex !== 'string' || !rawHex) continue;
      try {
        const tx = parseLdogeTx(hexToBytes(rawHex.trim()));
        this.mempool.set(txid, { txid, rawHex: rawHex.trim(), time: now, tx });
      } catch {
        // Skip a transaction this indexer cannot parse.
      }
    }
  }

  // ------------------------------------------------------------------ blocks

  async getBlockAtHeight(height) {
    if (this.supportsBlockByNumber) {
      try {
        const block = await this.rpc.call('getblockbynumber', [height, true]);
        if (block && typeof block === 'object' && Array.isArray(block.tx) && typeof block.tx[0] === 'object') return block;
      } catch (error) {
        if (error instanceof CoreRpcError && (error.code === -32601 || /method not found|unknown command/i.test(error.message))) {
          this.supportsBlockByNumber = false;
        } else {
          throw error;
        }
      }
    }
    const hash = await this.rpc.call('getblockhash', [height]);
    const block = await this.rpc.call('getblock', [hash, true]);
    if (!block || !Array.isArray(block.tx) || typeof block.tx[0] !== 'object') {
      throw new Error('The node did not return verbose block data. Enable txindex/verbose getblock support.');
    }
    return block;
  }

  async tick() {
    const tip = Number(await this.rpc.call('getblockcount'));
    if (!Number.isFinite(tip) || tip < 0) throw new Error('The node returned an invalid block height.');
    this.tipHeight = tip;

    if (this.indexedHeight > tip) {
      this.rollbackTo(Math.max(this.startHeight - 1, tip));
    } else if (this.indexedHeight >= this.startHeight) {
      await this.checkReorg();
    }

    let processed = 0;
    let target = this.tipHeight;
    while (this.running && this.indexedHeight < target && processed < this.maxBlocksPerTick) {
      const first = this.indexedHeight + 1;
      const last = Math.min(target, first + PARALLEL_BLOCKS - 1, this.indexedHeight + (this.maxBlocksPerTick - processed));
      const heights = [];
      for (let height = first; height <= last; height++) heights.push(height);
      // Fetch a few blocks at the same time, then apply them in chain order.
      const blocks = await Promise.all(heights.map((height) => this.getBlockAtHeight(height)));
      for (let i = 0; i < blocks.length; i++) {
        const height = heights[i];
        const block = blocks[i];
        if (Number(block.height) !== height) throw new Error(`Node returned block ${block.height} when block ${height} was requested.`);
        this.applyBlock(block);
        this.indexedHeight = height;
        this.setMeta('indexedHeight', String(this.indexedHeight));
        processed++;
        if (processed % 25 === 0) {
          target = Number(await this.rpc.call('getblockcount'));
          this.tipHeight = target;
        }
      }
    }
    return processed;
  }

  async checkReorg() {
    const height = this.indexedHeight;
    const row = this.getBlockStmt.get(height);
    if (!row) return;
    const chainHash = await this.rpc.call('getblockhash', [height]);
    if (chainHash === row.hash) return;

    this.logger.warn?.(`[indexer] reorg at height ${height}; rewinding`);
    let h = height - 1;
    for (; h >= this.startHeight; h--) {
      const stored = this.getBlockStmt.get(h);
      if (!stored) continue;
      const nodeHash = await this.rpc.call('getblockhash', [h]);
      if (nodeHash === stored.hash) break;
    }
    this.rollbackTo(h);
  }

  rollbackTo(height) {
    const rows = this.db.prepare('SELECT height, undo FROM blocks WHERE height > ? ORDER BY height DESC').all(height);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const row of rows) {
        const undo = JSON.parse(row.undo);
        this.deleteHistoryHeightStmt.run(row.height);
        // Restore coins spent by this block first, then delete the coins it created.
        // A coin created and spent in the same block must not survive the rollback.
        for (const spent of undo.spent) {
          this.putUtxoStmt.run(spent.txid, spent.vout, spent.address, spent.value, spent.height, spent.tx_time, spent.coinbase);
        }
        this.deleteUtxosByHeightStmt.run(row.height);
        this.deleteBlockStmt.run(row.height);
      }
      this.indexedHeight = height;
      this.setMeta('indexedHeight', String(height));
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  applyBlock(block) {
    const height = Number(block.height);
    const blockTime = Number(block.time) || Math.floor(Date.now() / 1000);
    const blockHash = String(block.hash);
    const undo = { created: [], spent: [] };

    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (let txIndex = 0; txIndex < block.tx.length; txIndex++) {
        const tx = block.tx[txIndex];
        const txid = String(tx.txid);
        const deltas = new Map();
        const addDelta = (address, amount) => deltas.set(address, (deltas.get(address) ?? 0n) + amount);
        const isCoinbase = txIndex === 0 && Array.isArray(tx.vin) && tx.vin.length === 1 && (tx.vin[0].coinbase !== undefined || (tx.vin[0].txid === undefined && tx.vin[0].vout === undefined));
        // Coinstake outputs (first output empty) also need 500 blocks before spending.
        const isCoinstake =
          txIndex === 1 &&
          Array.isArray(tx.vout) &&
          tx.vout.length > 1 &&
          (() => {
            try {
              return parseCoins(tx.vout[0]?.value ?? 0) === 0n;
            } catch {
              return false;
            }
          })();
        const protectedOutput = isCoinbase || isCoinstake;

        for (const vin of tx.vin ?? []) {
          if (vin.txid === undefined || vin.vout === undefined) continue;
          const spent = this.getUtxoStmt.get(String(vin.txid), Number(vin.vout));
          if (!spent) continue;
          this.deleteUtxoStmt.run(spent.txid, spent.vout);
          undo.spent.push(spent);
          addDelta(spent.address, -BigInt(spent.value));
        }

        for (let outIndex = 0; outIndex < (tx.vout ?? []).length; outIndex++) {
          const out = tx.vout[outIndex];
          const addresses = out?.scriptPubKey?.addresses;
          if (!Array.isArray(addresses) || addresses.length !== 1) continue;
          const address = String(addresses[0]);
          let value;
          try {
            value = parseCoins(out.value);
          } catch {
            continue;
          }
          if (value <= 0n) continue;
          const vout = Number.isInteger(out.n) ? out.n : outIndex;
          const created = { txid, vout, address, value: value.toString(), height, tx_time: blockTime, coinbase: protectedOutput ? 1 : 0 };
          this.putUtxoStmt.run(created.txid, created.vout, created.address, created.value, created.height, created.tx_time, created.coinbase);
          undo.created.push(created);
          addDelta(address, value);
        }

        for (const [address, delta] of deltas) {
          if (delta === 0n) continue;
          this.putHistoryStmt.run(address, txid, height, blockTime, delta.toString());
        }
      }
      this.putBlockStmt.run(height, blockHash, blockTime, JSON.stringify(undo));
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** Return wallet data (confirmed plus pending) from the index. Call only when the index is synced. */
  getAddressesData(addresses, limit = 100) {
    if (!this.db) throw new Error('Index is not open.');
    const tip = this.indexedHeight;
    const utxos = [];
    const historyByTxid = new Map();
    const usedAddresses = [];
    const wanted = new Set(addresses);
    let balanceSat = 0n;
    let spendableSat = 0n;
    let immatureSat = 0n;

    // Work out what the mempool means for the requested addresses.
    const pendingEntries = [];
    const pendingSpent = new Set();
    const pendingUsed = new Set();
    for (const entry of this.mempool.values()) {
      const tx = entry.tx;
      if (!tx) continue;
      const deltas = new Map();
      const addDelta = (address, amount) => deltas.set(address, (deltas.get(address) ?? 0n) + amount);
      for (const output of tx.outputs ?? []) {
        if (output.valueSat <= 0n) continue;
        const address = addressFromP2pkhScript(output.scriptPubKey);
        if (address && wanted.has(address)) addDelta(address, output.valueSat);
      }
      for (const input of tx.inputs ?? []) {
        if (input.txid === '0'.repeat(64)) continue;
        const spent = this.getUtxoStmt.get(input.txid, input.vout);
        if (!spent) continue;
        pendingSpent.add(`${input.txid}:${input.vout}`);
        if (wanted.has(spent.address)) addDelta(spent.address, -BigInt(spent.value));
      }
      let total = 0n;
      for (const delta of deltas.values()) total += delta;
      if (total !== 0n) {
        pendingEntries.push({ txid: entry.txid, time: entry.time, rawHex: entry.rawHex, total });
        for (const address of deltas.keys()) pendingUsed.add(address);
      }
    }

    const selectUtxos = this.db.prepare(
      'SELECT txid, vout, address, value, height, tx_time, coinbase FROM utxos WHERE address = ? ORDER BY height DESC, vout ASC',
    );
    const selectHistory = this.db.prepare(
      'SELECT txid, height, time, delta FROM history WHERE address = ? ORDER BY height DESC LIMIT ?',
    );

    for (const address of addresses) {
      if (this.hasHistoryStmt.get(address) || pendingUsed.has(address)) usedAddresses.push(address);
      for (const row of selectUtxos.all(address)) {
        const valueSat = BigInt(row.value);
        const confirmations = confirmationsAt(tip, row.height);
        const coinbase = Boolean(row.coinbase);
        const mature = confirmations >= (coinbase ? this.maturity : 1);
        const locked = pendingSpent.has(`${row.txid}:${row.vout}`);
        const spendable = mature && !locked;
        balanceSat += valueSat;
        if (!mature) immatureSat += valueSat;
        else if (spendable) spendableSat += valueSat;
        utxos.push({
          txid: row.txid,
          vout: Number(row.vout),
          address: row.address,
          valueSat: valueSat.toString(),
          height: Number(row.height),
          time: Number(row.tx_time),
          confirmations,
          coinbase,
          spendable,
        });
      }
      const historyRows = selectHistory.all(address, Math.max(limit, 100));
      for (const row of historyRows) {
        const existing = historyByTxid.get(row.txid);
        if (existing) {
          existing.deltaSat += BigInt(row.delta);
          if (Number(row.height) > existing.height) {
            existing.height = Number(row.height);
            existing.time = Number(row.time);
          }
        } else {
          historyByTxid.set(row.txid, {
            txid: row.txid,
            height: Number(row.height),
            time: Number(row.time),
            deltaSat: BigInt(row.delta),
          });
        }
      }
    }

    // Add mempool transactions. A confirmed tx wins if the mempool view is behind.
    let pendingDelta = 0n;
    for (const pending of pendingEntries) {
      if (historyByTxid.has(pending.txid)) continue;
      historyByTxid.set(pending.txid, {
        txid: pending.txid,
        height: tip + 1,
        time: pending.time,
        deltaSat: pending.total,
        pending: true,
        rawHex: pending.rawHex,
      });
      pendingDelta += pending.total;
    }
    balanceSat += pendingDelta;

    const txs = Array.from(historyByTxid.values())
      .filter((tx) => tx.deltaSat !== 0n)
      .sort((a, b) => b.height - a.height || b.time - a.time)
      .slice(0, limit)
      .map((tx) => ({
        txid: tx.txid,
        height: tx.height,
        time: tx.time,
        deltaSat: tx.deltaSat.toString(),
        confirmations: tx.pending ? 0 : confirmationsAt(tip, tx.height),
        pending: Boolean(tx.pending),
        ...(tx.pending && tx.rawHex ? { rawHex: tx.rawHex } : {}),
      }));
    utxos.sort((a, b) => b.height - a.height || a.vout - b.vout);
    return { balanceSat: balanceSat.toString(), spendableSat: spendableSat.toString(), immatureSat: immatureSat.toString(), utxos, txs, usedAddresses };
  }
}

function confirmationsAt(tip, height) {
  return Math.max(0, tip - height + 1);
}
