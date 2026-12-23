import { sha256 } from '@noble/hashes/sha2.js';
import { p2pkhScript, serializeTx, txidFromRaw } from '../../src/lib/litedoge';
import {
  MessageParser,
  ProtoReader,
  ProtoWriter,
  computeMerkleRoot,
  encodeBlockPayload,
  encodeHeadersPayload,
  encodeVersionPayload,
  frameMessage,
  hashToWire,
  parseRawTx,
  wireToHash,
} from '../../src/lib/lightnode/protocol';
import type { P2PTransport, TransportFactory } from '../../src/lib/lightnode/transport';

export const ZERO_HASH = '0'.repeat(64);

export interface MockBlock {
  height: number;
  hash: string;
  prevHash: string;
  time: number;
  rawHeader: Uint8Array;
  rawTxs: Uint8Array[];
  payload: Uint8Array;
}

export interface TestTx {
  raw: Uint8Array;
  txid: string;
  outputs: { address: string; valueSat: bigint }[];
}

let txCounter = 0;

export function makeCoinbaseTx(address: string | null, valueSat: bigint = 0n, tag = 0): TestTx {
  txCounter++;
  const scriptSig = Uint8Array.from([0x03, tag & 0xff, (tag >> 8) & 0xff, txCounter & 0xff]);
  const tx = serializeTx({
    version: 1,
    time: 1_700_000_000 + txCounter,
    inputs: [{ txid: ZERO_HASH, vout: 0xffffffff, scriptSig, sequence: 0xffffffff }],
    outputs: address && valueSat > 0n ? [{ valueSat, scriptPubKey: p2pkhScript(address) }] : [],
    lockTime: 0,
  });
  return { raw: tx, txid: txidFromRaw(tx), outputs: address && valueSat > 0n ? [{ address, valueSat }] : [] };
}

export function makeSpendTx(params: { inputs: { txid: string; vout: number }[]; outputs: { address: string; valueSat: bigint }[]; time?: number }): TestTx {
  txCounter++;
  const raw = serializeTx({
    version: 1,
    time: params.time ?? 1_700_000_000 + txCounter,
    inputs: params.inputs.map((i) => ({ txid: i.txid, vout: i.vout, scriptSig: Uint8Array.of(0x01, 0x00), sequence: 0xffffffff })),
    outputs: params.outputs.map((o) => ({ valueSat: o.valueSat, scriptPubKey: p2pkhScript(o.address) })),
    lockTime: 0,
  });
  return { raw, txid: txidFromRaw(raw), outputs: params.outputs };
}

function buildHeaderRaw(params: { prevHash: string; merkleRoot: string; time: number; nonce: number; version?: number }): Uint8Array {
  const raw = new Uint8Array(80);
  const view = new DataView(raw.buffer);
  view.setInt32(0, params.version ?? 7, true);
  raw.set(hashToWire(params.prevHash), 4);
  raw.set(hashToWire(params.merkleRoot), 36);
  view.setUint32(68, params.time, true);
  view.setUint32(72, 0x1e0fffff, true);
  view.setUint32(76, params.nonce, true);
  return raw;
}

/** A small in-memory LiteDoge-shaped chain for tests. Genesis is at height 0. */
export class MockChain {
  blocks: MockBlock[] = [];
  baseTime: number;

  constructor(options: { baseTime?: number } = {}) {
    this.baseTime = options.baseTime ?? 1_700_000_000;
    this.blocks.push(this.createBlock(ZERO_HASH, 0, [makeCoinbaseTx(null, 0n, 1000)], this.baseTime));
  }

  get tip(): MockBlock {
    return this.blocks[this.blocks.length - 1];
  }

  private createBlock(prevHash: string, height: number, txs: TestTx[], time: number): MockBlock {
    const rawTxs = txs.map((t) => t.raw);
    const merkleRoot = computeMerkleRoot(txs.map((t) => parseRawTx(t.raw)));
    const rawHeader = buildHeaderRaw({ prevHash, merkleRoot, time, nonce: height + 1 });
    // Test headers use version 7, so the block hash is double SHA-256.
    const hash = wireToHash(sha256(sha256(rawHeader)));
    const payload = encodeBlockPayload(rawHeader, rawTxs);
    return { height, hash, prevHash, time, rawHeader, rawTxs, payload };
  }

