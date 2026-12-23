import { describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { buildSignedTransaction, bytesToHex, encodeWif, formatLdoge, hash160ToAddress, p2pkhHashFromScript, type SpendableUtxo } from '../src/lib/litedoge';
import { WalletKeys } from '../src/lib/wallet';
import { parseRawTx } from '../src/lib/lightnode/protocol';
import { MockChain, makeCoinbaseTx, makeSpendTx, ZERO_HASH, type MockBlock } from './helpers/mockPeer';
// @ts-expect-error - plain ESM server module has no type declarations
import { LiteDogeIndexer } from '../server/indexer.mjs';
// @ts-expect-error - plain ESM server module has no type declarations
import { CoreRpc } from '../server/rpc.mjs';

const ADDR_A = 'dWLEmTQyHgBYV5omvjGPQzE3KMrHzKyjmE';
const ADDR_B = 'dbkL3GxiQU93WfnEwoMkf5LmtzTwxd9YTM';
const PRIV_A = 'c22de4bc71db1c83f10ede9657c8773757bad57862a64d714afb1974f11e3631';

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function wifA(): string {
  return encodeWif(hexToBytes(PRIV_A), true);
}

function fmt(sat: bigint): string {
  return formatLdoge(sat, { minDecimals: 0, maxDecimals: 8 });
}

/** Convert a mock raw block to the verbose JSON that LiteDoge Core RPC returns. */
function toVerboseBlock(block: MockBlock) {
  return {
    hash: block.hash,
    height: block.height,
    time: block.time,
    tx: block.rawTxs.map((raw) => {
      const tx = parseRawTx(raw);
      return {
        txid: tx.txid,
        vin: tx.inputs.map((input) => (input.txid === ZERO_HASH ? { coinbase: '00' } : { txid: input.txid, vout: input.vout })),
        vout: tx.outputs.map((output, n) => {
          const hash160 = p2pkhHashFromScript(output.script);
          return {
            value: Number(output.valueSat) / 1e8,
            n,
            scriptPubKey: hash160 ? { addresses: [hash160ToAddress(hash160)], type: 'pubkeyhash' } : { type: 'nonstandard', hex: '' },
          };
        }),
      };
    }),
  };
}

function fakeRpcFor(chain: MockChain, options: { mempool?: Map<string, string> } = {}) {
  return {
    async call(method: string, params: unknown[] = []) {
      if (method === 'getblockcount') return chain.tip.height;
      if (method === 'getblockhash') {
        const h = Number(params[0]);
        const block = chain.blocks[h];
        if (!block) throw new Error(`Block height out of range: ${h}`);
        return block.hash;
      }
      if (method === 'getblockbynumber') {
        const h = Number(params[0]);
        const block = chain.blocks[h];
        if (!block) throw new Error(`Block height out of range: ${h}`);
        return toVerboseBlock(block);
      }
      if (method === 'getblock') {
        const block = chain.blocks.find((b) => b.hash === params[0]);
        if (!block) throw new Error('Block not found');
        return toVerboseBlock(block);
      }
      if (method === 'getrawmempool') {
        if (!options.mempool) throw new Error('Unexpected RPC method getrawmempool');
        return Array.from(options.mempool.keys());
      }
      if (method === 'getrawtransaction') {
        const raw = options.mempool?.get(String(params[0]));
        if (raw) return raw;
        throw new Error('No such mempool transaction');
      }
      throw new Error(`Unexpected RPC method ${method}`);
    },
  };
}

async function waitFor<T>(fn: () => T | Promise<T>, predicate: (value: T) => boolean, timeoutMs = 10_000): Promise<T> {
  const start = Date.now();
  let last: T;
  for (;;) {
    last = await fn();
    if (predicate(last)) return last;
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out. Last: ${JSON.stringify(last).slice(0, 400)}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function startDemoServer(port: number, extraEnv: Record<string, string> = {}) {
  const child = spawn(process.execPath, ['server/index.mjs'], {
    cwd: process.cwd(),
    env: { ...process.env, DEMO_MODE: '1', DEMO_PERSIST: '0', PORT: String(port), HOST: '127.0.0.1', ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (d) => (logs += String(d)));
  child.stderr.on('data', (d) => (logs += String(d)));
  const base = `http://127.0.0.1:${port}`;
  try {
    await waitFor(
      async () => {
        try {
          const res = await fetch(`${base}/api/health`);
          return res.ok;
        } catch {
          return false;
        }
      },
      (ok) => ok,
      8000,
    );
  } catch (error) {
    child.kill();
    throw new Error(`Demo server did not start: ${logs}`);
  }
  return { child, base };
}

describe('chain-data service (demo mode)', () => {
  it('serves status, balances, history and accepts a signed demo transaction', async () => {
    const port = 8900 + Math.floor(Math.random() * 600);
    const { child, base } = await startDemoServer(port);
    try {
      const status = await (await fetch(`${base}/api/status`)).json();
      expect(status.ok).toBe(true);
      expect(status.mode).toBe('demo');
      expect(status.demo).toBe(true);
      expect(status.synced).toBe(true);
      expect(status.backend).toBe('demo-accounting');

      const initial = await (await fetch(`${base}/api/addresses?addresses=${ADDR_A}`)).json();
      expect(initial.synced).toBe(true);
      expect(initial.balanceSat).toBe('157125000000');
      expect(initial.utxos).toHaveLength(2);
      expect(initial.txs).toHaveLength(2);

      // Bad addresses and malformed broadcasts are rejected.
      const badAddress = await fetch(`${base}/api/addresses?addresses=notanaddress`);
      expect(badAddress.status).toBe(400);
      const badTx = await fetch(`${base}/api/broadcast`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ rawTx: 'zz' }) });
      expect(badTx.status).toBe(400);

      const keys = new WalletKeys({ wif: wifA() });
      const utxos: SpendableUtxo[] = initial.utxos
        .filter((u: { spendable: boolean }) => u.spendable)
        .map((u: { txid: string; vout: number; valueSat: string; address: string; height: number }) => ({
          txid: u.txid,
          vout: u.vout,
          valueSat: BigInt(u.valueSat),
          address: u.address,
          height: u.height,
        }));
      const built = buildSignedTransaction({
        utxos,
        recipient: ADDR_B,
        amountSat: 10_00000000n,
        changeAddress: keys.changeAddress(),
        getKey: (address) => keys.getKey(address),
        nowSeconds: 1_700_002_000,
      });

      const broadcastRes = await fetch(`${base}/api/broadcast`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ rawTx: built.rawHex }),
      });
      const broadcast = await broadcastRes.json();
      expect(broadcastRes.status).toBe(200);
      expect(broadcast.ok).toBe(true);
      expect(broadcast.demo).toBe(true);
      expect(broadcast.txid).toBe(built.txid);

      const after = await (await fetch(`${base}/api/addresses?addresses=${ADDR_A}`)).json();
      const expected = 157125000000n - 10_00000000n - built.feeSat;
      expect(BigInt(after.balanceSat)).toBe(expected);
      expect(after.utxos.some((u: { txid: string; spendable: boolean }) => u.txid === built.txid && u.spendable)).toBe(true);
      expect(after.utxos.some((u: { txid: string; spendable: boolean }) => u.txid === built.txid && u.spendable === false)).toBe(false);
      const sentEntry = after.txs[0];
      expect(sentEntry.txid).toBe(built.txid);
      expect(fmt(BigInt(sentEntry.deltaSat))).toBe(fmt(-(10_00000000n + built.feeSat)));
      expect(sentEntry.confirmations).toBe(1);
      expect(after.balanceSat).not.toBe(initial.balanceSat);

      // Recipient addresses are not seeded: they start empty and only hold what was sent.
      const recipient = await (await fetch(`${base}/api/addresses?addresses=${ADDR_B}`)).json();
      expect(BigInt(recipient.balanceSat)).toBe(10_00000000n);
      expect(recipient.txs[0].txid).toBe(built.txid);
      expect(fmt(BigInt(recipient.txs[0].deltaSat))).toBe('10');

      // Replaying the same transaction must fail: its input was already spent in the demo ledger.
      const replay = await fetch(`${base}/api/broadcast`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ rawTx: built.rawHex }),
      });
      expect(replay.status).toBe(400);
      const replayBody = await replay.json();
      expect(replayBody.ok).toBe(false);
      expect(replayBody.error).toMatch(/already spent|missing/i);
    } finally {
      child.kill();
    }
  }, 25_000);

  it('accepts a signed demo transaction that spends two coins from the same address (coin merge)', async () => {
    const port = 8900 + Math.floor(Math.random() * 600);
    const { child, base } = await startDemoServer(port);
    try {
      const initial = await (await fetch(`${base}/api/addresses?addresses=${ADDR_A}`)).json();
      const keys = new WalletKeys({ wif: wifA() });
      const utxos: SpendableUtxo[] = initial.utxos
        .filter((u: { spendable: boolean }) => u.spendable)
        .map((u: { txid: string; vout: number; valueSat: string; address: string; height: number }) => ({
          txid: u.txid,
          vout: u.vout,
          valueSat: BigInt(u.valueSat),
          address: u.address,
          height: u.height,
        }));
      expect(utxos).toHaveLength(2);
      // Spend both coins to the wallet's own first address in one transaction.
      const merge = buildSignedTransaction({
        utxos,
        recipient: ADDR_A,
        amountSat: 1570_00000000n,
        changeAddress: ADDR_A,
        getKey: (address) => keys.getKey(address),
        nowSeconds: 1_700_002_100,
      });
      expect(merge.inputs).toHaveLength(2);
      const res = await fetch(`${base}/api/broadcast`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ rawTx: merge.rawHex }),
      });
      const body = await res.json();
      expect(res.status).toBe(200);
      expect(body.ok).toBe(true);
      expect(body.txid).toBe(merge.txid);
      const after = await (await fetch(`${base}/api/addresses?addresses=${ADDR_A}`)).json();
      expect(BigInt(after.balanceSat)).toBe(157125000000n - merge.feeSat);
      expect(after.utxos.some((u: { txid: string; spendable: boolean }) => u.txid === merge.txid && u.spendable)).toBe(true);
      expect(after.utxos.some((u: { txid: string }) => u.txid === merge.txid)).toBe(true);
    } finally {
      child.kill();
    }
  }, 25_000);
});

