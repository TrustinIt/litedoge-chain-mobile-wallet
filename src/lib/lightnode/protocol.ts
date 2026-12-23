import { sha256 } from '@noble/hashes/sha2.js';
import { scryptAsync } from '@noble/hashes/scrypt.js';
import { concatBytes } from '@noble/hashes/utils.js';
import { BUILTIN_CHECKPOINT, CHECKPOINTS } from './checkpoints';

export const MAINNET_MAGIC = new Uint8Array([0x65, 0x44, 0x15, 0x06]);
export const PROTOCOL_VERSION = 60069;
export const MIN_PEER_PROTOCOL_VERSION = 60067;
export const P2P_PORT = 17014;
export const MSG_TX = 1;
export const MSG_BLOCK = 2;
export const MAX_P2P_PAYLOAD = 4_000_000;

/** LiteDoge Core checkpoints built into the app. BUILTIN_CHECKPOINT is the highest one. */
export { BUILTIN_CHECKPOINT, CHECKPOINTS };

export function sha256d(data: Uint8Array): Uint8Array {
  return sha256(sha256(data));
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
  return out;
}

export function hexToBytes(hex: string): Uint8Array {
  if (typeof hex !== 'string' || hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) throw new Error('Invalid hex data.');
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** Display hash (big-endian hex) -> wire/internal bytes (little-endian). */
export function hashToWire(displayHex: string): Uint8Array {
  return Uint8Array.from(hexToBytes(displayHex)).reverse();
}

/** Wire/internal hash bytes -> display hex. */
export function wireToHash(bytes: Uint8Array): string {
  return bytesToHex(Uint8Array.from(bytes).reverse());
}

export function shortHash(hash: string): string {
  return hash.length > 16 ? `${hash.slice(0, 8)}…${hash.slice(-6)}` : hash;
}

export class ProtoReader {
  offset = 0;
  constructor(public readonly data: Uint8Array) {}

  get remaining(): number {
    return this.data.length - this.offset;
  }

  ensure(n: number): void {
    if (n < 0 || this.offset + n > this.data.length) throw new Error('Unexpected end of message.');
  }

  u8(): number {
    this.ensure(1);
    return this.data[this.offset++];
  }

  u16be(): number {
    this.ensure(2);
    const v = (this.data[this.offset] << 8) | this.data[this.offset + 1];
    this.offset += 2;
    return v;
  }

  u32(): number {
    this.ensure(4);
    const d = this.data;
    const o = this.offset;
    this.offset += 4;
    return (d[o] | (d[o + 1] << 8) | (d[o + 2] << 16) | (d[o + 3] << 24)) >>> 0;
  }

  i32(): number {
    return this.u32() | 0;
  }

  u64(): bigint {
    this.ensure(8);
    let v = 0n;
    for (let i = 0; i < 8; i++) v |= BigInt(this.data[this.offset + i]) << BigInt(8 * i);
    this.offset += 8;
    return v;
  }

  i64(): bigint {
    const v = this.u64();
    return v >= 1n << 63n ? v - (1n << 64n) : v;
  }

  bytes(n: number): Uint8Array {
    this.ensure(n);
    const out = this.data.slice(this.offset, this.offset + n);
    this.offset += n;
    return out;
  }

  varint(): number {
    const first = this.u8();
    if (first < 0xfd) return first;
    if (first === 0xfd) {
      this.ensure(2);
      const v = this.data[this.offset] | (this.data[this.offset + 1] << 8);
      this.offset += 2;
      return v;
    }
    if (first === 0xfe) return this.u32();
    const big = this.u64();
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Message field is too large.');
    return Number(big);
  }

  varbytes(): Uint8Array {
    return this.bytes(this.varint());
  }
}

export class ProtoWriter {
  private parts: Uint8Array[] = [];

  u8(v: number): this {
    this.parts.push(Uint8Array.of(v & 0xff));
    return this;
  }

  u16be(v: number): this {
    this.parts.push(Uint8Array.of((v >>> 8) & 0xff, v & 0xff));
    return this;
  }

  u32(v: number): this {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, v >>> 0, true);
    this.parts.push(b);
    return this;
  }

  i32(v: number): this {
    return this.u32(v | 0);
  }

  u64(v: bigint): this {
    const b = new Uint8Array(8);
    let x = BigInt.asUintN(64, v);
    for (let i = 0; i < 8; i++) {
      b[i] = Number(x & 0xffn);
      x >>= 8n;
    }
    this.parts.push(b);
    return this;
  }

  i64(v: bigint): this {
    return this.u64(v);
  }

  bytes(data: Uint8Array): this {
    this.parts.push(data);
    return this;
  }

  fixed32(data: Uint8Array): this {
    if (data.length !== 32) throw new Error('Hash must be 32 bytes.');
    this.parts.push(data);
    return this;
  }

  varint(v: number): this {
    if (v < 0 || !Number.isSafeInteger(v)) throw new Error('Invalid varint value.');
    if (v < 0xfd) return this.u8(v);
    if (v <= 0xffff) {
      this.u8(0xfd);
      this.parts.push(Uint8Array.of(v & 0xff, (v >>> 8) & 0xff));
      return this;
    }
    if (v <= 0xffffffff) {
      this.u8(0xfe);
      return this.u32(v);
    }
    return this.u8(0xff).u64(BigInt(v));
  }

  varbytes(data: Uint8Array): this {
    return this.varint(data.length).bytes(data);
  }

  varstr(text: string): this {
    return this.varbytes(new TextEncoder().encode(text));
  }

  finish(): Uint8Array {
    return concatBytes(...this.parts);
  }
}