  addBlock(txs: TestTx[], time?: number): MockBlock {
    const prev = this.tip;
    const block = this.createBlock(prev.hash, prev.height + 1, txs, time ?? prev.time + 64);
    this.blocks.push(block);
    return block;
  }

  addEmptyBlocks(count: number): MockBlock[] {
    const added: MockBlock[] = [];
    for (let i = 0; i < count; i++) added.push(this.addBlock([makeCoinbaseTx(null, 0n, this.tip.height + 1)]));
    return added;
  }

  /** Replace the chain above `sharedHeight` with new blocks mined on the shared block. */
  reorgFrom(sharedHeight: number, newBlocksTxs: TestTx[][]): MockBlock[] {
    this.blocks = this.blocks.slice(0, sharedHeight + 1);
    return newBlocksTxs.map((txs) => this.addBlock(txs));
  }

  byHash(hash: string): MockBlock | undefined {
    return this.blocks.find((b) => b.hash === hash);
  }
}

interface ServerConnection {
  id: number;
  send(frame: Uint8Array): void;
  receive(data: Uint8Array): void;
  closedByClient(): void;
  drop(): void;
}

/**
 * In-process mock of a LiteDoge Core 3.6.0.1 peer. It implements the message
 * subset the light node uses, with LiteDoge's exact wire layouts.
 */
export class MockPeer {
  chain: MockChain;
  receivedTxs: string[] = [];
  onTx?: (raw: Uint8Array) => void;
  connectedCount = 0;
  headersRequests = 0;
  getDataRequests = 0;
  /** Largest number of headers the peer sends in one headers message (a real peer sends up to 2000). */
  maxHeadersPerReply = 2000;
  private conn: ServerConnection | null = null;
  private nextConnId = 1;

  constructor(chain: MockChain) {
    this.chain = chain;
  }

  attach(receive: (frame: Uint8Array) => void, onClosed: () => void, onError: (message: string) => void): ServerConnection {
    const id = this.nextConnId++;
    const parser = new MessageParser();
    let open = true;
    this.connectedCount++;
    const conn: ServerConnection = {
      id,
      send: (frame: Uint8Array) => {
        if (!open) return;
        queueMicrotask(() => {
          if (open) receive(frame);
        });
      },
      receive: (data: Uint8Array) => {
        if (!open) return;
        try {
          for (const message of parser.push(data)) this.handle(conn, message.command, message.payload);
        } catch (error) {
          open = false;
          onError(error instanceof Error ? error.message : String(error));
        }
      },
      closedByClient: () => {
        open = false;
        if (this.conn === conn) this.conn = null;
      },
      drop: () => {
        if (!open) return;
        open = false;
        if (this.conn === conn) this.conn = null;
        queueMicrotask(() => onClosed());
      },
    };
    this.conn = conn;
    return conn;
  }

  /** Drop the current connection from the peer side (simulates a network failure). */
  dropConnection(): void {
    this.conn?.drop();
  }

  /** Send a P2P reject message, for example for a tx the node just sent. */
  sendReject(message: string, code: number, reason: string, dataHash?: string): void {
    const w = new ProtoWriter();
    w.varstr(message).u8(code).varstr(reason);
    if (dataHash) w.bytes(hashToWire(dataHash));
    this.conn?.send(frameMessage('reject', w.finish()));
  }

  /** Announce a block or transaction hash with an inv message. */
  announce(hash: string, type = 2): void {
    const body = new Uint8Array(1 + 4 + 32);
    body[0] = 1;
    new DataView(body.buffer).setInt32(1, type, true);
    body.set(hashToWire(hash), 5);
    this.conn?.send(frameMessage('inv', body));
  }

  private send(command: string, payload: Uint8Array): void {
    this.conn?.send(frameMessage(command, payload));
  }

