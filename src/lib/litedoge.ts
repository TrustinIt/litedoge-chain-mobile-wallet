import { secp256k1 } from '@noble/curves/secp256k1';
import { sha256 } from '@noble/hashes/sha2.js';
import { ripemd160 } from '@noble/hashes/legacy.js';
import { base58check } from '@scure/base';

/** LiteDoge Chain mainnet parameters (LDOGE/LDOGE src/chainparams.cpp, v3.6.0.1). */
export const LDOGE = {
  name: 'LiteDoge',
  ticker: 'LDOGE',
  decimals: 8,
  coin: 100_000_000n,
  pubKeyHash: 0x5a as const,
  scriptHash: 0x08 as const,
  wif: 0xab as const,
  p2pPort: 17014,
  rpcPort: 17015,
  protocolVersion: 60069,
  messageStart: new Uint8Array([0x65, 0x44, 0x15, 0x06]),
  blockTimeSeconds: 64,
  coinbaseMaturity: 501,
  /** 0.1 LDOGE per 1,000 bytes or part, after block 594,999. */
  feePerKb: 10_000_000n,
  /** Change below 0.1 LDOGE is added to the fee. */
  dust: 10_000_000n,
  checkpoint: {
    height: 5_525_000,
    hash: 'e7db613c916682d879a48128dad2d9b4fcb4c8d938a3269d3ed87d9c710b4483',
    source: 'LiteDoge Core src/checkpoints.cpp (nerdlabs-dev/LDOGE-DEV-2 3.6.1.10)',
  },
  genesisHash: '0000032101032f27e7cdddb1196353f7fc9e1b6294717432135add95534f67c6',
  derivationPath: "m/44'/2147483647'/0'",
} as const;

export type NetworkName = 'main';

const b58c = base58check(sha256);
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out;
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.startsWith('0x') ? hex.slice(2) : hex;
  if (clean.length % 2 !== 0 || /[^0-9a-fA-F]/.test(clean)) throw new Error('Invalid hex string');
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

export function reverseBytes(bytes: Uint8Array): Uint8Array {
  return Uint8Array.from(bytes).reverse();
}

export function sha256d(data: Uint8Array): Uint8Array {
  return sha256(sha256(data));
}

export function hash160(data: Uint8Array): Uint8Array {
  return ripemd160(sha256(data));
}

export function pubkeyToAddress(pubkey: Uint8Array): string {
  return b58c.encode(concatBytes(new Uint8Array([LDOGE.pubKeyHash]), hash160(pubkey)));
}

export function hash160ToAddress(hash: Uint8Array): string {
  if (hash.length !== 20) throw new Error('Hash160 must be 20 bytes');
  return b58c.encode(concatBytes(new Uint8Array([LDOGE.pubKeyHash]), hash));
}

export function p2pkhScript(address: string): Uint8Array {
  const decoded = decodeAddress(address);
  return concatBytes(new Uint8Array([0x76, 0xa9, 0x14]), decoded.hash160, new Uint8Array([0x88, 0xac]));
}

/** P2PKH script from a raw 20-byte hash160. */
export function p2pkhScriptFromHash(hash160Bytes: Uint8Array): Uint8Array {
  if (hash160Bytes.length !== 20) throw new Error('Hash160 must be 20 bytes');
  return concatBytes(new Uint8Array([0x76, 0xa9, 0x14]), hash160Bytes, new Uint8Array([0x88, 0xac]));
}

export function decodeAddress(address: string): { version: number; hash160: Uint8Array } {
  let payload: Uint8Array;
  try {
    payload = b58c.decode(address.trim());
  } catch {
    throw new Error('This is not a valid LiteDoge address.');
  }
  if (payload.length !== 21) throw new Error('This is not a valid LiteDoge address.');
  const version = payload[0];
  const hash160Bytes = payload.slice(1);
  if (version === LDOGE.scriptHash) {
    throw new Error('This is a shared (script) address. This wallet only sends to normal D… addresses.');
  }
  if (version !== LDOGE.pubKeyHash) throw new Error('This address is not on LiteDoge Chain mainnet.');
  return { version, hash160: hash160Bytes };
}

