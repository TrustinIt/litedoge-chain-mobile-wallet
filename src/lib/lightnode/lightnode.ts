import { sha256 } from '@noble/hashes/sha2.js';
import { randomBytes } from '@noble/hashes/utils.js';
import type { ChainStatus, ChainUtxo, ChainHistoryTx, PeerConsensus, WalletData } from '../chain';
import { LDOGE, p2pkhScript } from '../litedoge';
import {
  BUILTIN_CHECKPOINT,
  CHECKPOINTS,
  MIN_PEER_PROTOCOL_VERSION,
  MSG_BLOCK,
  MSG_TX,
  type HeaderInfo,
  type ParsedBlock,
  type P2PMessage,
  MessageParser,
  bytesToHex,
  encodeGetData,
  encodeGetHeaders,
  encodePing,
  encodeVersionPayload,
  encodeVerackPayload,
  frameMessage,
  hexToBytes,
  parseBlockPayload,
  parseHeader,
  parseHeadersPayload,
  parseInv,
  parsePing,
  parseRawTx,
  parseRejectPayload,
  parseVersionPayload,
  shortHash,
} from './protocol';
import { formatPeer, normalizePeers, type PeerTarget } from './peers';
import {
  MemoryStateStore,
  outpointKey,
  type LightHistoryEntry,
  type LightPending,
  type LightState,
  type LightUndo,
  type LightUtxo,
  type StartMode,
  type StateStore,
} from './state';
import { defaultTransportFactory, type P2PTransport, type TransportFactory } from './transport';

const ZERO_HASH = '0'.repeat(64);
const HEADERS_BATCH_STOP = 2000; // LiteDoge Core sends at most 2000 headers per getheaders
const TIP_WINDOW = 7;
const UNDO_WINDOW = 128;
const RECENT_HEADERS = 40;
const BLOCK_CHUNK = 64;
const SCAN_SAVE_INTERVAL_MS = 1000;
const PENDING_EXPIRY_SECONDS = 72 * 60 * 60;
const FAILED_KEEP_SECONDS = 7 * 24 * 60 * 60;
const REBROADCAST_SECONDS = 240;
const MAX_ORPHAN_WINDOW = 32;
const VERIFY_INTERVAL_MS = 10 * 60_000;
const MAX_PROBES = 2;
const LOCATOR_CHECKPOINTS = 32;
const MAX_FORK_HEADER_BATCHES = 5000;

export interface LightNodeOptions {
  walletId: string;
  addresses: string[];
  peers: string[];
  /** 'new' = fresh wallet (scan the newest blocks); 'full' = scan from checkpoint; 'tip' = imported wallet, recent blocks only. */
  startMode?: StartMode;
  /** For 'full' mode: first block height to scan (defaults to checkpoint + 1). */
  startHeight?: number | null;
  store?: StateStore;
  transportFactory?: TransportFactory;
  checkpoint?: { height: number; hash: string };
  /** Bundled checkpoints to enforce at exact heights. Defaults to all LiteDoge Core checkpoints. */
  checkpoints?: { height: number; hash: string }[];
  /** Optional diagnostics log hook. */
  onLog?: (scope: string, message: string) => void;
}

interface Waiter {
  resolve: (payload: Uint8Array) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface BlockRequest {
  height: number;
  hash: string;
  prevHash: string;
}

function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomUint64(): bigint {
  const bytes = randomBytes(8);
  let v = 0n;
  for (let i = 0; i < 8; i++) v |= BigInt(bytes[i]) << BigInt(8 * i);
  return v;
}

function peerKey(target: PeerTarget): string {
  return `${target.host.toLowerCase()}:${target.port}`;
}

/**
 * A short-lived peer connection used for chain checks and transaction relay.
 * It has its own transport, parser and message queue, so the primary
 * connection is not touched while it runs.
 */
class ProbeSession {
  private readonly transport: P2PTransport;
  private readonly parser = new MessageParser();
  private readonly queue: P2PMessage[] = [];
  private wake: (() => void) | null = null;
  private failure: Error | null = null;
  private closed = false;

  constructor(factory: TransportFactory, private readonly target: PeerTarget) {
    this.transport = factory(target.host, target.port);
  }

  async open(timeoutMs = 6000): Promise<void> {
    this.transport.onData = (chunk) => {
      if (this.closed) return;
      try {
        for (const message of this.parser.push(chunk)) {
          if (message.command === 'ping') {
            try {
              if (this.transport.isOpen()) this.transport.write(frameMessage('pong', encodePing(parsePing(message.payload))));
            } catch {
              // Ignore a failed pong.
            }
            continue;
          }
          this.queue.push(message);
          this.notify();
        }
      } catch (error) {
        this.failure = error instanceof Error ? error : new Error(String(error));
        this.notify();
      }
    };
    this.transport.onError = (message) => {
      this.failure = new Error(message || 'Peer connection error.');
      this.notify();
    };
    this.transport.onClose = () => {
      this.failure = new Error('The peer closed the connection.');
      this.notify();
    };
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error(`${formatPeer(this.target)} did not answer in time.`));
      }, timeoutMs);
      this.transport.connect(this.target.host, this.target.port).then(
        () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve();
        },
        (error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(new Error(`${formatPeer(this.target)}: ${errorMessage(error)}`));
        },
      );
    });
  }

  private notify(): void {
    const wake = this.wake;
    this.wake = null;
    wake?.();
  }

  send(command: string, payload: Uint8Array): void {
    this.transport.write(frameMessage(command, payload));
  }

  async next(command: string, timeoutMs: number): Promise<Uint8Array> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const index = this.queue.findIndex((message) => message.command === command);
      if (index >= 0) return this.queue.splice(index, 1)[0].payload;
      if (this.failure) throw this.failure;
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`The peer did not answer "${command}" in time.`);
      await new Promise<void>((resolve) => {
        let timer: ReturnType<typeof setTimeout> | null = null;
        const wake = () => {
          if (timer) clearTimeout(timer);
          resolve();
        };
        timer = setTimeout(() => {
          if (this.wake === wake) this.wake = null;
          resolve();
        }, Math.min(remaining, 500));
        this.wake = wake;
      });
    }
  }

  async handshake(startHeight: number): Promise<number> {
    const nonce = randomUint64();
    this.send('version', encodeVersionPayload({ startHeight: Math.min(startHeight, 2_000_000_000), nonce }));
    const version = parseVersionPayload(await this.next('version', 8000));
    if (version.version < MIN_PEER_PROTOCOL_VERSION) throw new Error(`Peer protocol ${version.version} is too old.`);
    if (version.nonce === nonce) throw new Error('Connected to this device itself.');
    this.send('verack', encodeVerackPayload());
    await this.next('verack', 8000);
    return Math.max(0, version.startHeight);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.transport.onData = undefined;
    this.transport.onError = undefined;
    this.transport.onClose = undefined;
    try {
      this.transport.close();
    } catch {
      // Ignore close errors.
    }
  }
}

/** Stable storage key for a wallet's light-node state. It uses only the first address, so adding more addresses later does not reset saved state. */
export function makeWalletId(addresses: string[]): string {
  const first = addresses[0] ?? '';
  return bytesToHex(sha256(new TextEncoder().encode(`litedoge-pocket-lightnode-v1:${first}`)));
}

/**
 * In-app LiteDoge light node.
 *
 * It connects to LiteDoge P2P peers, syncs headers from a built-in checkpoint,
 * checks block merkle roots, and scans blocks locally for the wallet's
 * addresses. It keeps UTXO and history state in IndexedDB. Signing stays in the
 * wallet layer; this class only sees addresses, scripts and raw transactions.
 *
 * Trust note: headers must link back to the built-in checkpoint, which pins the
 * chain up to that height. Blocks after version 6 are proof-of-stake blocks.
 * LiteDoge Core does not check a proof-of-work target on them, and a light
 * client cannot check the stake kernel without the full chain. So this node
 * trusts the one connected peer for blocks after the checkpoint. It still
 * checks every block hash, merkle root and previous-block link, and it refuses
 * any branch that does not extend the chain to a greater height.
 */
export class LiteDogeLightNode {
  readonly walletId: string;
  peers: PeerTarget[];

  private readonly addresses: string[];
  private readonly scriptToAddress = new Map<string, string>();
  private readonly store: StateStore;
  private readonly transportFactory: TransportFactory;
  private readonly defaultAnchor: { height: number; hash: string };
  /** Anchor of the loaded chain: the newest built-in checkpoint, or the saved state's own anchor. */
  private anchor: { height: number; hash: string };
  private readonly initialStartMode: StartMode;
  private readonly startHeightOverride: number | null;
  private readonly checkpointByHeight = new Map<number, string>();
  private readonly onLog?: (scope: string, message: string) => void;
  private readonly listeners = new Set<(status: ChainStatus) => void>();

  private state!: LightState;
  private utxoMap = new Map<string, LightUtxo>();
  private historyMap = new Map<string, LightHistoryEntry>();
  private initialized = false;

  private running = false;
  private loopPromise: Promise<void> | null = null;
  private peerIndex = 0;
  private activePeer: PeerTarget | null = null;
  private readonly consensus = { checked: 0, agree: 0, disagree: 0, unknown: 0 };
  private consensusPrimaryKey = '';
  private lastVerifyAt = 0;
  private verifyInFlight = false;
  private verifyAgain = false;
  private verifyCursor = 0;
  private relayCursor = 0;
  private lastLoggedSyncHeight = -1;
  private transport: P2PTransport | null = null;
  private parser: MessageParser | null = null;
  private peerConnected = false;
  private peerBestHeight = 0;
  private everSynced = false;
  private lastError: string | null = null;
  private statusNote: string | null = null;
  private lastEmitAt = 0;