describe('LiteDoge Core indexer', () => {
  it('indexes blocks from verbose RPC data, rolls back a reorg and reports mature and immature coins', async () => {
    const chain = new MockChain();
    chain.addBlock([makeCoinbaseTx(ADDR_A, 50_00000000n, 1)]); // h1
    const credit = makeSpendTx({
      inputs: [{ txid: '51'.repeat(32), vout: 0 }],
      outputs: [
        { address: ADDR_A, valueSat: 5_00000000n },
        { address: ADDR_B, valueSat: 2_00000000n },
      ],
    });
    chain.addBlock([makeCoinbaseTx(null, 0n, 2), credit]); // h2
    const spend = makeSpendTx({
      inputs: [{ txid: credit.txid, vout: 0 }],
      outputs: [
        { address: ADDR_B, valueSat: 1_00000000n },
        { address: ADDR_A, valueSat: 3_90000000n },
      ],
    });
    chain.addBlock([makeCoinbaseTx(null, 0n, 3), spend]); // h3
    chain.addBlock([makeCoinbaseTx(null, 0n, 4)]); // h4
    expect(chain.tip.height).toBe(4);

    const fakeRpc = fakeRpcFor(chain);

    const dbPath = resolve('.tmp', `indexer-test-${Date.now()}-${Math.floor(Math.random() * 10000)}.sqlite`);
    const logs: string[] = [];
    const indexer = new LiteDogeIndexer({
      rpc: fakeRpc,
      dbPath,
      startHeight: 1,
      pollMs: 25,
      maxBlocksPerTick: 2,
      logger: { error: (m: string) => logs.push(m), warn: (m: string) => logs.push(m) },
    });
    try {
      indexer.open();
      indexer.start();
      await waitFor(() => indexer.getStatus(), (s) => s.synced && s.chainHeight === 4 && s.scannedHeight === 4);

      let data = indexer.getAddressesData([ADDR_A, ADDR_B], 50);
      expect(fmt(BigInt(data.balanceSat))).toBe('56.9');
      expect(fmt(BigInt(data.spendableSat))).toBe('6.9');
      expect(fmt(BigInt(data.immatureSat))).toBe('50');
      expect(data.utxos).toHaveLength(4);
      const protectedUtxo = data.utxos.find((u: { height: number; coinbase: boolean }) => u.height === 1);
      expect(protectedUtxo.coinbase).toBe(true);
      expect(protectedUtxo.spendable).toBe(false);
      expect(protectedUtxo.confirmations).toBe(4);
      const spendEntry = data.txs.find((t: { txid: string }) => t.txid === spend.txid);
      expect(fmt(BigInt(spendEntry.deltaSat))).toBe('-0.1');
      const creditEntry = data.txs.find((t: { txid: string }) => t.txid === credit.txid);
      expect(fmt(BigInt(creditEntry.deltaSat))).toBe('7');

      // Reorg: replace blocks 3 and 4 with a longer branch (3', 4', 5').
      const newCredit = makeSpendTx({
        inputs: [{ txid: '52'.repeat(32), vout: 0 }],
        outputs: [{ address: ADDR_A, valueSat: 9_00000000n }],
      });
      chain.reorgFrom(2, [[makeCoinbaseTx(null, 0n, 103)], [makeCoinbaseTx(null, 0n, 104), newCredit], [makeCoinbaseTx(null, 0n, 105)]]);
      expect(chain.tip.height).toBe(5);

      await waitFor(() => indexer.getStatus(), (s) => s.chainHeight === 5 && s.scannedHeight === 5 && s.synced);
      data = indexer.getAddressesData([ADDR_A, ADDR_B], 50);
      // Under the new branch the old spend is gone: 50 coinbase + 5 + 2 + 9 = 66 LDOGE.
      expect(fmt(BigInt(data.balanceSat))).toBe('66');
      expect(fmt(BigInt(data.spendableSat))).toBe('16');
      expect(fmt(BigInt(data.immatureSat))).toBe('50');
      expect(data.txs.some((t: { txid: string }) => t.txid === spend.txid)).toBe(false);
      expect(data.txs.some((t: { txid: string }) => t.txid === newCredit.txid)).toBe(true);
      // The original credit input (A 5) is spendable again after the rollback.
      expect(data.utxos.some((u: { txid: string; vout: number; spendable: boolean }) => u.txid === credit.txid && u.vout === 0 && u.spendable)).toBe(true);
      // No UTXO from the orphaned old spend remains; the new branch's credit is at height 4.
      expect(data.utxos.some((u: { txid: string }) => u.txid === spend.txid)).toBe(false);
      expect(data.utxos.some((u: { txid: string; height: number }) => u.txid === newCredit.txid && u.height === 4)).toBe(true);
      expect(BigInt(indexer.getAddressesData([ADDR_B], 50).balanceSat)).toBe(2_00000000n);
    } finally {
      await indexer.stop();
      rmSync(dbPath, { force: true });
      rmSync(`${dbPath}-wal`, { force: true });
      rmSync(`${dbPath}-shm`, { force: true });
    }
  }, 25_000);

  it('does not leave a coin that was created and spent in the same block after a reorg rollback', async () => {
    const chain = new MockChain();
    const external = makeSpendTx({ inputs: [{ txid: '61'.repeat(32), vout: 0 }], outputs: [{ address: ADDR_A, valueSat: 5_00000000n }] });
    chain.addBlock([makeCoinbaseTx(null, 0n, 1), external]); // h1
    const credit = makeSpendTx({ inputs: [{ txid: '62'.repeat(32), vout: 0 }], outputs: [{ address: ADDR_A, valueSat: 1_00000000n }] });
    const sameBlockSpend = makeSpendTx({
      inputs: [{ txid: credit.txid, vout: 0 }],
      outputs: [{ address: ADDR_B, valueSat: 90_000000n }],
    });
    chain.addBlock([makeCoinbaseTx(null, 0n, 2), credit, sameBlockSpend]); // h2: credit is spent in the same block

    const dbPath = resolve('.tmp', `indexer-same-block-${Date.now()}-${Math.floor(Math.random() * 10000)}.sqlite`);
    const indexer = new LiteDogeIndexer({
      rpc: fakeRpcFor(chain),
      dbPath,
      startHeight: 1,
      pollMs: 25,
      logger: { error: () => {}, warn: () => {} },
    });
    try {
      indexer.open();
      indexer.start();
      await waitFor(() => indexer.getStatus(), (s) => s.synced && s.chainHeight === 2 && s.scannedHeight === 2);
      let data = indexer.getAddressesData([ADDR_A, ADDR_B], 50);
      // A: 5 + 1 - 1 = 5, B: 0.9 (the 0.1 difference is the fee that left the wallet).
      expect(fmt(BigInt(data.balanceSat))).toBe('5.9');
      expect(fmt(BigInt(indexer.getAddressesData([ADDR_B], 50).balanceSat))).toBe('0.9');

      // Reorg h2 away with a longer branch. The credit output was spent in the same block, so it must not come back.
      chain.reorgFrom(1, [[makeCoinbaseTx(null, 0n, 102)], [makeCoinbaseTx(null, 0n, 103)]]);
      await waitFor(() => indexer.getStatus(), (s) => s.synced && s.chainHeight === 3 && s.scannedHeight === 3);
      data = indexer.getAddressesData([ADDR_A, ADDR_B], 50);
      expect(fmt(BigInt(data.balanceSat))).toBe('5');
      expect(data.utxos).toHaveLength(1);
      expect(data.utxos[0].txid).toBe(external.txid);
      expect(data.txs.some((t: { txid: string }) => t.txid === credit.txid || t.txid === sameBlockSpend.txid)).toBe(false);
      expect(BigInt(indexer.getAddressesData([ADDR_B], 50).balanceSat)).toBe(0n);
    } finally {
      await indexer.stop();
      rmSync(dbPath, { force: true });
      rmSync(`${dbPath}-wal`, { force: true });
      rmSync(`${dbPath}-shm`, { force: true });
    }
  }, 25_000);
});