  private handle(conn: ServerConnection, command: string, payload: Uint8Array): void {
    if (command === 'version') {
      const version = encodeVersionPayload({ startHeight: this.chain.tip.height, nonce: 0xabcdef1234567890n });
      this.send('version', version);
      this.send('verack', new Uint8Array(0));
    } else if (command === 'getheaders') {
      this.headersRequests++;
      const headers = this.selectHeaders(payload);
      this.send('headers', encodeHeadersPayload(headers.map((b) => b.rawHeader), 2));
    } else if (command === 'getdata') {
      this.getDataRequests++;
      const r = new ProtoReader(payload);
      const count = r.varint();
      const notFound: string[] = [];
      for (let i = 0; i < count; i++) {
        const type = r.i32();
        const hash = wireToHash(r.bytes(32));
        const block = this.chain.byHash(hash);
        if (type === 2 && block) {
          this.send('block', block.payload);
        } else {
          notFound.push(hash);
        }
      }
      if (notFound.length) {
        const w = new Uint8Array(1 + notFound.length * 36);
        w[0] = notFound.length;
        notFound.forEach((hash, i) => {
          new DataView(w.buffer).setInt32(1 + i * 36, 2, true);
          w.set(hashToWire(hash), 5 + i * 36);
        });
        this.send('notfound', w);
      }
    } else if (command === 'tx') {
      const tx = parseRawTx(payload);
      this.receivedTxs.push(tx.txid);
      this.onTx?.(payload);
    } else if (command === 'ping') {
      this.send('pong', payload);
    }
  }

  private selectHeaders(payload: Uint8Array): MockBlock[] {
    const r = new ProtoReader(payload);
    r.i32(); // CBlockLocator stream version
    const count = r.varint();
    const locator: string[] = [];
    for (let i = 0; i < count; i++) locator.push(wireToHash(r.bytes(32)));
    r.bytes(32); // hashStop
    let start = -1;
    for (const hash of locator) {
      const index = this.chain.blocks.findIndex((b) => b.hash === hash);
      if (index >= 0) {
        start = index + 1;
        break;
      }
    }
    if (start < 0) return [];
    const limit = Math.max(1, Math.min(2000, this.maxHeadersPerReply));
    return this.chain.blocks.slice(start, start + limit);
  }
}

type MockTarget = MockPeer | { refuse: true } | { hang: true };

/** In-process P2P transport factory wired to mock peers by host name. */
export function createMockTransportFactory(peers: Record<string, MockTarget>): TransportFactory & { connectAttempts: string[] } {
  const factory = ((host: string, port: number) => {
    let closedByClient = false;
    let open = false;
    let conn: ServerConnection | null = null;
    let abortConnect: ((error: Error) => void) | null = null;
    const transport: P2PTransport = {
      onData: undefined,
      onClose: undefined,
      onError: undefined,
      async connect(): Promise<void> {
        factory.connectAttempts.push(`${host}:${port}`);
        await new Promise((resolve) => setTimeout(resolve, 0));
        if (closedByClient) throw new Error('The peer connection closed.');
        const target = peers[host];
        if (!target || 'refuse' in target) throw new Error('Connection refused');
        if ('hang' in target) {
          // Like a dead peer that never answers the TCP connect: the connect stays pending until close().
          await new Promise<void>((_resolve, reject) => {
            abortConnect = reject;
          });
          return;
        }
        open = true;
        conn = target.attach(
          (frame) => {
            if (open && !closedByClient) transport.onData?.(frame);
          },
          () => {
            if (!open) return;
            open = false;
            transport.onClose?.();
          },
          (message) => {
            if (!open) return;
            transport.onError?.(message);
          },
        );
      },
      write(data: Uint8Array): void {
        if (!open || !conn) throw new Error('Connection is not open.');
        const current = conn;
        queueMicrotask(() => {
          if (open) current.receive(data);
        });
      },
      close(): void {
        closedByClient = true;
        const reject = abortConnect;
        abortConnect = null;
        reject?.(new Error('The peer connection closed.'));
        if (!open) return;
        open = false;
        const current = conn;
        conn = null;
        current?.closedByClient();
      },
      isOpen(): boolean {
        return open;
      },
    };
    return transport;
  }) as TransportFactory & { connectAttempts: string[] };
  factory.connectAttempts = [];
  return factory;
}