  private readonly waiters = new Map<string, Waiter>();
  private readonly earlyMessages = new Map<string, Uint8Array[]>();
  private readonly blockWaiters = new Map<string, Waiter>();

  private wakeResolve: (() => void) | null = null;
  private wakePending = false;
  private peerListChanged = false;
  private lastConsistentJson: string | null = null;
  private saveChain: Promise<void> = Promise.resolve();

  constructor(options: LightNodeOptions) {
    this.walletId = options.walletId;
    this.addresses = options.addresses.slice();
    for (const address of this.addresses) this.scriptToAddress.set(bytesToHex(p2pkhScript(address)), address);
    this.peers = normalizePeers(options.peers);
    this.store = options.store ?? new MemoryStateStore();
    this.transportFactory = options.transportFactory ?? defaultTransportFactory();
    this.defaultAnchor = options.checkpoint
      ? { height: Math.max(0, Math.floor(options.checkpoint.height)), hash: options.checkpoint.hash }
      : { height: BUILTIN_CHECKPOINT.height, hash: BUILTIN_CHECKPOINT.hash };
    this.anchor = { ...this.defaultAnchor };
    this.initialStartMode = options.startMode ?? 'full';
    this.startHeightOverride = options.startHeight ?? null;
    // A custom anchor (used by tests and private chains) brings its own checkpoint list.
    const bundled = options.checkpoints ?? (options.checkpoint ? [options.checkpoint] : CHECKPOINTS);
    for (const checkpoint of bundled) {
      if (checkpoint && Number.isFinite(checkpoint.height) && typeof checkpoint.hash === 'string') {
        this.checkpointByHeight.set(Math.floor(checkpoint.height), checkpoint.hash);
      }
    }
    this.onLog = options.onLog;
  }

  // ---------------------------------------------------------------- lifecycle

  async init(): Promise<void> {
    if (this.initialized) return;
    const loaded = await this.store.load(this.walletId);
    this.state = this.adoptLoadedState(loaded);
    this.rebuildMaps();
    if (this.repairResumeState()) await this.persist();
    this.everSynced = false;
    this.initialized = true;
  }

  start(): void {
    if (this.running) return;
    if (!this.initialized) throw new Error('Call init() before start().');
    this.running = true;
    this.loopPromise = this.runLoop().catch((error) => {
      this.lastError = errorMessage(error);
      this.emit(0);
    });
  }

  async stop(): Promise<void> {
    if (!this.running) {
      this.disconnect();
      return;
    }
    this.running = false;
    this.wake();
    this.disconnect();
    await this.loopPromise?.catch(() => {});
    this.loopPromise = null;
    await this.saveChain.catch(() => {});
    this.emit(0);
  }

  /**
   * Replace the peer list while the node runs (for example after "Load from explorer").
   * The connection and the synced state stay. Peers that are new to the list are used first:
   * a connection attempt in progress is dropped, and the next chain check asks them first.
   */
  setPeers(peers: string[]): void {
    const next = normalizePeers(peers);
    const same = next.length === this.peers.length && next.every((peer, i) => peerKey(peer) === peerKey(this.peers[i]));
    if (same) return;
    const known = new Set(this.peers.map(peerKey));
    const firstAdded = next.findIndex((peer) => !known.has(peerKey(peer)));
    this.peers = next;
    if (!this.running) return;
    this.lastVerifyAt = 0;
    if (this.activePeer && !next.some((peer) => peerKey(peer) === peerKey(this.activePeer!))) {
      // The connected peer is no longer in the list.
      if (firstAdded >= 0) this.peerIndex = firstAdded;
      this.peerListChanged = true;
      this.failConnection(new Error('The connected peer was removed from the peer list. Trying another peer.'));
      return;
    }
    if (firstAdded < 0) return;
    // Point the next connection attempt, chain check and transaction relay at the added peers.
    // The saved list in Settings keeps its order.
    this.peerIndex = firstAdded;
    this.verifyCursor = firstAdded;
    this.relayCursor = firstAdded;
    if (this.verifyInFlight) this.verifyAgain = true;
    this.wake();
    if (!this.peerConnected) {
      this.peerListChanged = true;
      // Stop an attempt to an old peer now, so an added peer is tried at once.
      if (this.transport) this.disconnect();
    }
  }