describe('LiteDoge Core indexer pending transactions', () => {
  it('shows mempool payments as pending and clears them when mined', async () => {
    const chain = new MockChain();
    const funding = makeSpendTx({ inputs: [{ txid: '71'.repeat(32), vout: 0 }], outputs: [{ address: ADDR_A, valueSat: 10_00000000n }] });
    chain.addBlock([makeCoinbaseTx(null, 0n, 1), funding]); // h1
    chain.addBlock([makeCoinbaseTx(null, 0n, 2)]); // h2
    const mempool = new Map<string, string>();
    const dbPath = resolve('.tmp', `indexer-mempool-${Date.now()}-${Math.floor(Math.random() * 10000)}.sqlite`);
    const indexer = new LiteDogeIndexer({
      rpc: fakeRpcFor(chain, { mempool }),
      dbPath,
      startHeight: 1,
      pollMs: 25,
      logger: { error: () => {}, warn: () => {} },
    });
    try {
      indexer.open();
      indexer.start();
      await waitFor(() => indexer.getStatus(), (s) => s.synced && s.chainHeight === 2 && s.scannedHeight === 2);

      // 1) Incoming pending payment: an external tx pays A 4 LDOGE and waits in the mempool.
      const incoming = makeSpendTx({ inputs: [{ txid: '72'.repeat(32), vout: 0 }], outputs: [{ address: ADDR_A, valueSat: 4_00000000n }] });
      mempool.set(incoming.txid, bytesToHex(incoming.raw));
      await indexer.refreshMempool(true);
      let data = indexer.getAddressesData([ADDR_A, ADDR_B], 50);
      expect(fmt(BigInt(data.balanceSat))).toBe('14');
      expect(fmt(BigInt(data.spendableSat))).toBe('10');
      const pendingIn = data.txs.find((t: { txid: string }) => t.txid === incoming.txid);
      expect(pendingIn).toBeTruthy();
      expect(pendingIn.pending).toBe(true);
      expect(pendingIn.confirmations).toBe(0);
      expect(fmt(BigInt(pendingIn.deltaSat))).toBe('4');
      expect(pendingIn.height).toBe(3);
      expect(pendingIn.rawHex).toBe(bytesToHex(incoming.raw));
      expect(data.txs[0].txid).toBe(incoming.txid);
      expect(data.usedAddresses).toContain(ADDR_A);

      // 2) Outgoing pending payment: A spends its 10 LDOGE coin: 5 back to A, 4.9 to B, 0.1 fee.
      const outgoing = makeSpendTx({
        inputs: [{ txid: funding.txid, vout: 0 }],
        outputs: [
          { address: ADDR_A, valueSat: 5_00000000n },
          { address: ADDR_B, valueSat: 4_90000000n },
        ],
      });
      mempool.set(outgoing.txid, bytesToHex(outgoing.raw));
      await indexer.refreshMempool(true);
      data = indexer.getAddressesData([ADDR_A], 50);
      // 10 confirmed + 4 incoming + (-10 + 5) outgoing = 9 LDOGE
      expect(fmt(BigInt(data.balanceSat))).toBe('9');
      // The 10 LDOGE coin is locked by the pending spend. Pending outputs are not spendable yet.
      expect(fmt(BigInt(data.spendableSat))).toBe('0');
      const fundingUtxo = data.utxos.find((u: { txid: string }) => u.txid === funding.txid);
      expect(fundingUtxo.spendable).toBe(false);
      const pendingOut = data.txs.find((t: { txid: string }) => t.txid === outgoing.txid);
      expect(pendingOut.pending).toBe(true);
      expect(fmt(BigInt(pendingOut.deltaSat))).toBe('-5');
      const bData = indexer.getAddressesData([ADDR_B], 50);
      expect(fmt(BigInt(bData.balanceSat))).toBe('4.9');
      expect(fmt(BigInt(bData.spendableSat))).toBe('0');
      expect(bData.usedAddresses).toContain(ADDR_B);

      // 3) Mine both transactions in block 3. The pending entries become confirmed history.
      chain.addBlock([makeCoinbaseTx(null, 0n, 3), incoming, outgoing]);
      mempool.delete(incoming.txid);
      mempool.delete(outgoing.txid);
      await waitFor(() => indexer.getStatus(), (s) => s.synced && s.chainHeight === 3 && s.scannedHeight === 3);
      await indexer.refreshMempool(true);
      data = indexer.getAddressesData([ADDR_A, ADDR_B], 50);
      // A has the 4 LDOGE incoming payment plus 5 LDOGE change; B has 4.9 LDOGE.
      expect(fmt(BigInt(data.balanceSat))).toBe('13.9');
      expect(fmt(BigInt(data.spendableSat))).toBe('13.9');
      expect(data.txs.some((t: { pending: boolean }) => t.pending)).toBe(false);
      expect(data.txs.some((t: { txid: string }) => t.txid === incoming.txid || t.txid === outgoing.txid)).toBe(true);
      expect(data.usedAddresses).toEqual(expect.arrayContaining([ADDR_A, ADDR_B]));
    } finally {
      await indexer.stop();
      rmSync(dbPath, { force: true });
      rmSync(`${dbPath}-wal`, { force: true });
      rmSync(`${dbPath}-shm`, { force: true });
    }
  }, 25_000);

  it('fetches blocks in parallel chunks and reaches the tip', async () => {
    const chain = new MockChain();
    chain.addEmptyBlocks(20); // h1-h20
    const base = fakeRpcFor(chain);
    let active = 0;
    let maxActive = 0;
    const rpc = {
      async call(method: string, params: unknown[] = []) {
        if (method !== 'getblockbynumber') return base.call(method, params);
        active++;
        maxActive = Math.max(maxActive, active);
        try {
          await new Promise((r) => setTimeout(r, 5));
          return await base.call(method, params);
        } finally {
          active--;
        }
      },
    };
    const dbPath = resolve('.tmp', `indexer-parallel-${Date.now()}-${Math.floor(Math.random() * 10000)}.sqlite`);
    const indexer = new LiteDogeIndexer({ rpc, dbPath, startHeight: 1, pollMs: 20, logger: { error: () => {}, warn: () => {} } });
    try {
      indexer.open();
      indexer.start();
      await waitFor(() => indexer.getStatus(), (s) => s.synced && s.chainHeight === 20 && s.scannedHeight === 20);
      expect(maxActive).toBeGreaterThan(1);
    } finally {
      await indexer.stop();
      rmSync(dbPath, { force: true });
      rmSync(`${dbPath}-wal`, { force: true });
      rmSync(`${dbPath}-shm`, { force: true });
    }
  }, 25_000);
});