export interface P2PMessage {
  command: string;
  payload: Uint8Array;
}

export function frameMessage(command: string, payload: Uint8Array = new Uint8Array(0)): Uint8Array {
  const cmd = new Uint8Array(12);
  for (let i = 0; i < command.length && i < 12; i++) cmd[i] = command.charCodeAt(i) & 0x7f;
  const header = new Uint8Array(24);
  header.set(MAINNET_MAGIC, 0);
  header.set(cmd, 4);
  new DataView(header.buffer).setUint32(16, payload.length, true);
  header.set(sha256d(payload).slice(0, 4), 20);
  return concatBytes(header, payload);
}

/** Incremental parser for LiteDoge P2P frames. */
export class MessageParser {
  private buffer: Uint8Array = new Uint8Array(0);

  push(chunk: Uint8Array): P2PMessage[] {
    this.buffer = this.buffer.length ? concatBytes(this.buffer, chunk) : chunk.slice();
    const out: P2PMessage[] = [];
    while (this.buffer.length >= 24) {
      for (let i = 0; i < 4; i++) {
        if (this.buffer[i] !== MAINNET_MAGIC[i]) throw new Error('Unexpected network magic. This peer is not on LiteDoge mainnet.');
      }
      let cmd = '';
      for (let i = 4; i < 16; i++) {
        const c = this.buffer[i];
        if (c === 0) break;
        if (c < 0x20 || c > 0x7e) throw new Error('Peer sent a malformed message header.');
        cmd += String.fromCharCode(c);
      }
      const length = new DataView(this.buffer.buffer, this.buffer.byteOffset + 16, 4).getUint32(0, true);
      if (length > MAX_P2P_PAYLOAD) throw new Error('Peer sent an oversized message.');
      if (this.buffer.length < 24 + length) break;
      const payload = this.buffer.slice(24, 24 + length);
      const expected = this.buffer.slice(20, 24);
      const actual = sha256d(payload).slice(0, 4);
      for (let i = 0; i < 4; i++) {
        if (expected[i] !== actual[i]) throw new Error('Peer sent a message with a bad checksum.');
      }
      out.push({ command: cmd, payload });
      this.buffer = this.buffer.slice(24 + length);
    }
    return out;
  }

  reset(): void {
    this.buffer = new Uint8Array(0);
  }
}

export interface PeerAddress {
  time?: number;
  services: bigint;
  ip: Uint8Array;
  port: number;
}

export interface VersionInfo {
  version: number;
  services: bigint;
  timestamp: number;
  addrRecv: PeerAddress;
  addrFrom: PeerAddress;
  nonce: bigint;
  userAgent: string;
  startHeight: number;
}