  subscribe(listener: (status: ChainStatus) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Erase synced light-node data for this wallet. */
  async resetState(): Promise<void> {
    this.anchor = { ...this.defaultAnchor };
    this.resetToFresh();
    this.lastConsistentJson = null;
    await this.store.remove(this.walletId);
    this.emit(0);
  }

  // ------------------------------------------------------------------- status

  getStatus(): ChainStatus {
    const synced = this.isSynced();
    const chainHeight = Math.max(this.peerBestHeight, this.state.headerHeight);
    const scannedHeight = this.state.scanStartHeight === null ? this.state.anchorHeight : Math.min(this.state.scanHeight, this.state.headerHeight);
    let progress = 1;
    if (!synced) {
      const target = Math.max(chainHeight, this.state.anchorHeight + 1);
      // Count both header download and block scan work. Header batches are much larger than
      // block batches, so header progress alone would show almost 100% during a full scan.
      const headerSpan = target - this.state.anchorHeight;
      const headerDone = Math.max(0, Math.min(headerSpan, this.state.headerHeight - this.state.anchorHeight));
      const scanStart = this.state.scanStartHeight ?? this.state.anchorHeight + 1;
      const scanSpan = Math.max(0, target - scanStart + 1);
      const scanDone =
        this.state.scanStartHeight === null
          ? 0
          : Math.max(0, Math.min(scanSpan, this.state.scanHeight - this.state.scanStartHeight + 1));
      const span = headerSpan + scanSpan;
      progress = span > 0 ? Math.max(0, Math.min(1, (headerDone + scanDone) / span)) : 0;
      // Until the first complete sync, reserve 100% for a finished scan.
      if (progress >= 1) progress = 0.99;
      if (!this.peerConnected && !this.everSynced) progress = 0;
    }
    let message: string | null = null;
    if (!this.peerConnected) {
      message = this.lastError || this.statusNote || 'Connecting to a LiteDoge peer…';
    } else if (this.state.scanStartHeight === null) {
      message = 'Finding the current chain tip from the built-in checkpoint. The first sync can take a few minutes.';
    } else if (this.state.verifyHeaderHash) {
      message = 'Checking the new headers against the saved blocks…';
    } else if (this.state.scanHeight < this.state.headerHeight) {
      message = 'Scanning blocks for your addresses…';
    } else if (!synced) {
      message = 'Finishing sync…';
    }
    return {
      kind: 'lightnode',
      demo: false,
      available: true,
      syncing: !synced,
      synced,
      nodeConnected: this.peerConnected,
      chainHeight,
      scannedHeight,
      progress,
      connectedPeers: this.peerConnected ? 1 : 0,
      totalPeers: this.peers.length,
      peersChecked: this.consensus.checked,
      peersAgree: this.consensus.agree,
      peersDisagree: this.consensus.disagree,
      consensus: this.consensusLabel(),
      pendingCount: this.livePending().length,
      backend: 'lightnode',
      message,
      error: !this.peerConnected && this.lastError ? this.lastError : null,
      updatedAt: Date.now(),
    };
  }

  private isSynced(): boolean {
    return (
      this.everSynced &&
      !this.state.verifyHeaderHash &&
      this.state.scanStartHeight !== null &&
      this.state.scanHeight >= this.state.headerHeight
    );
  }

  private consensusLabel(): PeerConsensus {
    const { agree, disagree } = this.consensus;
    if (agree > 0 && disagree === 0) return 'agree';
    if (agree > 0 && disagree > 0) return 'split';
    if (agree === 0 && disagree > 0) return 'disagree';
    return 'unknown';
  }

  private emit(minIntervalMs = 150): void {
    const now = Date.now();
    if (minIntervalMs > 0 && now - this.lastEmitAt < minIntervalMs) return;
    this.lastEmitAt = now;
    const status = this.getStatus();
    for (const listener of this.listeners) {
      try {
        listener(status);
      } catch {
        // Listener errors must not stop the node.
      }
    }
  }

  // ------------------------------------------------------------------- wallet

  async getWalletData(_addresses?: string[], limit = 100): Promise<WalletData> {
    const tip = this.state.headerHeight;
    const synced = this.isSynced();
    if (!synced) {
      return {
        synced: false,
        balanceSat: 0n,
        spendableSat: 0n,
        immatureSat: 0n,
        utxos: [],
        txs: [],
        chainHeight: Math.max(this.peerBestHeight, tip),
        scannedHeight: this.state.scanStartHeight === null ? this.state.anchorHeight : Math.min(this.state.scanHeight, tip),
      };
    }

    const pending = this.livePending();
    const failed = this.failedPending();
    const pendingSpent = new Set<string>();
    for (const p of pending) for (const input of p.inputs) pendingSpent.add(outpointKey(input.txid, input.vout));

    let confirmedBalance = 0n;
    let spendableSat = 0n;
    let immatureSat = 0n;
    const utxos: ChainUtxo[] = [];
    for (const u of this.utxoMap.values()) {
      const valueSat = BigInt(u.valueSat);
      const confirmations = Math.max(0, tip - u.height + 1);
      const required = u.protectedOutput ? LDOGE.coinbaseMaturity : 1;
      const mature = confirmations >= required;
      const locked = pendingSpent.has(outpointKey(u.txid, u.vout));
      confirmedBalance += valueSat;
      if (!mature) immatureSat += valueSat;
      else if (!locked) spendableSat += valueSat;
      utxos.push({
        txid: u.txid,
        vout: u.vout,
        address: u.address,
        valueSat,
        height: u.height,
        time: u.time,
        confirmations,
        coinbase: u.protectedOutput,
        spendable: mature && !locked,
        pending: false,
      });
    }
    // Pending change is not spendable until it confirms.
    let pendingDelta = 0n;
    for (const p of pending) pendingDelta += BigInt(p.deltaSat);
    utxos.sort((a, b) => b.height - a.height || a.vout - b.vout);

    const confirmedTxs: ChainHistoryTx[] = Array.from(this.historyMap.values())
      .map((h) => ({
        txid: h.txid,
        height: h.height,
        time: h.time,
        deltaSat: BigInt(h.deltaSat),
        confirmations: Math.max(0, tip - h.height + 1),
        pending: false,
      }))
      .sort((a, b) => b.height - a.height || b.time - a.time);

    const pendingTxs: ChainHistoryTx[] = pending
      .slice()
      .sort((a, b) => b.submittedAt - a.submittedAt)
      .map((p) => ({
        txid: p.txid,
        height: tip + 1,
        time: p.submittedAt,
        deltaSat: BigInt(p.deltaSat),
        confirmations: 0,
        pending: true,
        feeSat: BigInt(p.feeSat),
        rawHex: p.rawHex,
      }));

    const failedTxs: ChainHistoryTx[] = failed
      .slice()
      .sort((a, b) => (b.failedAt ?? b.submittedAt) - (a.failedAt ?? a.submittedAt))
      .map((p) => ({
        txid: p.txid,
        height: tip + 1,
        time: p.failedAt ?? p.submittedAt,
        deltaSat: BigInt(p.deltaSat),
        confirmations: 0,
        pending: false,
        failed: true,
        rejectReason: p.rejectReason || 'Expired after 72 hours. The payment was not confirmed.',
        feeSat: BigInt(p.feeSat),
        rawHex: p.rawHex,
      }));

    return {
      synced: true,
      balanceSat: confirmedBalance + pendingDelta,
      spendableSat,
      immatureSat,
      utxos,
      txs: [...pendingTxs, ...failedTxs, ...confirmedTxs].slice(0, limit),
      chainHeight: tip,
      scannedHeight: Math.min(this.state.scanHeight, tip),
      usedAddresses: (this.state.usedAddresses ?? []).slice(),
    };
  }

  async broadcast(rawHex: string): Promise<{ txid: string }> {
    if (!this.peerConnected || !this.transport) {
      throw new Error('Not connected to a LiteDoge peer yet. Wait for the light node to connect, then try again.');
    }
    const raw = hexToBytes(rawHex.trim());
    const tx = parseRawTx(raw);
    const inputs = tx.inputs.filter((i) => i.txid !== ZERO_HASH).map((i) => ({ txid: i.txid, vout: i.vout }));
    if (!inputs.length) throw new Error('This payment has no spendable inputs.');

    // Only spend coins this wallet knows, and never double-spend a coin locked by another pending payment.
    const seenInputs = new Set<string>();
    let inputSum = 0n;
    const tip = this.state.headerHeight;
    for (const input of inputs) {
      const key = outpointKey(input.txid, input.vout);
      if (seenInputs.has(key)) throw new Error('This payment uses the same coin twice.');
      seenInputs.add(key);
      const utxo = this.utxoMap.get(key);
      if (!utxo) throw new Error('This payment uses coins that are not in your wallet or are already spent. Refresh and try again.');
      const confirmations = Math.max(0, tip - utxo.height + 1);
      if (confirmations < (utxo.protectedOutput ? LDOGE.coinbaseMaturity : 1)) {
        throw new Error('These coins are not mature yet. Wait for more confirmations.');
      }
      inputSum += BigInt(utxo.valueSat);
    }

    // A payment that spends exactly the same coins as one live pending payment replaces it.
    const lockedByOthers = new Set<string>();
    let replace: LightPending | null = null;
    for (const other of this.livePending()) {
      if (other.txid === tx.txid) continue;
      const keys = other.inputs.map((i) => outpointKey(i.txid, i.vout));
      const sameSet = keys.length === seenInputs.size && keys.every((k) => seenInputs.has(k));
      if (sameSet) {
        if (!replace) replace = other;
        continue;
      }
      for (const key of keys) lockedByOthers.add(key);
    }
    for (const key of seenInputs) {
      if (lockedByOthers.has(key)) throw new Error('These coins are already used by a pending payment. Wait for it to confirm.');
    }

    let walletOutputSum = 0n;
    let totalOut = 0n;
    for (const out of tx.outputs) {
      totalOut += out.valueSat;
      if (this.scriptToAddress.has(bytesToHex(out.script))) walletOutputSum += out.valueSat;
    }
    if (totalOut > inputSum) throw new Error('The payment outputs are larger than its inputs.');
    const feeSat = inputSum - totalOut;
    const pending: LightPending = {
      txid: tx.txid,
      rawHex: rawHex.trim().toLowerCase(),
      submittedAt: nowSec(),
      lastSentAt: nowSec(),
      inputs,
      deltaSat: (walletOutputSum - inputSum).toString(),
      feeSat: feeSat.toString(),
      status: 'pending',
    };
    // Send first: if the peer socket fails, do not record a pending transaction.
    this.send('tx', raw);
    if (replace) this.log('broadcast', `Payment ${shortHash(replace.txid)} replaced by ${shortHash(tx.txid)}.`);
    this.state.pending = [...this.state.pending.filter((p) => p.txid !== tx.txid && p !== replace), pending].slice(-20);
    await this.persist();
    this.log('broadcast', `Payment ${shortHash(tx.txid)} sent to ${this.activePeer ? formatPeer(this.activePeer) : 'the connected peer'}.`);
    this.emit(0);
    await this.relayTransaction(raw, tx.txid);
    return { txid: tx.txid };
  }

  /** Remove a pending or failed payment from the wallet's local list. Coins of a live pending payment become spendable again. */
  async dismissPending(txid: string): Promise<void> {
    const before = this.state.pending.length;
    this.state.pending = this.state.pending.filter((p) => p.txid !== txid);
    if (this.state.pending.length === before) return;
    this.log('pending', `Removed payment ${shortHash(txid)} from the list.`);
    await this.persist();
    this.emit(0);
  }

  // ------------------------------------------------------------------ looping

  private async runLoop(): Promise<void> {
    let backoff = 1500;
    while (this.running) {
      try {
        if (!this.peerConnected) await this.connectAnyPeer();
        await this.syncOnce();
        backoff = 1500;
        await this.waitForWake(20_000);
      } catch (error) {
        if (!this.running) break;
        const message = errorMessage(error);
        this.lastError = message;
        this.statusNote = message;
        this.disconnect();
        await this.restoreConsistentState();
        this.emit(0);
        await this.interruptibleSleep(backoff);
        backoff = Math.min(15_000, Math.round(backoff * 1.6));
      }
    }
    this.disconnect();
    this.statusNote = null;
    this.emit(0);
  }

  private async interruptibleSleep(ms: number): Promise<void> {
    const end = Date.now() + ms;
    while (this.running && Date.now() < end && !this.peerListChanged) await sleep(Math.min(250, end - Date.now()));
    this.peerListChanged = false;
  }

  private wake(): void {
    this.wakePending = true;
    const resolve = this.wakeResolve;
    this.wakeResolve = null;
    resolve?.();
  }

  private waitForWake(ms: number): Promise<void> {
    if (this.wakePending) {
      this.wakePending = false;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        if (this.wakeResolve === onWake) this.wakeResolve = null;
        resolve();
      }, ms);
      const onWake = () => {
        clearTimeout(timer);
        this.wakePending = false;
        resolve();
      };
      this.wakeResolve = onWake;
    });
  }

  // --------------------------------------------------------------- connection

  private async connectAnyPeer(): Promise<void> {
    if (!this.peers.length) {
      throw new Error('No peer addresses are configured. Add a LiteDoge peer in Settings.');
    }
    let lastError = 'No peer answered.';
    this.peerListChanged = false;
    for (let attempt = 0; attempt < this.peers.length && this.running; attempt++) {
      const target = this.peers[this.peerIndex % this.peers.length];
      this.peerIndex = (this.peerIndex + 1) % this.peers.length;
      this.log('peer', `Trying ${formatPeer(target)}…`);
      try {
        await this.connectPeer(target);
        return;
      } catch (error) {
        lastError = errorMessage(error);
        this.log('peer', `Could not use ${formatPeer(target)}: ${lastError}`);
        this.disconnect();
        if (!this.running) break;
        await this.interruptibleSleep(200);
      }
    }
    throw new Error(`Could not connect to a LiteDoge peer. ${lastError}`);
  }

  private async connectPeer(target: PeerTarget): Promise<void> {
    this.disconnect();
    this.earlyMessages.clear();
    this.lastError = null;
    this.statusNote = `Connecting to ${formatPeer(target)}…`;
    this.emit(0);

    const transport = this.transportFactory(target.host, target.port);
    this.transport = transport;
    this.attachTransport(transport);

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error(`${formatPeer(target)} did not answer in time.`));
      }, 10_000);
      transport.connect(target.host, target.port).then(
        () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve();
        },
        (error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(new Error(`${formatPeer(target)}: ${errorMessage(error)}`));
        },
      );
    });
    if (this.transport !== transport) throw new Error('The connection closed during the handshake.');

    const nonce = randomUint64();
    const versionPromise = this.waitFor('version', 12_000);
    try {
      this.send('version', encodeVersionPayload({ startHeight: Math.min(this.state.headerHeight, 2_000_000_000), nonce }));
    } catch (error) {
      this.cancelWaiter('version', errorMessage(error));
      throw error;
    }
    const versionPayload = await versionPromise;
    if (this.transport !== transport) throw new Error('The connection closed during the handshake.');
    const version = parseVersionPayload(versionPayload);
    if (version.version < MIN_PEER_PROTOCOL_VERSION) throw new Error(`Peer protocol ${version.version} is too old.`);
    if (version.nonce === nonce) throw new Error('Connected to this device itself. Trying another peer.');

    const verackPromise = this.waitFor('verack', 12_000);
    try {
      this.send('verack', encodeVerackPayload());
    } catch (error) {
      this.cancelWaiter('verack', errorMessage(error));
      throw error;
    }
    await verackPromise;
    if (this.transport !== transport) throw new Error('The connection closed during the handshake.');
    // A peer below the anchor cannot serve headers from it (it does not have that block).
    if (version.startHeight >= 0 && version.startHeight < this.anchor.height) {
      throw new Error(`Peer is at block ${version.startHeight}, below the built-in checkpoint at block ${this.anchor.height}. Trying another peer.`);
    }

    this.activePeer = target;
    this.peerConnected = true;
    this.peerBestHeight = Math.max(0, version.startHeight);
    this.statusNote = null;
    this.lastError = null;
    // A new primary connection starts a fresh chain check.
    this.consensus.checked = 0;
    this.consensus.agree = 0;
    this.consensus.disagree = 0;
    this.consensus.unknown = 0;
    this.consensusPrimaryKey = peerKey(target);
    this.lastVerifyAt = 0;
    this.log('peer', `Connected to ${formatPeer(target)} at height ${Math.max(0, version.startHeight)}.`);
    this.emit(0);
  }

  private attachTransport(transport: P2PTransport): void {
    this.parser = new MessageParser();
    transport.onData = (chunk) => {
      if (transport !== this.transport) return;
      try {
        const messages = this.parser!.push(chunk);
        for (const message of messages) this.handleMessage(message);
      } catch (error) {
        this.failConnection(new Error(errorMessage(error)));
      }
    };
    transport.onError = (message) => {
      if (transport === this.transport) this.failConnection(new Error(message || 'Peer connection error.'));
    };
    transport.onClose = () => {
      if (transport === this.transport) this.failConnection(new Error('The peer closed the connection.'));
    };
  }

  private failConnection(error: Error): void {
    const wasConnected = this.peerConnected || this.transport !== null;
    this.lastError = errorMessage(error);
    this.statusNote = null;
    this.disconnect();
    this.wake();
    if (wasConnected) this.emit(0);
  }

  private disconnect(): void {
    const transport = this.transport;
    this.transport = null;
    this.peerConnected = false;
    this.activePeer = null;
    // A disconnected primary has no current chain-check result.
    this.consensus.checked = 0;
    this.consensus.agree = 0;
    this.consensus.disagree = 0;
    this.consensus.unknown = 0;
    if (transport) {
      transport.onData = undefined;
      transport.onError = undefined;
      transport.onClose = undefined;
      try {
        transport.close();
      } catch {
        // Ignore close errors.
      }
    }
    this.parser?.reset();
    const error = new Error('Disconnected from peer.');
    this.rejectAllWaiters(error);
    this.earlyMessages.clear();
  }

  private rejectAllWaiters(error: Error): void {
    for (const waiter of this.waiters.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.waiters.clear();
    for (const waiter of this.blockWaiters.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.blockWaiters.clear();
  }

  private send(command: string, payload: Uint8Array): void {
    if (!this.transport || !this.transport.isOpen()) throw new Error('Peer connection is not open.');
    this.transport.write(frameMessage(command, payload));
  }

  // ----------------------------------------------------------- message routing

  private waitFor(command: string, timeoutMs: number): Promise<Uint8Array> {
    const early = this.earlyMessages.get(command);
    if (early && early.length) {
      const payload = early.shift()!;
      if (!early.length) this.earlyMessages.delete(command);
      return Promise.resolve(payload);
    }
    return new Promise<Uint8Array>((resolve, reject) => {
      const previous = this.waiters.get(command);
      if (previous) {
        clearTimeout(previous.timer);
        previous.reject(new Error('Request replaced.'));
      }
      const timer = setTimeout(() => {
        const current = this.waiters.get(command);
        if (current && current.timer === timer) {
          this.waiters.delete(command);
          reject(new Error(`The peer did not answer "${command}" in time.`));
        }
      }, timeoutMs);
      this.waiters.set(command, { resolve, reject, timer });
    });
  }

  private cancelWaiter(command: string, message: string): void {
    const waiter = this.waiters.get(command);
    if (waiter) {
      clearTimeout(waiter.timer);
      this.waiters.delete(command);
      waiter.reject(new Error(message));
    }
  }

  private bufferEarly(command: string, payload: Uint8Array): void {
    const list = this.earlyMessages.get(command) ?? [];
    if (list.length < 4) list.push(payload);
    this.earlyMessages.set(command, list);
  }

  private resolveWaiter(command: string, payload: Uint8Array): void {
    const waiter = this.waiters.get(command);
    if (waiter) {
      clearTimeout(waiter.timer);
      this.waiters.delete(command);
      waiter.resolve(payload);
    } else if (command === 'version' || command === 'verack') {
      this.bufferEarly(command, payload);
    }
  }

  private handleMessage(message: P2PMessage): void {
    switch (message.command) {
      case 'version':
        this.resolveWaiter('version', message.payload);
        break;
      case 'verack':
        this.resolveWaiter('verack', message.payload);
        break;
      case 'ping': {
        try {
          const nonce = parsePing(message.payload);
          if (this.peerConnected) this.send('pong', encodePing(nonce));
        } catch {
          // Ignore a malformed ping.
        }
        break;
      }
      case 'headers':
        this.resolveWaiter('headers', message.payload);
        break;
      case 'block': {
        if (message.payload.length < 80) {
          this.failConnection(new Error('The peer sent a truncated block.'));
          break;
        }
        const payload = message.payload;
        parseHeader(payload.slice(0, 80))
          .then((header) => {
            const waiter = this.blockWaiters.get(header.hash);
            if (waiter) {
              clearTimeout(waiter.timer);
              this.blockWaiters.delete(header.hash);
              waiter.resolve(payload);
            }
          })
          .catch((error) => this.failConnection(new Error(errorMessage(error))));
        break;
      }
      case 'notfound': {
        try {
          for (const inv of parseInv(message.payload)) {
            const waiter = this.blockWaiters.get(inv.hash);
            if (waiter) {
              clearTimeout(waiter.timer);
              this.blockWaiters.delete(inv.hash);
              waiter.reject(new Error('The peer does not have a requested block.'));
            }
          }
        } catch {
          // Ignore.
        }
        break;
      }
      case 'inv': {
        try {
          const items = parseInv(message.payload);
          const hasBlock = items.some((i) => i.type === MSG_BLOCK);
          const hasPendingTx = items.some((i) => i.type === MSG_TX && this.livePending().some((p) => p.txid === i.hash));
          if (hasBlock || hasPendingTx) this.wake();
        } catch {
          // Ignore malformed inventory.
        }
        break;
      }
      case 'reject': {
        try {
          const info = parseRejectPayload(message.payload);
          if (info.message !== 'tx') break;
          const live = this.livePending();
          let target = info.data ? live.find((p) => p.txid === info.data) : undefined;
          if (!target) target = live.slice().sort((a, b) => b.submittedAt - a.submittedAt)[0];
          if (!target) break;
          target.status = 'failed';
          target.rejectReason = info.reason.trim() || 'The peer rejected this payment.';
          target.failedAt = nowSec();
          this.log('pending', `Peer rejected payment ${shortHash(target.txid)}: ${target.rejectReason}`);
          void this.persist();
          this.emit(0);
        } catch {
          // Ignore a malformed reject message.
        }
        break;
      }
      default:
        // tx, addr, getdata, getblocks, getheaders, alert and others need no action.
        break;
    }
  }

  // -------------------------------------------------------------- header sync

  private buildLocator(): string[] {
    const locator: string[] = [];
    const seen = new Set<string>();
    const add = (hash: string) => {
      if (!hash || seen.has(hash)) return;
      seen.add(hash);
      locator.push(hash);
    };
    const tip = this.state.headerHeight;
    const recentFloor = tip - MAX_ORPHAN_WINDOW - 2;
    add(this.state.headerHash);
    const recent = this.state.recentHeaders.slice().sort((a, b) => b.height - a.height);
    for (const entry of recent) {
      if (entry.height > tip) continue;
      if (entry.height < recentFloor) continue;
      add(entry.hash);
    }
    // Bundled checkpoints below the recent window let a peer on a longer branch start
    // near the fork point instead of far below it.
    const checkpoints = Array.from(this.checkpointByHeight.entries()).sort((a, b) => b[0] - a[0]);
    let checkpointCount = 0;
    for (const [height, hash] of checkpoints) {
      if (checkpointCount >= LOCATOR_CHECKPOINTS) break;
      if (height >= recentFloor) continue;
      if (height < this.anchor.height) continue;
      add(hash);
      checkpointCount++;
    }
    add(this.anchor.hash);
    return locator;
  }

  private async requestHeadersFrom(locator: string[]): Promise<HeaderInfo[]> {
    const waiter = this.waitFor('headers', 45_000);
    try {
      this.send('getheaders', encodeGetHeaders(locator));
    } catch (error) {
      this.cancelWaiter('headers', errorMessage(error));
      throw error;
    }
    const payload = await waiter;
    return parseHeadersPayload(payload);
  }

  private requestHeaders(): Promise<HeaderInfo[]> {
    return this.requestHeadersFrom(this.buildLocator());
  }

  private async syncOnce(): Promise<void> {
    if (!this.peerConnected) throw new Error('Not connected to a peer.');
    let batches = 0;
    while (this.running) {
      if (!this.peerConnected) throw new Error('Not connected to a peer.');
      const headers = await this.requestHeaders();
      if (headers.length === 0) {
        if (this.state.verifyHeaderHash) {
          // Still checking an older saved scan: this peer has no headers above the checked ones.
          throw new Error(`The peer has no headers above block ${this.state.headerHeight}, below the saved header tip ${this.state.verifyHeaderHeight}. Trying another peer.`);
        }
        // A peer on another chain knows none of our locator hashes and sends an empty headers
        // message. Do not take that as "at the tip" while the peer reports a higher block.
        if (this.peerBestHeight > this.state.headerHeight) {
          throw new Error(`The peer reports block ${this.peerBestHeight} but sent no headers after block ${this.state.headerHeight}. Trying another peer.`);
        }
        await this.finishAtTip(new Map());
        return;
      }
      const batchHashes = await this.applyHeaders(headers);
      if (batchHashes === null) {
        // The new headers matched the saved blocks. The tip is back at the last scanned block, so
        // fetch the headers above it again and continue the scan.
        await this.persist();
        this.statusNote = null;
        this.emit();
        batches++;
        if (batches > 200_000) throw new Error('The peer sent an unreasonable number of headers.');
        continue;
      }
      // A peer that sends small batches is not at its tip while it reports more blocks than we have.
      const reachedTip = headers.length < HEADERS_BATCH_STOP && this.state.headerHeight >= this.peerBestHeight;
      if (reachedTip) {
        if (this.state.verifyHeaderHash) {
          throw new Error(`The peer is at block ${this.state.headerHeight}, below the saved header tip ${this.state.verifyHeaderHeight}. Trying another peer.`);
        }
        await this.finishAtTip(batchHashes);
        return;
      }
      // Full scan: scan this batch before asking for the next headers.
      await this.scanToTip(batchHashes);
      await this.persist();
      this.peerBestHeight = Math.max(this.peerBestHeight, this.state.headerHeight);
      this.statusNote = null;
      this.emit();
      batches++;
      if (batches > 200_000) throw new Error('The peer sent an unreasonable number of headers.');
    }
  }

  /** Check block links and bundled checkpoints; return the height of the last header. */
  private verifyHeaderBatch(headers: HeaderInfo[], baseHeight: number, baseHash: string): number {
    let prevHash = baseHash;
    let height = baseHeight;
    for (const header of headers) {
      if (header.prevHash !== prevHash) throw new Error('Peer sent a broken header chain.');
      height++;
      if (height > 100_000_000) throw new Error('Peer sent an invalid block height.');
      const expected = this.checkpointByHeight.get(height);
      if (expected && expected !== header.hash) {
        throw new Error('Peer headers do not match the built-in checkpoint. Trying another peer.');
      }
      prevHash = header.hash;
    }
    return height;
  }

  /**
   * A peer on another branch can start at a checkpoint far below our tip, so its first
   * 2000-header batch may end below our tip even when its chain is much longer. Follow the
   * peer's branch until it passes our tip, or until the peer runs out of headers.
   */
  private async followForkHeaders(first: HeaderInfo[], firstEnd: number): Promise<number> {
    let endHeight = firstEnd;
    let last = first[first.length - 1];
    let batches = 0;
    // Keep asking while the branch is still below the saved tip, also when a peer sends small
    // batches. A peer that has no more headers answers with an empty batch and is refused below.
    while (endHeight <= this.state.headerHeight) {
      if (++batches > MAX_FORK_HEADER_BATCHES) throw new Error('The peer sent an unreasonable number of fork headers.');
      this.emit();
      const more = await this.requestHeadersFrom([last.hash]);
      if (more.length === 0) break;
      endHeight = this.verifyHeaderBatch(more, endHeight, last.hash);
      last = more[more.length - 1];
    }
    return endHeight;
  }

  /**
   * Check a header batch and apply it. Returns the hashes of the applied batch, or null when the
   * batch completed the check of an older saved scan: the header tip then goes back to the last
   * scanned block, and the normal sync fetches the headers above it again.
   */
  private async applyHeaders(headers: HeaderInfo[]): Promise<Map<number, string> | null> {
    const locatorHeights = new Map<string, number>();
    locatorHeights.set(this.state.headerHash, this.state.headerHeight);
    for (const entry of this.state.recentHeaders) locatorHeights.set(entry.hash, entry.height);
    for (const [height, hash] of this.checkpointByHeight) locatorHeights.set(hash, height);
    locatorHeights.set(this.anchor.hash, this.anchor.height);

    const first = headers[0];
    if (!locatorHeights.has(first.prevHash)) {
      throw new Error('Peer headers do not link to the checkpoint chain. Trying another peer.');
    }
    const baseHeight = locatorHeights.get(first.prevHash)!;
    if (baseHeight > this.state.headerHeight) {
      throw new Error('Peer returned a fork above the current tip.');
    }
    // While headers are fetched again for a saved scan from an older app version, only the same
    // chain can continue. A peer whose headers start below the checked tip is on another branch
    // after block baseHeight.
    if (this.state.verifyHeaderHash && baseHeight !== this.state.headerHeight) {
      if (this.peerBestHeight >= (this.state.verifyHeaderHeight ?? 0)) return this.resetForDifferentChain();
      throw new Error(`The peer is at block ${this.peerBestHeight}, below the saved header tip ${this.state.verifyHeaderHeight}. Trying another peer.`);
    }

    // Check the whole batch before changing state. A broken batch must not cause a rollback.
    let endHeight = this.verifyHeaderBatch(headers, baseHeight, first.prevHash);
    if (baseHeight < this.state.headerHeight && endHeight <= this.state.headerHeight) {
      // One batch from a fork below our tip can end below our tip even when the peer's
      // chain is longer. A peer that reports a higher tip gets to show its branch first.
      if (this.peerBestHeight > this.state.headerHeight) {
        endHeight = await this.followForkHeaders(headers, endHeight);
      }
      if (endHeight <= this.state.headerHeight) {
        if (this.peerBestHeight > this.state.headerHeight) {
          this.log(
            'sync',
            `Peer sent ${headers.length} headers from block ${baseHeight} to block ${endHeight}, below the wallet tip ${this.state.headerHeight}, though it reports block ${this.peerBestHeight}.`,
          );
        }
        throw new Error('Peer is on a shorter chain than this wallet. Trying another peer.');
      }
    }

    if (baseHeight < this.state.headerHeight) {
      // Never step back to a shorter branch. A stale peer must not undo confirmed blocks.
      this.log('sync', `Chain fork at block ${baseHeight}; rolling back from block ${this.state.headerHeight}.`);
      if (this.needsFullRescan(baseHeight)) {
        // The fork is deeper than the saved undo data. Start again from the checkpoint,
        // and retry the peer with the longer chain first.
        if (this.activePeer) {
          const index = this.peers.findIndex((p) => peerKey(p) === peerKey(this.activePeer!));
          if (index >= 0) this.peerIndex = index;
        }
        this.resetToFresh();
        await this.persist();
        throw new Error('The chain reorganized deeply. Resyncing from the checkpoint.');
      }
      this.rollbackScanTo(baseHeight, first.prevHash);
      this.rollbackHeadersTo(baseHeight, first.prevHash);
    }

    const batchHashes = new Map<number, string>();
    // Keep the hash just below the batch: the first block of the next batch links to it,
    // and older hashes leave the short recent-header list.
    batchHashes.set(baseHeight, first.prevHash);
    let height = baseHeight;
    for (const header of headers) {
      height++;
      if (this.state.verifyHeaderHash) {
        // Keep the hashes the saved scan needs while the headers are checked against the saved tip.
        if (height === this.state.scanHeight + 1) this.state.scanHash = header.prevHash;
        if (this.state.scanStartHeight !== null && height === this.state.scanStartHeight) this.state.scanStartHash = header.prevHash;
        if (height === this.state.verifyHeaderHeight) {
          if (header.hash !== this.state.verifyHeaderHash) return this.resetForDifferentChain();
          // The new headers match the saved blocks. Go back to the last scanned block: the normal
          // sync then fetches the headers above it again and the scan continues there.
          const scanHash = this.state.scanHash;
          if (!scanHash) throw new Error('Missing header data for the saved scan. Reconnecting to sync.');
          this.state.verifyHeaderHeight = undefined;
          this.state.verifyHeaderHash = undefined;
          this.rewindHeadersTo(this.state.scanHeight, scanHash);
          return null;
        }
      }
      this.state.headerHeight = height;
      this.state.headerHash = header.hash;
      this.state.headerTime = header.time;
      this.pushRecent({ height, hash: header.hash });
      batchHashes.set(height, header.hash);
    }
    return batchHashes;
  }

  /** The peer's chain is not the chain the saved blocks came from: start a new scan from the saved checkpoint. */
  private async resetForDifferentChain(): Promise<never> {
    const base = this.resumeBase();
    if (base) this.anchor = { height: base.height, hash: base.hash };
    this.resetToFresh();
    await this.persist();
    throw new Error('The peer served a different chain than the saved blocks. Scanning again from the saved checkpoint.');
  }

  /** True when a fork goes below what the saved undo records can roll back. */
  private needsFullRescan(baseHeight: number): boolean {
    const start = this.state.scanStartHeight;
    if (start === null) return false;
    const target = Math.max(baseHeight, start - 1);
    if (this.state.scanHeight <= target) return false;
    const count = this.state.scanHeight - target;
    const undos = this.state.undos;
    const first = undos[undos.length - count];
    const last = undos[undos.length - 1];
    return !first || first.height !== target + 1 || !last || last.height !== this.state.scanHeight;
  }

  private livePending(): LightPending[] {
    const now = nowSec();
    return this.state.pending.filter((p) => p.status !== 'failed' && now - p.submittedAt < PENDING_EXPIRY_SECONDS);
  }

  private failedPending(): LightPending[] {
    const now = nowSec();
    return this.state.pending.filter((p) => {
      if (p.status === 'failed') return now - (p.failedAt ?? p.submittedAt) < FAILED_KEEP_SECONDS;
      return now - p.submittedAt >= PENDING_EXPIRY_SECONDS && now - p.submittedAt < PENDING_EXPIRY_SECONDS + FAILED_KEEP_SECONDS;
    });
  }

  private resetToFresh(): void {
    this.state = this.createFreshState();
    this.rebuildMaps();
    this.everSynced = false;
    this.peerBestHeight = this.state.headerHeight;
  }

  private pushRecent(entry: { height: number; hash: string }): void {
    const list = this.state.recentHeaders;
    const last = list[list.length - 1];
    if (!last || entry.height > last.height) {
      list.push(entry);
      if (list.length > RECENT_HEADERS) list.splice(0, list.length - RECENT_HEADERS);
      return;
    }
    if (entry.height === last.height) {
      last.hash = entry.hash;
      return;
    }
    // Rare out-of-order entry (after a fork rollback): merge and sort.
    const merged = list.filter((h) => h.height !== entry.height);
    merged.push(entry);
    merged.sort((a, b) => a.height - b.height);
    this.state.recentHeaders = merged.slice(-RECENT_HEADERS);
  }

  private rollbackHeadersTo(height: number, hash: string): void {
    this.state.recentHeaders = this.state.recentHeaders.filter((h) => h.height <= height);
    if (!this.state.recentHeaders.some((h) => h.height === this.anchor.height && h.hash === this.anchor.hash)) {
      this.state.recentHeaders.unshift({ height: this.anchor.height, hash: this.anchor.hash });
    }
    this.state.headerHeight = height;
    this.state.headerHash = hash;
    this.state.headerTime = 0;
  }

  /** Move the header tip back to a known block. Headers above it are fetched again. */
  private rewindHeadersTo(height: number, hash: string): void {
    this.state.recentHeaders = this.state.recentHeaders.filter((h) => h.height < height);
    this.pushRecent({ height, hash });
    this.state.headerHeight = height;
    this.state.headerHash = hash;
    this.state.headerTime = 0;
  }

  /** The newest bundled checkpoint at or below the last scanned block. */
  private resumeBase(): { height: number; hash: string } | null {
    const limit = this.state.scanHeight;
    let base: { height: number; hash: string } | null = null;
    for (const [height, hash] of this.checkpointByHeight) {
      if (height <= limit && (!base || height > base.height)) base = { height, hash };
    }
    if (this.anchor.height <= limit && (!base || this.anchor.height > base.height)) {
      base = { height: this.anchor.height, hash: this.anchor.hash };
    }
    return base;
  }

  /**
   * Resume with the headers this state can scan from. The saved state keeps only the newest
   * header hashes, so a scan that stopped in the middle of a header batch (a lock, a lost
   * connection) may lack the hashes of the next blocks. The scan data stays:
   * - with a scanHash, the header tip goes back to the last scanned block and fetches headers again;
   * - without one (saved by an older app version), headers are fetched again from the newest
   *   checkpoint at or below the scan. The scan waits until the new headers reach the saved header
   *   tip and match its hash, so a different chain starts a new scan instead of mixing blocks.
   */
  private repairResumeState(): boolean {
    const s = this.state;
    if (s.verifyHeaderHash) return false;
    if (s.scanStartHeight === null || s.scanHeight >= s.headerHeight) return false;
    if (!s.scanHash) {
      if (s.scanHeight === this.anchor.height) s.scanHash = this.anchor.hash;
      else s.scanHash = s.recentHeaders.find((h) => h.height === s.scanHeight)?.hash;
    }
    if (s.scanHash) {
      this.rewindHeadersTo(s.scanHeight, s.scanHash);
      return true;
    }
    const base = this.resumeBase();
    if (!base) {
      this.resetToFresh();
      return true;
    }
    if (s.scanStartHeight - 1 === this.anchor.height) s.scanStartHash = this.anchor.hash;
    s.verifyHeaderHeight = s.headerHeight;
    s.verifyHeaderHash = s.headerHash;
    this.rewindHeadersTo(base.height, base.hash);
    return true;
  }

  // --------------------------------------------------------------- block sync

  private async finishAtTip(batchHashes: Map<number, string>): Promise<void> {
    this.resolveTipStartIfNeeded(batchHashes);
    await this.scanToTip(batchHashes);
    this.peerBestHeight = this.state.headerHeight;
    await this.maintainPending();
    await this.persist();
    this.everSynced = true;
    this.lastError = null;
    this.statusNote = null;
    if (this.state.headerHeight !== this.lastLoggedSyncHeight) {
      this.lastLoggedSyncHeight = this.state.headerHeight;
      this.log('sync', `Synced to block ${this.state.headerHeight}.`);
    }
    this.emit(0);
    await this.verifyConsensus();
  }

  private resolveTipStartIfNeeded(batchHashes: Map<number, string>): void {
    if (this.state.scanStartHeight !== null) return;
    const tip = this.state.headerHeight;
    const start = Math.max(this.anchor.height + 1, tip - (TIP_WINDOW - 1));
    this.state.scanStartHeight = start;
    this.state.scanHeight = Math.max(this.anchor.height, start - 1);
    const baseHash = this.hashForHeight(this.state.scanHeight, batchHashes);
    this.state.scanHash = baseHash;
    this.state.scanStartHash = baseHash;
  }

  private hashForHeight(height: number, batchHashes: Map<number, string>): string | undefined {
    if (height === this.anchor.height) return this.anchor.hash;
    const fromBatch = batchHashes.get(height);
    if (fromBatch) return fromBatch;
    return this.state.recentHeaders.find((h) => h.height === height)?.hash;
  }

  private async scanToTip(batchHashes: Map<number, string>): Promise<void> {
    if (this.state.scanStartHeight === null) return;
    // Older saved scans check the new headers against the saved chain first (see repairResumeState).
    if (this.state.verifyHeaderHash) return;
    if (this.state.scanHeight >= this.state.headerHeight) return;

    const first = Math.max(this.state.scanHeight + 1, this.state.scanStartHeight);
    const requests: BlockRequest[] = [];
    for (let height = first; height <= this.state.headerHeight; height++) {
      const hash = this.hashForHeight(height, batchHashes);
      const prevHash = this.hashForHeight(height - 1, batchHashes);
      if (!hash || !prevHash) throw new Error(`Missing header data for block ${height}. Reconnecting to sync.`);
      requests.push({ height, hash, prevHash });
    }

    let lastSavedAt = Date.now();
    for (let i = 0; i < requests.length; i += BLOCK_CHUNK) {
      if (!this.running) throw new Error('Sync stopped.');
      const chunk = requests.slice(i, i + BLOCK_CHUNK);
      const payloads = await this.fetchBlocks(chunk);
      for (let j = 0; j < chunk.length; j++) {
        await this.applyScannedBlock(payloads[j], chunk[j]);
      }
      // Save finished work during a long scan. A lock or a lost connection then resumes near here,
      // not at the start of the 2000-header batch.
      const now = Date.now();
      if (now - lastSavedAt >= SCAN_SAVE_INTERVAL_MS) {
        lastSavedAt = now;
        await this.persist();
      }
      this.emit();
    }
    if (this.state.scanStartHeight !== null && this.state.scanHeight < this.state.headerHeight) {
      throw new Error('Block scan did not reach the header tip.');
    }
  }

  private async fetchBlocks(chunk: BlockRequest[]): Promise<Uint8Array[]> {
    const promises = chunk.map((request) => this.waitForBlock(request.hash));
    try {
      this.send('getdata', encodeGetData(MSG_BLOCK, chunk.map((r) => r.hash)));
    } catch (error) {
      for (const request of chunk) this.cancelBlockWaiter(request.hash, errorMessage(error));
      throw error;
    }
    return Promise.all(promises);
  }

  private waitForBlock(hash: string): Promise<Uint8Array> {
    return new Promise<Uint8Array>((resolve, reject) => {
      const timer = setTimeout(() => {
        const current = this.blockWaiters.get(hash);
        if (current && current.timer === timer) {
          this.blockWaiters.delete(hash);
          reject(new Error('The peer did not send a block in time.'));
        }
      }, 90_000);
      this.blockWaiters.set(hash, { resolve, reject, timer });
    });
  }

  private cancelBlockWaiter(hash: string, message: string): void {
    const waiter = this.blockWaiters.get(hash);
    if (waiter) {
      clearTimeout(waiter.timer);
      this.blockWaiters.delete(hash);
      waiter.reject(new Error(message));
    }
  }

  private async applyScannedBlock(payload: Uint8Array, request: BlockRequest): Promise<void> {
    const block: ParsedBlock = await parseBlockPayload(payload);
    if (block.header.hash !== request.hash) throw new Error('Peer sent a block that does not match the requested header.');
    if (block.header.prevHash !== request.prevHash) throw new Error('Peer sent a block that does not link to the previous block.');
    if (!block.merkleRootOk) throw new Error('Peer sent a block with a bad merkle root.');

    const undo: LightUndo = { height: request.height, created: [], spent: [], txids: [] };
    const txidsInBlock = new Set<string>();
    const touchedAddresses = new Set<string>();

    for (let txIndex = 0; txIndex < block.txs.length; txIndex++) {
      const tx = block.txs[txIndex];
      txidsInBlock.add(tx.txid);
      const deltas = new Map<string, bigint>();
      const addDelta = (address: string, amount: bigint) => deltas.set(address, (deltas.get(address) ?? 0n) + amount);

      const isCoinbase = txIndex === 0 && tx.inputs.length === 1 && tx.inputs[0].txid === ZERO_HASH && tx.inputs[0].vout === 0xffffffff;
      const isCoinstake =
        txIndex === 1 && tx.inputs.length > 0 && tx.outputs.length > 0 && tx.outputs[0].valueSat === 0n && tx.outputs[0].script.length === 0;
      const protectedOutput = isCoinbase || isCoinstake;

      for (const input of tx.inputs) {
        if (input.txid === ZERO_HASH) continue;
        const key = outpointKey(input.txid, input.vout);
        const spent = this.utxoMap.get(key);
        if (!spent) continue;
        this.utxoMap.delete(key);
        undo.spent.push(spent);
        touchedAddresses.add(spent.address);
        addDelta(spent.address, -BigInt(spent.valueSat));
      }

      for (let vout = 0; vout < tx.outputs.length; vout++) {
        const output = tx.outputs[vout];
        if (output.valueSat <= 0n) continue;
        const address = this.scriptToAddress.get(bytesToHex(output.script));
        if (!address) continue;
        touchedAddresses.add(address);
        const utxo: LightUtxo = {
          txid: tx.txid,
          vout,
          address,
          valueSat: output.valueSat.toString(),
          height: request.height,
          time: block.header.time,
          protectedOutput,
        };
        const key = outpointKey(tx.txid, vout);
        this.utxoMap.set(key, utxo);
        undo.created.push({ txid: tx.txid, vout });
        addDelta(address, output.valueSat);
      }

      let totalDelta = 0n;
      for (const delta of deltas.values()) totalDelta += delta;
      if (totalDelta !== 0n) {
        this.historyMap.set(tx.txid, {
          txid: tx.txid,
          height: request.height,
          time: block.header.time,
          deltaSat: totalDelta.toString(),
        });
        undo.txids.push(tx.txid);
      }
    }

    // Pending payments that confirmed or conflict with this block leave the pending list.
    // Keep them in the undo record so a reorg can put them back and send them again.
    const resolvedPending: LightPending[] = [];
    if (this.state.pending.length) {
      this.state.pending = this.state.pending.filter((pending) => {
        const confirmed = txidsInBlock.has(pending.txid);
        // Failed payments do not lock coins, so they stay in the list until they confirm or are dismissed.
        const spentByOther =
          pending.status !== 'failed' && pending.inputs.some((input) => !this.utxoMap.has(outpointKey(input.txid, input.vout)));
        if (confirmed || spentByOther) {
          resolvedPending.push(pending);
          return false;
        }
        return true;
      });
    }
    undo.resolvedPending = resolvedPending;

    const used = new Set(this.state.usedAddresses ?? []);
    const newlyUsed: string[] = [];
    for (const address of touchedAddresses) {
      if (used.has(address)) continue;
      used.add(address);
      newlyUsed.push(address);
    }
    if (newlyUsed.length) {
      this.state.usedAddresses = Array.from(used);
      undo.used = newlyUsed;
    }

    if (this.state.scanStartHash === undefined && request.height === this.state.scanStartHeight) {
      this.state.scanStartHash = request.prevHash;
    }
    this.state.scanHeight = request.height;
    this.state.scanHash = request.hash;
    this.state.undos.push(undo);
    if (this.state.undos.length > UNDO_WINDOW) this.state.undos.splice(0, this.state.undos.length - UNDO_WINDOW);
    this.state.updatedAt = nowSec();
  }

  private rollbackScanTo(height: number, hashAtHeight: string): void {
    if (this.state.scanStartHeight === null) return;
    const target = Math.max(height, this.state.scanStartHeight - 1);
    const targetHash =
      target === height ? hashAtHeight : target === this.state.scanStartHeight - 1 ? this.state.scanStartHash : undefined;
    while (this.state.scanHeight > target) {
      const undo = this.state.undos.pop();
      if (!undo || undo.height !== this.state.scanHeight) throw new Error('Missing undo data. Reconnecting to sync.');
      this.applyUndo(undo);
      this.state.scanHeight--;
    }
    this.state.scanHash = targetHash ?? (target === this.anchor.height ? this.anchor.hash : undefined);
  }

  private applyUndo(undo: LightUndo): void {
    for (const spent of undo.spent) {
      this.utxoMap.set(outpointKey(spent.txid, spent.vout), { ...spent });
    }
    for (const created of undo.created) {
      this.utxoMap.delete(outpointKey(created.txid, created.vout));
    }
    for (const txid of undo.txids) {
      const entry = this.historyMap.get(txid);
      if (entry && entry.height === undo.height) this.historyMap.delete(txid);
    }
    if (undo.used?.length) {
      const remove = new Set(undo.used);
      this.state.usedAddresses = (this.state.usedAddresses ?? []).filter((address) => !remove.has(address));
    }
    // A pending payment that confirmed in this block (or conflicted with it) is pending again.
    if (undo.resolvedPending?.length) {
      const now = nowSec();
      const known = new Set(this.state.pending.map((p) => p.txid));
      for (const pending of undo.resolvedPending) {
        if (known.has(pending.txid) || now - pending.submittedAt >= PENDING_EXPIRY_SECONDS) continue;
        this.state.pending.push({ ...pending, status: 'pending', rejectReason: undefined, failedAt: undefined, lastSentAt: 0 });
        known.add(pending.txid);
      }
    }
  }

  private async maintainPending(): Promise<void> {
    const now = nowSec();
    for (const pending of this.state.pending) {
      if (pending.status === 'failed') continue;
      if (now - pending.submittedAt >= PENDING_EXPIRY_SECONDS) {
        pending.status = 'failed';
        pending.rejectReason = 'Expired after 72 hours. The payment was not confirmed.';
        pending.failedAt = now;
        this.log('pending', `Payment ${shortHash(pending.txid)} expired after 72 hours.`);
      }
    }
    // Keep failed entries for a week so the user can see them, then drop them.
    this.state.pending = this.state.pending.filter(
      (p) => p.status !== 'failed' || now - (p.failedAt ?? p.submittedAt) < FAILED_KEEP_SECONDS,
    );
    for (const pending of this.state.pending) {
      if (pending.status === 'failed') continue;
      if (now - pending.lastSentAt < REBROADCAST_SECONDS) continue;
      try {
        this.send('tx', hexToBytes(pending.rawHex));
        pending.lastSentAt = now;
      } catch {
        break;
      }
    }
  }

  // ------------------------------------------------------- multi-peer checks

  private log(scope: string, message: string): void {
    try {
      this.onLog?.(scope, message);
    } catch {
      // Logging must not break the node.
    }
  }

  /** Ask up to two other peers whether their chain agrees with ours. Throttled per primary connection. */
  private async verifyConsensus(): Promise<void> {
    if (!this.running || this.peers.length < 2) return;
    if (this.verifyInFlight) {
      this.verifyAgain = true;
      return;
    }
    const primary = this.activePeer;
    if (!primary) return;
    const primaryKey = peerKey(primary);
    const now = Date.now();
    if (this.consensusPrimaryKey === primaryKey && this.lastVerifyAt > 0 && now - this.lastVerifyAt < VERIFY_INTERVAL_MS) return;

    const targets: PeerTarget[] = [];
    for (let i = 0; i < this.peers.length && targets.length < MAX_PROBES; i++) {
      const target = this.peers[(this.verifyCursor + i) % this.peers.length];
      if (peerKey(target) === primaryKey) continue;
      targets.push(target);
    }
    if (!targets.length) return;
    this.verifyCursor = (this.verifyCursor + targets.length) % this.peers.length;
    this.verifyInFlight = true;
    try {
      const results = await Promise.all(targets.map(async (target) => ({ target, ...(await this.probeVerdict(target)) })));
      if (!this.running || this.activePeer !== primary) return;
      const counts = { checked: results.length, agree: 0, disagree: 0, unknown: 0 };
      for (const result of results) {
        // A peer that agrees and has more headers agrees with this chain, not with the stale tip.
        counts[result.verdict === 'ahead' ? 'agree' : result.verdict]++;
      }
      this.consensus.checked = counts.checked;
      this.consensus.agree = counts.agree;
      this.consensus.disagree = counts.disagree;
      this.consensus.unknown = counts.unknown;
      this.consensusPrimaryKey = primaryKey;
      this.lastVerifyAt = Date.now();
      this.log('peers', `Chain check: ${counts.agree} agree, ${counts.disagree} disagree, ${counts.unknown} unknown.`);
      this.emit(0);
      const ahead = results.find((result) => result.verdict === 'ahead');
      if (counts.disagree >= 2 && counts.agree === 0) {
        this.log('peers', `The connected peer ${formatPeer(primary)} disagrees with the other peers. Switching to another peer.`);
        this.failConnection(new Error('The connected peer does not agree with the other peers. Trying another peer.'));
      } else if (ahead) {
        this.log('peers', `${formatPeer(ahead.target)} has a longer chain. Switching peers to sync the newest blocks.`);
        const index = this.peers.findIndex((peer) => peerKey(peer) === peerKey(ahead.target));
        if (index >= 0) this.peerIndex = index;
        this.failConnection(new Error(`The connected peer is behind ${formatPeer(ahead.target)}. Trying another peer.`));
      } else if (counts.agree > 0) {
        this.wake();
      }
    } finally {
      this.verifyInFlight = false;
      if (this.verifyAgain && this.running) {
        // The peer list changed during the check. Run it again with the new peers first.
        this.verifyAgain = false;
        this.lastVerifyAt = 0;
        void this.verifyConsensus();
      }
    }
  }

  private async probeVerdict(target: PeerTarget): Promise<{ verdict: 'agree' | 'disagree' | 'unknown' | 'ahead' }> {
    let session: ProbeSession | null = null;
    try {
      session = new ProbeSession(this.transportFactory, target);
      await session.open(6000);
      const peerHeight = await session.handshake(this.state.headerHeight);
      session.send('getheaders', encodeGetHeaders(this.buildLocator()));
      const headers = await parseHeadersPayload(await session.next('headers', 12_000));
      const verdict = this.judgeProbeHeaders(headers, peerHeight);
      this.log('peers', `Chain check with ${formatPeer(target)}: ${verdict}.`);
      return { verdict };
    } catch (error) {
      this.log('peers', `Chain check with ${formatPeer(target)} failed: ${errorMessage(error)}`);
      return { verdict: 'unknown' };
    } finally {
      session?.close();
    }
  }

  private judgeProbeHeaders(headers: HeaderInfo[], peerHeight = 0): 'agree' | 'disagree' | 'unknown' | 'ahead' {
    const ourHeight = this.state.headerHeight;
    const ourHash = this.state.headerHash;
    const aheadOfUs = peerHeight > ourHeight;
    if (headers.length === 0) return aheadOfUs ? 'unknown' : 'agree';
    const known = new Map<string, number>();
    known.set(ourHash, ourHeight);
    for (const entry of this.state.recentHeaders) known.set(entry.hash, entry.height);
    for (const [height, hash] of this.checkpointByHeight) {
      if (height <= ourHeight) known.set(hash, height);
    }
    known.set(this.anchor.hash, this.anchor.height);
    const first = headers[0];
    if (!known.has(first.prevHash)) return 'disagree';
    let height = known.get(first.prevHash)!;
    let prevHash = first.prevHash;
    let containsOurs = first.prevHash === ourHash;
    for (const header of headers) {
      if (header.prevHash !== prevHash) return 'disagree';
      height++;
      if (height === ourHeight) {
        if (header.hash !== ourHash) return 'disagree';
        containsOurs = true;
      } else if (height > ourHeight && !containsOurs) {
        return 'disagree';
      }
      const expected = this.checkpointByHeight.get(height);
      if (expected && expected !== header.hash) return 'disagree';
      prevHash = header.hash;
    }
    if (containsOurs) return height > ourHeight ? 'ahead' : 'agree';
    // The branch from a common checkpoint ended below our tip. A peer that reports a
    // higher tip is on another longer branch; a shorter report gives no verdict.
    return aheadOfUs ? 'ahead' : 'unknown';
  }

  /** Send a transaction to up to two other peers. Relay errors are ignored. */
  private async relayTransaction(raw: Uint8Array, txid: string): Promise<void> {
    if (this.peers.length < 2) return;
    const primaryKey = this.activePeer ? peerKey(this.activePeer) : '';
    const targets: PeerTarget[] = [];
    for (let i = 0; i < this.peers.length && targets.length < 2; i++) {
      const target = this.peers[(this.relayCursor + i) % this.peers.length];
      if (primaryKey && peerKey(target) === primaryKey) continue;
      targets.push(target);
    }
    if (!targets.length) return;
    this.relayCursor = (this.relayCursor + targets.length) % this.peers.length;
    await Promise.all(
      targets.map(async (target) => {
        let session: ProbeSession | null = null;
        try {
          session = new ProbeSession(this.transportFactory, target);
          await session.open(6000);
          await session.handshake(this.state.headerHeight);
          session.send('tx', raw);
          await sleep(150);
          this.log('broadcast', `Relayed payment ${shortHash(txid)} to ${formatPeer(target)}.`);
        } catch (error) {
          this.log('broadcast', `Relay to ${formatPeer(target)} failed (ignored): ${errorMessage(error)}`);
        } finally {
          session?.close();
        }
      }),
    );
  }

  // ---------------------------------------------------------------- state I/O

  /**
   * Use a saved state when it belongs to this wallet. When the built-in checkpoints move to a
   * newer anchor, a state that never passed its old anchor starts again from the new anchor
   * (nothing is lost). A state that already scanned blocks keeps its own anchor, so the coins
   * and history it found stay valid; newer checkpoints still apply to every header after it.
   */
  private adoptLoadedState(loaded: LightState | null): LightState {
    if (!loaded || loaded.version !== 1 || loaded.walletId !== this.walletId) {
      this.anchor = { ...this.defaultAnchor };
      return this.createFreshState();
    }
    if (!Array.isArray(loaded.usedAddresses)) loaded.usedAddresses = [];
    if (loaded.anchorHeight === this.defaultAnchor.height && loaded.anchorHash === this.defaultAnchor.hash) {
      this.anchor = { ...this.defaultAnchor };
      return loaded;
    }
    if (this.isUntouchedState(loaded)) {
      this.anchor = { ...this.defaultAnchor };
      return this.createFreshState();
    }
    this.anchor = { height: loaded.anchorHeight, hash: loaded.anchorHash };
    return loaded;
  }

  /** True when a saved state never got headers or scanned blocks past its anchor. */
  private isUntouchedState(state: LightState): boolean {
    return (
      state.headerHeight === state.anchorHeight &&
      state.headerHash === state.anchorHash &&
      state.scanStartHeight === null &&
      state.scanHeight === state.anchorHeight &&
      !state.utxos.length &&
      !state.history.length &&
      !state.undos.length &&
      !state.pending.length &&
      !state.usedAddresses?.length
    );
  }

  private createFreshState(): LightState {
    let scanStartHeight: number | null = null;
    let scanHeight = this.anchor.height;
    if (this.initialStartMode === 'full') {
      const custom = this.startHeightOverride !== null && Number.isFinite(this.startHeightOverride) ? Math.floor(this.startHeightOverride) : this.anchor.height + 1;
      scanStartHeight = Math.max(this.anchor.height + 1, custom);
      scanHeight = scanStartHeight - 1;
    }
    return {
      version: 1,
      walletId: this.walletId,
      anchorHeight: this.anchor.height,
      anchorHash: this.anchor.hash,
      headerHeight: this.anchor.height,
      headerHash: this.anchor.hash,
      headerTime: 0,
      recentHeaders: [{ height: this.anchor.height, hash: this.anchor.hash }],
      startMode: this.initialStartMode,
      scanStartHeight,
      scanHeight,
      scanHash: scanHeight === this.anchor.height ? this.anchor.hash : undefined,
      scanStartHash: scanStartHeight !== null && scanStartHeight - 1 === this.anchor.height ? this.anchor.hash : undefined,
      utxos: [],
      history: [],
      undos: [],
      pending: [],
      usedAddresses: [],
      updatedAt: nowSec(),
    };
  }

  private rebuildMaps(): void {
    this.utxoMap = new Map();
    for (const utxo of this.state.utxos) this.utxoMap.set(outpointKey(utxo.txid, utxo.vout), utxo);
    this.historyMap = new Map();
    for (const entry of this.state.history) this.historyMap.set(entry.txid, entry);
  }

  private snapshot(): LightState {
    this.state.utxos = Array.from(this.utxoMap.values());
    this.state.history = Array.from(this.historyMap.values());
    this.state.updatedAt = nowSec();
    return this.state;
  }

  private persist(): Promise<void> {
    const snapshotJson = JSON.stringify(this.snapshot());
    this.lastConsistentJson = snapshotJson;
    this.saveChain = this.saveChain
      .catch(() => {})
      .then(() => this.store.save(JSON.parse(snapshotJson) as LightState));
    return this.saveChain;
  }

  /** Return to the last state that was saved with matching headers and scanned blocks. */
  private async restoreConsistentState(): Promise<void> {
    let restored: LightState | null = null;
    if (this.lastConsistentJson) {
      try {
        restored = JSON.parse(this.lastConsistentJson) as LightState;
      } catch {
        restored = null;
      }
    }
    if (!restored) restored = await this.store.load(this.walletId);
    this.state = this.adoptLoadedState(restored);
    this.rebuildMaps();
    if (this.repairResumeState()) await this.persist();
    this.peerBestHeight = this.state.headerHeight;
  }
}