describe('chain-data service hardening', () => {
  it('rate limits requests per IP and returns Retry-After', async () => {
    const port = 8900 + Math.floor(Math.random() * 600);
    // The helper's readiness check uses the first request of the window. Limit 5 leaves four for this test.
    const { child, base } = await startDemoServer(port, { LITEDOGE_RATE_LIMIT: '5' });
    try {
      for (let i = 0; i < 4; i++) {
        const res = await fetch(`${base}/api/health`);
        expect(res.status).toBe(200);
      }
      const blocked = await fetch(`${base}/api/health`);
      expect(blocked.status).toBe(429);
      const retryAfter = Number(blocked.headers.get('retry-after'));
      expect(retryAfter).toBeGreaterThan(0);
      expect(retryAfter).toBeLessThanOrEqual(60);
      const body = (await blocked.json()) as { ok: boolean; error: string };
      expect(body.ok).toBe(false);
      expect(body.error).toMatch(/too many requests/i);
      const blockedAddresses = await fetch(`${base}/api/addresses?addresses=${ADDR_A}`);
      expect(blockedAddresses.status).toBe(429);
    } finally {
      child.kill();
    }
  }, 15_000);
});

describe('CoreRpc retries', () => {
  it('retries transport failures for read calls but never for sendrawtransaction', async () => {
    let calls = 0;
    let mode: 'fail-once' | 'always-fail' = 'fail-once';
    const server = createServer((req, res) => {
      calls++;
      req.resume();
      if (mode === 'always-fail' || calls === 1) {
        // Drop the connection so fetch fails like a network error.
        req.socket.destroy();
        return;
      }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ jsonrpc: '1.0', id: 1, result: 42 }));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    try {
      const rpc = new CoreRpc(`http://127.0.0.1:${port}/`, '', '', 2000);
      await expect(rpc.call('getblockcount')).resolves.toBe(42);
      expect(calls).toBe(2);

      calls = 0;
      mode = 'always-fail';
      await expect(rpc.call('sendrawtransaction', ['00'])).rejects.toThrow(/Cannot reach LiteDoge node/);
      expect(calls).toBe(1);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  }, 15_000);
});