function writeEmptyAddress(w: ProtoWriter, port: number, withTime: boolean): void {
  if (withTime) w.u32(Math.floor(Date.now() / 1000));
  w.u64(0n).bytes(new Uint8Array(16)).u16be(port);
}

function readAddress(r: ProtoReader, withTime: boolean): PeerAddress {
  const time = withTime ? r.u32() : undefined;
  const services = r.u64();
  const ip = r.bytes(16);
  const port = r.u16be();
  return { time, services, ip, port };
}

/**
 * Version payload as serialized by LiteDoge Core 3.6.0.1. Before the version
 * handshake completes the peer serializes addresses at stream version 209, so
 * CAddress has no nTime field (26 bytes).
 */
export function encodeVersionPayload(params: { startHeight: number; nonce: bigint; userAgent?: string }): Uint8Array {
  const w = new ProtoWriter();
  w.i32(PROTOCOL_VERSION);
  w.u64(0n); // services: client only
  w.i64(BigInt(Math.floor(Date.now() / 1000)));
  writeEmptyAddress(w, P2P_PORT, false);
  writeEmptyAddress(w, P2P_PORT, false);
  w.u64(params.nonce);
  w.varstr(params.userAgent || '/LiteDogePocket:1.0.0/');
  w.i32(params.startHeight);
  return w.finish();
}

export function parseVersionPayload(payload: Uint8Array): VersionInfo {
  const probe = new ProtoReader(payload);
  const version = probe.i32();
  const services = probe.u64();
  const timestamp = Number(probe.i64());
  const baseOffset = probe.offset;

  for (const withTime of [false, true]) {
    try {
      const r = new ProtoReader(payload);
      r.offset = baseOffset;
      const addrRecv = readAddress(r, withTime);
      const addrFrom = readAddress(r, withTime);
      const nonce = r.u64();
      const userAgent = new TextDecoder().decode(r.varbytes());
      let startHeight = 0;
      if (r.remaining >= 4) startHeight = r.i32();
      if (r.remaining !== 0) throw new Error('Trailing bytes.');
      return { version, services, timestamp, addrRecv, addrFrom, nonce, userAgent, startHeight };
    } catch {
      // Try the other address layout.
    }
  }
  throw new Error('Peer sent a malformed version message.');
}

export function encodeVerackPayload(): Uint8Array {
  return new Uint8Array(0);
}

/**
 * getheaders payload. CBlockLocator serializes its stream version first, so
 * the wire layout is: int32 version, varint count, hashes, hashStop.
 */
export function encodeGetHeaders(locator: string[], hashStop?: string): Uint8Array {
  if (!locator.length) throw new Error('Locator must contain at least one hash.');
  const w = new ProtoWriter();
  w.i32(PROTOCOL_VERSION);
  w.varint(locator.length);
  for (const hash of locator) w.bytes(hashToWire(hash));
  w.bytes(hashStop ? hashToWire(hashStop) : new Uint8Array(32));
  return w.finish();
}

export function encodeGetData(type: number, hashes: string[]): Uint8Array {
  const w = new ProtoWriter();
  w.varint(hashes.length);
  for (const hash of hashes) {
    w.i32(type);
    w.bytes(hashToWire(hash));
  }
  return w.finish();
}

export function encodeLocationInventory(type: number, hashes: string[]): Uint8Array {
  return encodeGetData(type, hashes);
}

export function encodePing(nonce: bigint): Uint8Array {
  return new ProtoWriter().u64(nonce).finish();
}

export function parsePing(payload: Uint8Array): bigint {
  return new ProtoReader(payload).u64();
}

export function parseInv(payload: Uint8Array): { type: number; hash: string }[] {
  const r = new ProtoReader(payload);
  const count = r.varint();
  if (count > 50_000) throw new Error('Peer sent a very large inventory list.');
  const out: { type: number; hash: string }[] = [];
  for (let i = 0; i < count; i++) {
    const type = r.i32();
    const hash = wireToHash(r.bytes(32));
    out.push({ type, hash });
  }
  return out;
}