export function isValidAddress(address: string): boolean {
  try {
    decodeAddress(address);
    return true;
  } catch {
    return false;
  }
}

/** Parse the linked scriptPubKey of an address into its hash160, or null when it is not P2PKH. */
export function p2pkhHashFromScript(script: Uint8Array): Uint8Array | null {
  if (
    script.length === 25 &&
    script[0] === 0x76 &&
    script[1] === 0xa9 &&
    script[2] === 0x14 &&
    script[23] === 0x88 &&
    script[24] === 0xac
  ) {
    return script.slice(3, 23);
  }
  return null;
}

/** Decode a compressed (52 chars) or uncompressed (51 chars) LiteDoge WIF private key. */
export function decodeWif(wif: string): { privateKey: Uint8Array; compressed: boolean; address: string; publicKey: Uint8Array } {
  let payload: Uint8Array;
  try {
    payload = b58c.decode(wif.trim());
  } catch {
    throw new Error('This is not a valid private key (WIF).');
  }
  if (payload.length !== 33 && payload.length !== 34) throw new Error('This is not a valid private key (WIF).');
  if (payload[0] !== LDOGE.wif) throw new Error('This private key is not for LiteDoge Chain mainnet.');
  let compressed = false;
  if (payload.length === 34) {
    if (payload[33] !== 0x01) throw new Error('This private key has an unknown format.');
    compressed = true;
  }
  const privateKey = payload.slice(1, 33);
  if (!secp256k1.utils.isValidPrivateKey(privateKey)) throw new Error('This private key is not valid.');
  const publicKey = secp256k1.getPublicKey(privateKey, compressed);
  return { privateKey, compressed, publicKey, address: pubkeyToAddress(publicKey) };
}

export function encodeWif(privateKey: Uint8Array, compressed = true): string {
  return b58c.encode(concatBytes(new Uint8Array([LDOGE.wif]), privateKey, compressed ? new Uint8Array([0x01]) : new Uint8Array()));
}

export function publicKeyToWifAddress(publicKey: Uint8Array): string {
  return pubkeyToAddress(publicKey);
}

/** Parse a user amount string (up to 8 decimals) into satoshis without floating point. */
export function parseLdogeToSat(input: string): bigint {
  const value = input.trim().replace(/,/g, '');
  if (!/^\d+(\.\d{0,8})?$/.test(value)) throw new Error('Enter an amount with up to 8 decimals.');
  const [whole, frac = ''] = value.split('.');
  const sat = BigInt(whole) * LDOGE.coin + BigInt((frac + '00000000').slice(0, 8));
  if (sat <= 0n) throw new Error('Enter an amount greater than zero.');
  return sat;
}

