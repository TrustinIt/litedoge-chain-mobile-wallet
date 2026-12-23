import { base58check } from '@scure/base';
import { sha256 } from '@noble/hashes/sha2.js';
import { ripemd160 } from '@noble/hashes/legacy.js';

export const COIN = 100_000_000n;
export const FEE_PER_KB = 10_000_000n;
export const COINBASE_MATURITY = 501;
export const PUBKEY_ADDRESS = 0x5a;
export const b58c = base58check(sha256);

export function sha256d(data) {
  return sha256(sha256(data));
}

export function bytesToHex(bytes) {
  let out = '';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out;
}

export function hexToBytes(hex) {
  if (typeof hex !== 'string' || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) {
    throw new Error('Invalid hex data.');
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function reverseBytes(bytes) {
  return Uint8Array.from(bytes).reverse();
}

export function isValidLdogeAddress(address) {
  if (typeof address !== 'string' || address.length < 25 || address.length > 40) return false;
  if (!/^[1-9A-HJ-NP-Za-km-z]+$/.test(address)) return false;
  try {
    const payload = b58c.decode(address);
    return payload.length === 21 && payload[0] === PUBKEY_ADDRESS;
  } catch {
    return false;
  }
}

export function addressFromP2pkhScript(script) {
  if (
    script.length === 25 &&
    script[0] === 0x76 &&
    script[1] === 0xa9 &&
    script[2] === 0x14 &&
    script[23] === 0x88 &&
    script[24] === 0xac
  ) {
    const payload = new Uint8Array(21);
    payload[0] = PUBKEY_ADDRESS;
    payload.set(script.slice(3, 23), 1);
    return b58c.encode(payload);
  }
  return null;
}

class Reader {
  constructor(data) {
    this.data = data;
    this.offset = 0;
  }
  ensure(n) {
    if (this.offset + n > this.data.length) throw new Error('Unexpected end of transaction data.');
  }
  u8() {
    this.ensure(1);
    return this.data[this.offset++];
  }
  u32() {
    this.ensure(4);
    const d = this.data;
    const o = this.offset;
    this.offset += 4;
    return (d[o] | (d[o + 1] << 8) | (d[o + 2] << 16) | (d[o + 3] << 24)) >>> 0;
  }
  u64() {
    this.ensure(8);
    let v = 0n;
    for (let i = 0; i < 8; i++) v |= BigInt(this.data[this.offset + i]) << BigInt(8 * i);
    this.offset += 8;
    return v;
  }
  bytes(n) {
    this.ensure(n);
    const out = this.data.slice(this.offset, this.offset + n);
    this.offset += n;
    return out;
  }
  varint() {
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
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Transaction field is too large.');
    return Number(big);
  }
  varbytes() {
    return this.bytes(this.varint());
  }
}

/** Parse a LiteDoge transaction. LiteDoge uses the Peercoin layout with nTime after nVersion. */
export function parseLdogeTx(raw) {
  const r = new Reader(raw);
  const version = r.u32() | 0;
  const time = r.u32();
  const nIn = r.varint();
  if (nIn > 100_000) throw new Error('Too many inputs.');
  const inputs = [];
  for (let i = 0; i < nIn; i++) {
    const hash = r.bytes(32);
    const vout = r.u32();
    const scriptSig = r.varbytes();
    const sequence = r.u32();
    inputs.push({ txid: bytesToHex(reverseBytes(hash)), vout, sequence, scriptSig });
  }
  const nOut = r.varint();
  if (nOut > 100_000) throw new Error('Too many outputs.');
  const outputs = [];
  let totalOut = 0n;
  for (let i = 0; i < nOut; i++) {
    const valueSat = r.u64();
    const scriptPubKey = r.varbytes();
    totalOut += valueSat;
    outputs.push({ valueSat, scriptPubKey });
  }
  const lockTime = r.u32();
  if (r.offset !== raw.length) throw new Error('Unexpected extra bytes in transaction.');
  return {
    version,
    time,
    inputs,
    outputs,
    lockTime,
    totalOut,
    txid: bytesToHex(reverseBytes(sha256d(raw))),
  };
}

/** Convert an RPC coin amount (number or decimal string) to satoshis without float arithmetic. */
export function parseCoins(value) {
  let text;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) throw new Error('Invalid coin amount.');
    text = value.toFixed(8);
  } else if (typeof value === 'string') {
    text = value.trim();
  } else {
    throw new Error('Invalid coin amount.');
  }
  if (!/^\d+(\.\d{1,8})?$/.test(text)) {
    // RPC numbers can have more than 8 decimals from float formatting; round to 8.
    const num = Number(text);
    if (!Number.isFinite(num) || num < 0) throw new Error('Invalid coin amount.');
    text = num.toFixed(8);
  }
  const [whole, frac = ''] = text.split('.');
  return BigInt(whole) * COIN + BigInt((frac + '00000000').slice(0, 8));
}

export function feeForSize(bytes) {
  return (1n + BigInt(Math.floor(bytes / 1000))) * FEE_PER_KB;
}

export function hash160(data) {
  return ripemd160(sha256(data));
}