export function parseTxMessage(payload: Uint8Array): Uint8Array {
  return payload;
}

export interface RejectInfo {
  message: string;
  code: number;
  reason: string;
  /** Display hex of the rejected item hash (for example a txid), when present. */
  data?: string;
}

/** Parse a P2P `reject` message: varstr message, u8 code, varstr reason, optional 32-byte hash. */
export function parseRejectPayload(payload: Uint8Array): RejectInfo {
  const r = new ProtoReader(payload);
  const decoder = new TextDecoder();
  const message = decoder.decode(r.varbytes());
  const code = r.u8();
  const reason = decoder.decode(r.varbytes());
  let data: string | undefined;
  if (r.remaining >= 32) data = wireToHash(r.bytes(32));
  return { message, code, reason, data };
}

export interface HeaderInfo {
  raw: Uint8Array;
  version: number;
  prevHash: string;
  merkleRoot: string;
  time: number;
  bits: number;
  nonce: number;
  hash: string;
}

/** LiteDoge block hash: double SHA-256 for version > 6, scrypt(1024,1,1) for old blocks. */
export async function computeHeaderHash(rawHeader: Uint8Array, version: number): Promise<string> {
  if (rawHeader.length !== 80) throw new Error('A block header must be 80 bytes.');
  if (version > 6) return wireToHash(sha256d(rawHeader));
  const digest = await scryptAsync(rawHeader, rawHeader, { N: 1024, r: 1, p: 1, dkLen: 32, maxmem: 64 * 1024 * 1024 });
  return wireToHash(digest);
}

export async function parseHeader(raw80: Uint8Array): Promise<HeaderInfo> {
  if (raw80.length !== 80) throw new Error('A block header must be 80 bytes.');
  const r = new ProtoReader(raw80);
  const version = r.i32();
  // LiteDoge Core CURRENT_VERSION is 7. Older proof-of-work blocks use versions 1-6.
  if (version < 1 || version > 7) throw new Error('Peer sent a block header with an unknown version.');
  const prevHash = wireToHash(r.bytes(32));
  const merkleRoot = wireToHash(r.bytes(32));
  const time = r.u32();
  const bits = r.u32();
  const nonce = r.u32();
  const hash = await computeHeaderHash(raw80, version);
  return { raw: raw80.slice(), version, prevHash, merkleRoot, time, bits, nonce, hash };
}

/** Parse a `headers` payload. Handles LiteDoge's 82-byte entries (80 + two zero varints). */
export async function parseHeadersPayload(payload: Uint8Array): Promise<HeaderInfo[]> {
  const head = new ProtoReader(payload);
  const count = head.varint();
  if (count > 4000) throw new Error('Peer sent too many headers.');
  if (count === 0) {
    if (head.remaining !== 0) throw new Error('Peer sent a malformed empty headers message.');
    return [];
  }

  let raws: Uint8Array[] | null = null;
  for (const extra of [2, 1, 0]) {
    try {
      const r = new ProtoReader(payload);
      const c = r.varint();
      const list: Uint8Array[] = [];
      for (let i = 0; i < c; i++) {
        list.push(r.bytes(80));
        for (let j = 0; j < extra; j++) {
          const v = r.varint();
          if (v !== 0) throw new Error('Unexpected block body in headers message.');
        }
      }
      if (r.remaining !== 0) throw new Error('Trailing bytes in headers message.');
      raws = list;
      break;
    } catch {
      // Try another entry layout.
    }
  }
  if (!raws) throw new Error('Peer sent a malformed headers message.');

  const out: HeaderInfo[] = [];
  for (const raw of raws) out.push(await parseHeader(raw));
  return out;
}

/** Encode headers in LiteDoge's wire layout (80 bytes + tx count 0 + signature length 0). */
export function encodeHeadersPayload(rawHeaders: Uint8Array[], extraZeros = 2): Uint8Array {
  const w = new ProtoWriter();
  w.varint(rawHeaders.length);
  for (const raw of rawHeaders) {
    if (raw.length !== 80) throw new Error('Header must be 80 bytes.');
    w.bytes(raw);
    for (let i = 0; i < extraZeros; i++) w.u8(0);
  }
  return w.finish();
}