export function formatLdoge(sat: bigint, opts: { trim?: boolean; minDecimals?: number; maxDecimals?: number } = {}): string {
  const { trim = true, minDecimals = 2, maxDecimals = 8 } = opts;
  const negative = sat < 0n;
  const abs = negative ? -sat : sat;
  const whole = abs / LDOGE.coin;
  let frac = (abs % LDOGE.coin).toString().padStart(8, '0').slice(0, maxDecimals);
  if (trim) {
    while (frac.length > minDecimals && frac.endsWith('0')) frac = frac.slice(0, -1);
  }
  const wholeStr = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${negative ? '-' : ''}${wholeStr}${frac.length ? '.' + frac : ''}`;
}

export function formatLdogeExact(sat: bigint): string {
  const negative = sat < 0n;
  const abs = negative ? -sat : sat;
  return `${negative ? '-' : ''}${abs / LDOGE.coin}.${(abs % LDOGE.coin).toString().padStart(8, '0')}`;
}

export function shortAddress(address: string, lead = 8, tail = 6): string {
  if (address.length <= lead + tail + 1) return address;
  return `${address.slice(0, lead)}…${address.slice(-tail)}`;
}

export function shortTxid(txid: string): string {
  return txid.length > 20 ? `${txid.slice(0, 10)}…${txid.slice(-8)}` : txid;
}

/** Fee rule from LiteDoge Core: (1 + floor(bytes / 1000)) * 0.1 LDOGE. */
export function feeForSize(bytes: number): bigint {
  return (1n + BigInt(Math.floor(bytes / 1000))) * LDOGE.feePerKb;
}

/** Typical compressed P2PKH input: 32 + 4 + 1 + (1 + 72 + 1 + 33) + 4 = 148 bytes. */
export const ESTIMATED_INPUT_BYTES = 149;
export const ESTIMATED_OUTPUT_BYTES = 34;

export function varIntLength(n: number): number {
  if (n < 0xfd) return 1;
  if (n <= 0xffff) return 3;
  if (n <= 0xffffffff) return 5;
  return 9;
}

export function estimateTxSize(nIn: number, nOut: number): number {
  // version(4) + time(4) + vin count + inputs + vout count + outputs + locktime(4)
  return 4 + 4 + varIntLength(nIn) + nIn * ESTIMATED_INPUT_BYTES + varIntLength(nOut) + nOut * ESTIMATED_OUTPUT_BYTES + 4;
}

export interface Writer {
  bytes: number[];
}

export function writeU8(w: Writer, v: number): void {
  w.bytes.push(v & 0xff);
}

export function writeU16LE(w: Writer, v: number): void {
  w.bytes.push(v & 0xff, (v >>> 8) & 0xff);
}

export function writeU32LE(w: Writer, v: number): void {
  w.bytes.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
}

export function writeI32LE(w: Writer, v: number): void {
  writeU32LE(w, v >>> 0);
}

export function writeU64LE(w: Writer, v: bigint): void {
  if (v < 0n || v > 0xffffffffffffffffn) throw new Error('uint64 out of range');
  for (let i = 0n; i < 8n; i++) w.bytes.push(Number((v >> (8n * i)) & 0xffn));
}

export function writeVarInt(w: Writer, n: number): void {
  if (n < 0xfd) {
    writeU8(w, n);
  } else if (n <= 0xffff) {
    writeU8(w, 0xfd);
    writeU16LE(w, n);
  } else if (n <= 0xffffffff) {
    writeU8(w, 0xfe);
    writeU32LE(w, n);
  } else {
    writeU8(w, 0xff);
    writeU64LE(w, BigInt(n));
  }
}

export function writeBytes(w: Writer, data: Uint8Array): void {
  for (const b of data) w.bytes.push(b);
}

export function writeVarBytes(w: Writer, data: Uint8Array): void {
  writeVarInt(w, data.length);
  writeBytes(w, data);
}

export function pushData(w: Writer, data: Uint8Array): void {
  if (data.length >= 0x4c) throw new Error('Push is too large for this wallet');
  writeU8(w, data.length);
  writeBytes(w, data);
}

export class Reader {
  offset = 0;
  constructor(private readonly data: Uint8Array) {}

  get remaining(): number {
    return this.data.length - this.offset;
  }

  ensure(n: number): void {
    if (n < 0 || this.offset + n > this.data.length) throw new Error('Unexpected end of data');
  }

  readU8(): number {
    this.ensure(1);
    return this.data[this.offset++];
  }

  readU16LE(): number {
    this.ensure(2);
    const v = this.data[this.offset] | (this.data[this.offset + 1] << 8);
    this.offset += 2;
    return v;
  }

  readU32LE(): number {
    this.ensure(4);
    const d = this.data;
    const o = this.offset;
    this.offset += 4;
    return (d[o] | (d[o + 1] << 8) | (d[o + 2] << 16) | (d[o + 3] << 24)) >>> 0;
  }

  readI32LE(): number {
    return this.readU32LE() | 0;
  }

  readU64LE(): bigint {
    this.ensure(8);
    let v = 0n;
    for (let i = 0; i < 8; i++) v |= BigInt(this.data[this.offset + i]) << BigInt(8 * i);
    this.offset += 8;
    return v;
  }

  readBytes(n: number): Uint8Array {
    this.ensure(n);
    const out = this.data.slice(this.offset, this.offset + n);
    this.offset += n;
    return out;
  }

  readVarInt(): number {
    const first = this.readU8();
    if (first < 0xfd) return first;
    if (first === 0xfd) return this.readU16LE();
    if (first === 0xfe) return this.readU32LE();
    const big = this.readU64LE();
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('VarInt too large');
    return Number(big);
  }

  readVarBytes(): Uint8Array {
    const len = this.readVarInt();
    return this.readBytes(len);
  }
}

export interface TxInput {
  txid: string;
  vout: number;
  scriptSig: Uint8Array;
  sequence: number;
}

export interface TxOutput {
  valueSat: bigint;
  scriptPubKey: Uint8Array;
}

export interface LiteDogeTx {
  version: number;
  time: number;
  inputs: TxInput[];
  outputs: TxOutput[];
  lockTime: number;
}

export function serializeTx(tx: LiteDogeTx): Uint8Array {
  const w: Writer = { bytes: [] };
  writeI32LE(w, tx.version);
  writeU32LE(w, tx.time);
  writeVarInt(w, tx.inputs.length);
  for (const input of tx.inputs) {
    writeBytes(w, reverseBytes(hexToBytes(input.txid)));
    writeU32LE(w, input.vout);
    writeVarBytes(w, input.scriptSig);
    writeU32LE(w, input.sequence);
  }
  writeVarInt(w, tx.outputs.length);
  for (const output of tx.outputs) {
    writeU64LE(w, output.valueSat);
    writeVarBytes(w, output.scriptPubKey);
  }
  writeU32LE(w, tx.lockTime);
  return Uint8Array.from(w.bytes);
}

export function txidFromRaw(raw: Uint8Array): string {
  return bytesToHex(reverseBytes(sha256d(raw)));
}

export function parseTx(raw: Uint8Array): LiteDogeTx & { txid: string } {
  const r = new Reader(raw);
  const version = r.readI32LE();
  const time = r.readU32LE();
  const nIn = r.readVarInt();
  const inputs: TxInput[] = [];
  for (let i = 0; i < nIn; i++) {
    const hash = r.readBytes(32);
    const vout = r.readU32LE();
    const scriptSig = r.readVarBytes();
    const sequence = r.readU32LE();
    inputs.push({ txid: bytesToHex(reverseBytes(hash)), vout, scriptSig, sequence });
  }
  const nOut = r.readVarInt();
  const outputs: TxOutput[] = [];
  for (let i = 0; i < nOut; i++) {
    const valueSat = r.readU64LE();
    const scriptPubKey = r.readVarBytes();
    outputs.push({ valueSat, scriptPubKey });
  }
  const lockTime = r.readU32LE();
  return { version, time, inputs, outputs, lockTime, txid: txidFromRaw(raw) };
}

/**
 * Legacy LiteDoge signature hash. It uses the Peercoin-style transaction layout:
 * nVersion, nTime, vin, vout, nLockTime, followed by the 4-byte hash type.
 */
export function signatureHash(tx: LiteDogeTx, inputIndex: number, prevOutScript: Uint8Array, hashType = 1): Uint8Array {
  const inputs = tx.inputs.map((input, i) => ({
    ...input,
    scriptSig: i === inputIndex ? prevOutScript : new Uint8Array(),
  }));
  const body = serializeTx({ ...tx, inputs });
  const w: Writer = { bytes: [] };
  writeU32LE(w, hashType);
  return sha256d(concatBytes(body, Uint8Array.from(w.bytes)));
}

function derSignatureWithType(sig: Uint8Array, hashType: number): Uint8Array {
  return concatBytes(sig, new Uint8Array([hashType]));
}

export function verifyInputSignature(tx: LiteDogeTx, inputIndex: number, address: string): boolean {
  const input = tx.inputs[inputIndex];
  const r = new Reader(input.scriptSig);
  const sigWithType = r.readVarBytes();
  const pubkey = r.readVarBytes();
  if (sigWithType.length < 2) return false;
  const hashType = sigWithType[sigWithType.length - 1];
  const der = sigWithType.slice(0, -1);
  const sig = secp256k1.Signature.fromDER(der);
  const hash = signatureHash(tx, inputIndex, p2pkhScript(address), hashType);
  return secp256k1.verify(sig.toCompactRawBytes(), hash, pubkey, { lowS: false });
}

export interface SpendableUtxo {
  txid: string;
  vout: number;
  valueSat: bigint;
  address: string;
  height?: number;
  coinbase?: boolean;
}

export interface KeyMaterial {
  privateKey: Uint8Array;
  compressed: boolean;
}

export interface BuiltTransaction {
  rawHex: string;
  raw: Uint8Array;
  txid: string;
  feeSat: bigint;
  amountSat: bigint;
  changeSat: bigint;
  inputs: SpendableUtxo[];
  outputs: { address: string; valueSat: bigint }[];
}

export class InsufficientFundsError extends Error {
  constructor(public readonly availableSat: bigint, public readonly neededSat: bigint) {
    super('Not enough spendable LDOGE for this payment and the network fee.');
  }
}

/**
 * Select coins, calculate the LiteDoge fee, and sign a P2PKH transaction locally.
 * No key material leaves this function.
 */
export function buildSignedTransaction(params: {
  utxos: SpendableUtxo[];
  recipient: string;
  amountSat: bigint;
  changeAddress: string;
  getKey: (address: string) => KeyMaterial | null;
  nowSeconds?: number;
  /** Extra fee on top of the normal network fee, in satoshis. Used when a failed payment is sent again. */
  feeBoostSat?: bigint;
}): BuiltTransaction {
  const { utxos, recipient, amountSat, changeAddress, getKey } = params;
  if (amountSat <= 0n) throw new Error('Enter an amount greater than zero.');
  decodeAddress(recipient);
  decodeAddress(changeAddress);

  const eligible = utxos
    .filter((u) => u.valueSat > 0n)
    .slice()
    .sort((a, b) => (a.valueSat === b.valueSat ? 0 : a.valueSat > b.valueSat ? -1 : 1));
  const now = params.nowSeconds ?? Math.floor(Date.now() / 1000);
  let feeBuffer = params.feeBoostSat && params.feeBoostSat > 0n ? params.feeBoostSat : 0n;

  for (let attempt = 0; attempt < 4; attempt++) {
    const selected: SpendableUtxo[] = [];
    let totalIn = 0n;
    const feeTarget = (nIn: number) => feeForSize(estimateTxSize(nIn, 2)) + feeBuffer;
    for (const utxo of eligible) {
      selected.push(utxo);
      totalIn += utxo.valueSat;
      if (totalIn >= amountSat + feeTarget(selected.length)) break;
    }
    if (selected.length === 0 || totalIn < amountSat + feeTarget(selected.length)) {
      const available = eligible.reduce((sum, u) => sum + u.valueSat, 0n);
      throw new InsufficientFundsError(available, amountSat + feeTarget(Math.max(1, selected.length)));
    }

    let feeSat = feeTarget(selected.length);
    let changeSat = totalIn - amountSat - feeSat;
    const includeChange = changeSat >= LDOGE.dust;
    if (!includeChange) {
      // Small leftovers become the fee, as with other UTXO wallets.
      changeSat = 0n;
      feeSat = totalIn - amountSat;
    }

    const outputs: { address: string; valueSat: bigint }[] = [{ address: recipient, valueSat: amountSat }];
    if (includeChange) outputs.push({ address: changeAddress, valueSat: changeSat });

    const baseTx: LiteDogeTx = {
      version: 1,
      time: now,
      inputs: selected.map((u) => ({ txid: u.txid, vout: u.vout, scriptSig: new Uint8Array(), sequence: 0xffffffff })),
      outputs: outputs.map((o) => ({ valueSat: o.valueSat, scriptPubKey: p2pkhScript(o.address) })),
      lockTime: 0,
    };

    const signedInputs: TxInput[] = [];
    for (let i = 0; i < selected.length; i++) {
      const utxo = selected[i];
      const key = getKey(utxo.address);
      if (!key) throw new Error(`No key is available for input address ${utxo.address}.`);
      const publicKey = secp256k1.getPublicKey(key.privateKey, key.compressed);
      const prevOutScript = p2pkhScript(utxo.address);
      const hash = signatureHash(baseTx, i, prevOutScript, 1);
      const sig = secp256k1.sign(hash, key.privateKey, { lowS: true });
      const sigWithType = derSignatureWithType(sig.toDERRawBytes(), 1);
      const w: Writer = { bytes: [] };
      pushData(w, sigWithType);
      pushData(w, publicKey);
      signedInputs.push({
        txid: utxo.txid,
        vout: utxo.vout,
        scriptSig: Uint8Array.from(w.bytes),
        sequence: 0xffffffff,
      });
    }

    const signedTx: LiteDogeTx = { ...baseTx, inputs: signedInputs };
    const raw = serializeTx(signedTx);
    const requiredFee = feeForSize(raw.length);
    if (requiredFee > feeSat) {
      // Imported uncompressed keys (or unusual signature sizes) can need a few more bytes. Add the difference.
      feeBuffer += requiredFee - feeSat;
      continue;
    }
    return {
      rawHex: bytesToHex(raw),
      raw,
      txid: txidFromRaw(raw),
      feeSat,
      amountSat,
      changeSat,
      inputs: selected,
      outputs,
    };
  }
  throw new Error('Could not build a transaction with a valid fee.');
}

/** Merkle root in internal byte order from transaction hashes in internal byte order. */
export function computeMerkleRoot(txHashesInternal: Uint8Array[]): Uint8Array {
  if (txHashesInternal.length === 0) return new Uint8Array(32);
  let level: Uint8Array[] = txHashesInternal.map((h) => h.slice());
  while (level.length > 1) {
    const next: Uint8Array[] = [];
    for (let i = 0; i < level.length; i += 2) {
      const left = level[i];
      const right = level[Math.min(i + 1, level.length - 1)];
      next.push(sha256d(concatBytes(left, right)));
    }
    level = next;
  }
  return level[0];
}

/**
 * Find the largest amount that can be sent from the given coins to one recipient
 * while still paying the network fee. Uses the real transaction builder, so the
 * result matches the fee and coin selection of an actual payment.
 */
export function findMaxSendAmount(params: {
  utxos: SpendableUtxo[];
  changeAddress: string;
  getKey: (address: string) => KeyMaterial | null;
  nowSeconds?: number;
  feeBoostSat?: bigint;
}): bigint {
  const eligible = params.utxos.filter((u) => u.valueSat > 0n);
  const total = eligible.reduce((sum, u) => sum + u.valueSat, 0n);
  let low = 1n;
  let high = total;
  let best = 0n;
  const fits = (amountSat: bigint): boolean => {
    try {
      buildSignedTransaction({
        utxos: eligible,
        recipient: params.changeAddress,
        amountSat,
        changeAddress: params.changeAddress,
        getKey: params.getKey,
        nowSeconds: params.nowSeconds,
        feeBoostSat: params.feeBoostSat,
      });
      return true;
    } catch (error) {
      if (error instanceof InsufficientFundsError) return false;
      throw error;
    }
  };
  while (low <= high) {
    const mid = (low + high) >> 1n;
    if (fits(mid)) {
      best = mid;
      low = mid + 1n;
    } else {
      high = mid - 1n;
    }
  }
  return best;
}

/** Format satoshis as a plain decimal string for an amount input (no grouping). */
export function satToInputString(sat: bigint): string {
  const whole = sat / LDOGE.coin;
  let frac = (sat % LDOGE.coin).toString().padStart(8, '0');
  while (frac.endsWith('0')) frac = frac.slice(0, -1);
  return frac.length ? `${whole}.${frac}` : `${whole}`;
}

export function utf8(text: string): Uint8Array {
  return textEncoder.encode(text);
}

export function fromUtf8(bytes: Uint8Array): string {
  return textDecoder.decode(bytes);
}
