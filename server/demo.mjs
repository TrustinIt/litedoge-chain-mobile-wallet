import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { addressFromP2pkhScript, hexToBytes, isValidLdogeAddress, parseLdogeTx, reverseBytes, sha256d, bytesToHex } from './tx.mjs';

const BASE_DEMO_HEIGHT = 5_800_000;
const DEMO_SEED_UTXOS = [125_050_000_000n, 32_075_000_000n]; // 1,250.5 + 320.75 LDOGE

function fakeTxid(label) {
  return bytesToHex(reverseBytes(sha256d(new TextEncoder().encode(label))));
}

/**
 * Clearly-labelled demo accounting. It lets the wallet UI and signing flow be
 * tested without real LDOGE. It is never enabled for live chain service mode.
 */
export class DemoLedger {
  constructor({ dataFile = null } = {}) {
    this.dataFile = dataFile;
    this.state = { version: 2, height: BASE_DEMO_HEIGHT, addresses: {}, broadcasts: 0, seeded: false };
    this.load();
    this.advanceClock();
  }

  advanceClock() {
    const elapsed = Math.floor(Date.now() / 64_000) % 100_000;
    this.state.height = Math.max(this.state.height, BASE_DEMO_HEIGHT + elapsed);
  }

  load() {
    if (!this.dataFile || !existsSync(this.dataFile)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.dataFile, 'utf8'));
      if (parsed && parsed.version === 2 && parsed.addresses && typeof parsed.height === 'number') {
        this.state = parsed;
      }
    } catch {
      // Ignore a damaged demo file and start clean.
    }
  }

  save() {
    if (!this.dataFile) return;
    try {
      mkdirSync(dirname(this.dataFile), { recursive: true });
      writeFileSync(this.dataFile, JSON.stringify(this.state), 'utf8');
    } catch {
      // Demo persistence is optional.
    }
  }

  ensureRecord(address) {
    if (!this.state.addresses[address]) this.state.addresses[address] = { utxos: [], history: [] };
    return this.state.addresses[address];
  }

  /** Give a brand-new wallet (its first receive address) spendable demo coins once. */
  seedInitial(address) {
    if (this.state.addresses[address]) return;
    const height = this.state.height;
    const utxos = DEMO_SEED_UTXOS.map((valueSat, i) => ({
      txid: fakeTxid(`demo-seed:${address}:${i}`),
      vout: 0,
      address,
      valueSat: valueSat.toString(),
      height: height - 180 + i * 90,
      time: Math.floor(Date.now() / 1000) - (180 - i * 90) * 64,
      coinbase: false,
    }));
    const history = utxos.map((u) => ({
      txid: u.txid,
      height: u.height,
      time: u.time,
      deltaSat: u.valueSat,
    }));
    this.state.addresses[address] = { utxos, history };
  }

  getStatus() {
    this.advanceClock();
    return {
      available: true,
      syncing: false,
      synced: true,
      nodeConnected: true,
      chainHeight: this.state.height,
      scannedHeight: this.state.height,
      indexStartHeight: BASE_DEMO_HEIGHT,
      progress: 1,
      error: null,
      updatedAt: Date.now(),
    };
  }

  getAddressesData(addresses, limit = 100) {
    this.advanceClock();
    const tip = this.state.height;
    const utxos = [];
    const historyByTxid = new Map();
    const usedAddresses = [];
    let balanceSat = 0n;
    let spendableSat = 0n;
    let immatureSat = 0n;

    // Seed only the first address the service ever sees. The wallet asks in
    // several address chunks, and other addresses (change, new receive
    // addresses, recipients) must start empty.
    if (addresses.length) {
      if (typeof this.state.seeded !== 'boolean') this.state.seeded = Object.keys(this.state.addresses).length > 0;
      if (!this.state.seeded) {
        this.seedInitial(addresses[0]);
        this.state.seeded = true;
      }
    }
    for (const address of addresses) {
      const record = this.state.addresses[address];
      if (!record) continue;
      if (record.utxos.length > 0 || record.history.length > 0) usedAddresses.push(address);
      for (const u of record.utxos) {
        const valueSat = BigInt(u.valueSat);
        const confirmations = Math.max(0, tip - u.height + 1);
        balanceSat += valueSat;
        if (confirmations >= 1) spendableSat += valueSat;
        else immatureSat += valueSat;
        utxos.push({
          txid: u.txid,
          vout: u.vout,
          address: u.address,
          valueSat: valueSat.toString(),
          height: u.height,
          time: u.time,
          confirmations,
          coinbase: false,
          spendable: confirmations >= 1,
        });
      }
      for (const h of record.history) {
        const existing = historyByTxid.get(h.txid);
        if (existing) {
          existing.deltaSat += BigInt(h.deltaSat);
          existing.height = Math.max(existing.height, h.height);
        } else {
          historyByTxid.set(h.txid, { ...h, deltaSat: BigInt(h.deltaSat) });
        }
      }
    }
    this.save();

    const txs = Array.from(historyByTxid.values())
      .filter((tx) => tx.deltaSat !== 0n)
      .sort((a, b) => b.height - a.height || b.time - a.time)
      .slice(0, limit)
      .map((tx) => ({
        txid: tx.txid,
        height: tx.height,
        time: tx.time,
        deltaSat: tx.deltaSat.toString(),
        confirmations: Math.max(0, tip - tx.height + 1),
        pending: false,
      }));
    utxos.sort((a, b) => b.height - a.height || a.vout - b.vout);
    return { balanceSat: balanceSat.toString(), spendableSat: spendableSat.toString(), immatureSat: immatureSat.toString(), utxos, txs, usedAddresses };
  }

  broadcast(rawHex) {
    const raw = hexToBytes(rawHex);
    if (raw.length < 60 || raw.length > 100_000) throw new Error('Invalid transaction size.');
    const tx = parseLdogeTx(raw);
    if (!tx.inputs.length || !tx.outputs.length) throw new Error('Transaction has no inputs or outputs.');
    this.advanceClock();
    this.state.height += 1;
    const height = this.state.height;
    const time = Math.floor(Date.now() / 1000);

    // Find every input in the demo ledger. Several inputs can belong to the same address (for
    // example a coin merge), so remove them by outpoint after all of them are found.
    const spent = [];
    for (const input of tx.inputs) {
      if (spent.some((item) => item.utxo.txid === input.txid && item.utxo.vout === input.vout)) {
        throw new Error('Demo network: an input is used more than once.');
      }
      let found = null;
      for (const [address, record] of Object.entries(this.state.addresses)) {
        const utxo = record.utxos.find((u) => u.txid === input.txid && u.vout === input.vout);
        if (utxo) {
          found = { address, utxo };
          break;
        }
      }
      if (!found) throw new Error('Demo network: an input is missing or was already spent.');
      spent.push(found);
    }

    const deltas = new Map();
    const addDelta = (address, amount) => deltas.set(address, (deltas.get(address) ?? 0n) + amount);
    let totalIn = 0n;
    for (const item of spent) {
      const record = this.state.addresses[item.address];
      const index = record.utxos.findIndex((u) => u.txid === item.utxo.txid && u.vout === item.utxo.vout);
      if (index < 0) throw new Error('Demo network: an input is missing or was already spent.');
      const removed = record.utxos.splice(index, 1)[0];
      totalIn += BigInt(removed.valueSat);
      addDelta(item.address, -BigInt(removed.valueSat));
    }

    let totalOut = 0n;
    const newOutputs = [];
    tx.outputs.forEach((output, index) => {
      const address = addressFromP2pkhScript(output.scriptPubKey);
      if (!address) throw new Error('Demo network only supports standard P2PKH outputs.');
      if (!isValidLdogeAddress(address)) throw new Error('Invalid output address.');
      totalOut += output.valueSat;
      this.ensureRecord(address);
      const utxo = {
        txid: tx.txid,
        vout: index,
        address,
        valueSat: output.valueSat.toString(),
        height,
        time,
        coinbase: false,
      };
      this.state.addresses[address].utxos.push(utxo);
      addDelta(address, output.valueSat);
      newOutputs.push(utxo);
    });
    if (totalIn < totalOut) throw new Error('Demo network: inputs do not cover outputs.');
    const fee = totalIn - totalOut;
    if (fee <= 0n) throw new Error('Demo network: transaction needs a fee.');
    if (fee > 100_00000000n) throw new Error('Demo network: fee is unexpectedly high.');

    for (const [address, delta] of deltas) {
      if (delta === 0n) continue;
      this.ensureRecord(address).history.push({ txid: tx.txid, height, time, deltaSat: delta.toString() });
    }
    // Remember how much this transaction paid, for display only.
    this.state.broadcasts = (this.state.broadcasts || 0) + 1;
    this.save();
    return { txid: tx.txid };
  }
}