export interface ParsedTx {
  version: number;
  time: number;
  inputs: { txid: string; vout: number; sequence: number; scriptSig: Uint8Array }[];
  outputs: { valueSat: bigint; script: Uint8Array }[];
  lockTime: number;
  raw: Uint8Array;
  txid: string;
  weight: number;
}

export function readTx(r: ProtoReader): ParsedTx {
  const start = r.offset;
  const version = r.i32();
  const time = r.u32();
  const nIn = r.varint();
  if (nIn > 20_000) throw new Error('Transaction has too many inputs.');
  const inputs: ParsedTx['inputs'] = [];
  for (let i = 0; i < nIn; i++) {
    const txid = wireToHash(r.bytes(32));
    const vout = r.u32();
    const scriptSig = r.varbytes();
    const sequence = r.u32();
    inputs.push({ txid, vout, sequence, scriptSig });
  }
  const nOut = r.varint();
  if (nOut > 20_000) throw new Error('Transaction has too many outputs.');
  const outputs: ParsedTx['outputs'] = [];
  for (let i = 0; i < nOut; i++) {
    const valueSat = r.u64();
    const script = r.varbytes();
    outputs.push({ valueSat, script });
  }
  const lockTime = r.u32();
  const raw = r.data.slice(start, r.offset);
  const txid = wireToHash(sha256d(raw));
  return { version, time, inputs, outputs, lockTime, raw, txid, weight: raw.length };
}

/** Parse a transaction from raw bytes (Peercoin layout with nTime). */
export function parseRawTx(raw: Uint8Array): ParsedTx {
  const r = new ProtoReader(raw);
  const tx = readTx(r);
  if (r.remaining !== 0) throw new Error('Unexpected extra bytes in transaction.');
  return tx;
}

/** Merkle root in display hex from transaction hashes in wire byte order. */
export function merkleRootFromHashes(txHashesWire: Uint8Array[]): string {
  if (!txHashesWire.length) return '0'.repeat(64);
  let level: Uint8Array[] = txHashesWire.map((h) => h.slice());
  while (level.length > 1) {
    const next: Uint8Array[] = [];
    for (let i = 0; i < level.length; i += 2) {
      const left = level[i];
      const right = level[i + 1] || level[i];
      next.push(sha256d(concatBytes(left, right)));
    }
    level = next;
  }
  return wireToHash(level[0]);
}

export function txHashWire(tx: ParsedTx): Uint8Array {
  return hashToWire(tx.txid);
}

export function computeMerkleRoot(txs: ParsedTx[]): string {
  return merkleRootFromHashes(txs.map(txHashWire));
}

export interface ParsedBlock {
  header: HeaderInfo;
  txs: ParsedTx[];
  merkleRootOk: boolean;
}

export async function parseBlockPayload(payload: Uint8Array): Promise<ParsedBlock> {
  if (payload.length < 81) throw new Error('Peer sent a truncated block.');
  const r = new ProtoReader(payload);
  const rawHeader = r.bytes(80);
  const header = await parseHeader(rawHeader);
  const nTx = r.varint();
  if (nTx === 0 || nTx > 100_000) throw new Error('Peer sent a block with an invalid transaction count.');
  const txs: ParsedTx[] = [];
  for (let i = 0; i < nTx; i++) {
    if (r.remaining < 10) throw new Error('Peer sent a truncated block.');
    txs.push(readTx(r));
  }
  // Anything left is the coinstake block signature (not needed for scanning).
  const merkleRootOk = computeMerkleRoot(txs) === header.merkleRoot;
  return { header, txs, merkleRootOk };
}

/** Build a block payload from an 80-byte header, raw txs and an optional block signature. */
export function encodeBlockPayload(rawHeader: Uint8Array, rawTxs: Uint8Array[], signature: Uint8Array = new Uint8Array(0)): Uint8Array {
  const w = new ProtoWriter();
  w.bytes(rawHeader).varint(rawTxs.length);
  for (const raw of rawTxs) w.bytes(raw);
  if (signature.length) w.varbytes(signature);
  return w.finish();
}
