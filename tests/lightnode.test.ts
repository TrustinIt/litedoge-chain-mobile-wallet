import { describe, expect, it } from 'vitest';
import { buildSignedTransaction, bytesToHex, encodeWif, formatLdoge, p2pkhScript, serializeTx, txidFromRaw } from '../src/lib/litedoge';
import { WalletKeys } from '../src/lib/wallet';
import { LiteDogeLightNode, makeWalletId } from '../src/lib/lightnode/lightnode';
import { MemoryStateStore } from '../src/lib/lightnode/state';
import {
  MessageParser,
  ProtoReader,
  encodeGetHeaders,
  encodeHeadersPayload,
  encodeVersionPayload,
  frameMessage,
  hashToWire,
  parseBlockPayload,
  parseHeadersPayload,
  parseRawTx,
  parseVersionPayload,
} from '../src/lib/lightnode/protocol';
import { MockChain, MockPeer, createMockTransportFactory, makeCoinbaseTx, makeSpendTx, ZERO_HASH } from './helpers/mockPeer';

const ADDR_A = 'dWLEmTQyHgBYV5omvjGPQzE3KMrHzKyjmE'; // compressed WIF test vector
const PRIV_A = 'c22de4bc71db1c83f10ede9657c8773757bad57862a64d714afb1974f11e3631';
const ADDR_B = 'dbkL3GxiQU93WfnEwoMkf5LmtzTwxd9YTM'; // uncompressed WIF test vector
const fmt = (sat: bigint) => formatLdoge(sat, { minDecimals: 0, maxDecimals: 8 });

async function waitUntil<T>(fn: () => T | Promise<T>, predicate: (value: T) => boolean, timeoutMs = 10_000): Promise<T> {
  const start = Date.now();
  let last: T;
  for (;;) {
    last = await fn();
    if (predicate(last)) return last;
    if (Date.now() - start > timeoutMs) throw new Error(`waitUntil timed out. Last value: ${JSON.stringify(last, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))}`);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

function makeNode(options: {
  addresses: string[];
  chain: MockChain;
  peers?: Record<string, MockPeer | { refuse: true }>;
  startMode?: 'new' | 'full' | 'tip';
  store?: MemoryStateStore;
  startHeight?: number | null;
}) {
  const transportFactory = createMockTransportFactory(options.peers ?? {});
  const store = options.store ?? new MemoryStateStore();
  const node = new LiteDogeLightNode({
    walletId: makeWalletId(options.addresses),
    addresses: options.addresses,
    peers: Object.keys(options.peers ?? {}),
    startMode: options.startMode ?? 'full',
    startHeight: options.startHeight ?? null,
    checkpoint: { height: 0, hash: options.chain.blocks[0].hash },
    store,
    transportFactory,
  });
  return { node, transportFactory, store };
}

describe('light-node protocol encoding', () => {
  it('encodes version with 26-byte addresses and parses it back', () => {
    const payload = encodeVersionPayload({ startHeight: 1234, nonce: 0x0102030405060708n });
    // 4 version + 8 services + 8 time + 2*26 addresses + 8 nonce + varstr + 4 height
    expect(payload.length).toBe(20 + 52 + 8 + (1 + '/LiteDogePocket:1.0.0/'.length) + 4);
    const parsed = parseVersionPayload(payload);
    expect(parsed.version).toBe(60069);
    expect(parsed.startHeight).toBe(1234);
    expect(parsed.nonce).toBe(0x0102030405060708n);
    expect(parsed.userAgent).toContain('LiteDogePocket');
    expect(parsed.addrRecv.port).toBe(17014);
  });

  it('accepts 30-byte version addresses too', () => {
    const base = encodeVersionPayload({ startHeight: 77, nonce: 5n });
    // Rebuild with nTime fields (4 extra bytes per address).
    const r = new ProtoReader(base);
    const v = r.i32();
    const services = r.u64();
    const timeMsb = r.i32();
    const timeLsb = r.i32();
    r.bytes(52);
    const rest = base.slice(r.offset);
    const r2 = new ProtoReader(base);
    r2.offset = 20;
    const addr1 = r2.bytes(26);
    const addr2 = r2.bytes(26);
    const w = new Uint8Array(20 + 30 + 30 + rest.length);
    const dv = new DataView(w.buffer);
    dv.setInt32(0, v, true);
    w.set(base.slice(4, 12), 4);
    dv.setInt32(12, timeMsb, true);
    dv.setInt32(16, timeLsb, true);
    // 30-byte CAddress = nTime(4) + services/ip/port(26)
    w.set(addr1.slice(0, 8), 20);
    w.set(Uint8Array.of(1, 2, 3, 4), 28);
    w.set(addr1.slice(8), 32);
    w.set(addr2.slice(0, 8), 50);
    w.set(addr2.slice(8), 62);
    w.set(rest, 80);
    const parsed30 = parseVersionPayload(w);
    expect(parsed30.startHeight).toBe(77);
    expect(services).toBe(0n);
  });

  it('encodes getheaders with the CBlockLocator stream version and length', () => {
    const locator = ['11'.repeat(32), '22'.repeat(32)];
    const payload = encodeGetHeaders(locator);
    const r = new ProtoReader(payload);
    expect(r.i32()).toBe(60069);
    expect(r.varint()).toBe(2);
    expect(r.bytes(32)).toEqual(hashToWire(locator[0]));
    expect(r.bytes(32)).toEqual(hashToWire(locator[1]));
    expect(r.bytes(32)).toEqual(new Uint8Array(32));
    expect(r.remaining).toBe(0);
  });

  it('frames and parses messages, rejects bad checksums and magic', () => {
    const parser = new MessageParser();
    const frame = frameMessage('ping', new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
    // Split across chunks.
    expect(parser.push(frame.slice(0, 10))).toEqual([]);
    const messages = parser.push(frame.slice(10));
    expect(messages).toHaveLength(1);
    expect(messages[0].command).toBe('ping');
    expect(messages[0].payload).toEqual(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));

    const badChecksum = frame.slice();
    badChecksum[23] ^= 0xff;
    expect(() => new MessageParser().push(badChecksum)).toThrow(/checksum/);
    const badMagic = frame.slice();
    badMagic[0] = 0;
    expect(() => new MessageParser().push(badMagic)).toThrow(/network magic/);
  });

  it('parses LiteDoge 82-byte header entries and validates block parsing', async () => {
    const chain = new MockChain();
    chain.addEmptyBlocks(2);
    const rawHeaders = chain.blocks.map((b) => b.rawHeader);
    const payload = encodeHeadersPayload(rawHeaders, 2);
    expect(payload.length).toBe(1 + 3 * 82);
    const headers = await parseHeadersPayload(payload);
    expect(headers.map((h) => h.hash)).toEqual(chain.blocks.map((b) => b.hash));
    expect(headers[0].prevHash).toBe(ZERO_HASH);
    expect(headers[1].prevHash).toBe(chain.blocks[0].hash);

    // 80-byte fallback layout.
    const w = new Uint8Array(1 + 80);
    w[0] = 1;
    w.set(rawHeaders[0], 1);
    const single = await parseHeadersPayload(w);
    expect(single[0].hash).toBe(chain.blocks[0].hash);

    const parsedBlock = await parseBlockPayload(chain.tip.payload);
    expect(parsedBlock.header.hash).toBe(chain.tip.hash);
    expect(parsedBlock.merkleRootOk).toBe(true);
    const tampered = chain.tip.payload.slice();
    tampered[tampered.length - 2] ^= 0x01;
    const parsedTampered = await parseBlockPayload(tampered);
    expect(parsedTampered.merkleRootOk).toBe(false);
  });
});

describe('LiteDoge light node sync', () => {
  it('scans a full chain from the anchor, tracks UTXOs, history and coinbase maturity', async () => {
    const chain = new MockChain();
    // h1: coinbase pays A 50 LDOGE (immature until 501 confirmations)
    const coinbaseA = makeCoinbaseTx(ADDR_A, 50_00000000n, 1);
    chain.addBlock([coinbaseA]);
    // h2: external tx pays A 5 and B 2 LDOGE
    const externalTx = makeSpendTx({
      inputs: [{ txid: 'aa'.repeat(32), vout: 0 }],
      outputs: [
        { address: ADDR_A, valueSat: 5_00000000n },
        { address: ADDR_B, valueSat: 2_00000000n },
      ],
    });
    chain.addBlock([makeCoinbaseTx(null, 0n, 2), externalTx]);
    // h3: empty
    chain.addBlock([makeCoinbaseTx(null, 0n, 3)]);
    // h4: A spends the 5 LDOGE output: 1 LDOGE to B, 3.9 LDOGE change to A, 0.1 fee
    const spendTx = makeSpendTx({
      inputs: [{ txid: externalTx.txid, vout: 0 }],
      outputs: [
        { address: ADDR_B, valueSat: 1_00000000n },
        { address: ADDR_A, valueSat: 3_90000000n },
      ],
    });
    chain.addBlock([makeCoinbaseTx(null, 0n, 4), spendTx]);
    // h5-h6: empty
    chain.addEmptyBlocks(2);

    const peer = new MockPeer(chain);
    const { node, transportFactory } = makeNode({ addresses: [ADDR_A, ADDR_B], chain, peers: { 'peer.test': peer } });
    await node.init();
    node.start();
    try {
      const status = await waitUntil(() => node.getStatus(), (s) => s.synced);
      expect(status.nodeConnected).toBe(true);
      expect(status.kind).toBe('lightnode');
      expect(status.chainHeight).toBe(6);
      expect(status.scannedHeight).toBe(6);
      expect(status.progress).toBe(1);
      expect(status.demo).toBe(false);
      expect(peer.headersRequests).toBeGreaterThan(0);
      expect(peer.getDataRequests).toBeGreaterThan(0);
      expect(transportFactory.connectAttempts).toEqual(['peer.test:17014']);

      const data = await node.getWalletData([ADDR_A, ADDR_B]);
      expect(data.synced).toBe(true);
      // 50 coinbase + 7 credit + 1 to B + 3.9 change - 5 spent = 56.9 LDOGE
      expect(fmt(data.balanceSat)).toBe('56.9');
      // B has 2 + 1 = 3 spendable, A's change 3.9 is spendable; the 50 coinbase is immature.
      expect(fmt(data.spendableSat)).toBe('6.9');
      expect(fmt(data.immatureSat)).toBe('50');
      // A coinbase 50 (immature), B credit 2, B payment 1, A change 3.9
      expect(data.utxos).toHaveLength(4);
      const coinbaseUtxo = data.utxos.find((u) => u.txid === coinbaseA.txid)!;
      expect(coinbaseUtxo.coinbase).toBe(true);
      expect(coinbaseUtxo.spendable).toBe(false);
      expect(coinbaseUtxo.confirmations).toBe(6);
      expect(data.utxos.some((u) => u.txid === externalTx.txid && u.vout === 0)).toBe(false);

      // History: external credit +7, wallet spend -0.1 (only the fee leaves the wallet),
      // because B is also a wallet address; coinbase +50.
      const spendEntry = data.txs.find((t) => t.txid === spendTx.txid)!;
      expect(fmt(spendEntry.deltaSat)).toBe('-0.1');
      expect(spendEntry.confirmations).toBe(3);
      const creditEntry = data.txs.find((t) => t.txid === externalTx.txid)!;
      expect(fmt(creditEntry.deltaSat)).toBe('7');
      expect(data.txs[0].height).toBeGreaterThanOrEqual(data.txs[1].height);
      expect(fmt(data.txs.find((t) => t.txid === coinbaseA.txid)!.deltaSat)).toBe('50');
      // Both wallet addresses were touched by scanned blocks.
      expect(data.usedAddresses).toEqual(expect.arrayContaining([ADDR_A, ADDR_B]));
    } finally {
      await node.stop();
    }
  });

  it('treats coinstake outputs as protected and ignores unrelated transactions', async () => {
    const chain = new MockChain();
    const coinstakeRaw = serializeTx({
      version: 1,
      time: 1_700_000_100,
      inputs: [{ txid: 'bb'.repeat(32), vout: 0, scriptSig: Uint8Array.of(1, 0), sequence: 0xffffffff }],
      outputs: [
        { valueSat: 0n, scriptPubKey: new Uint8Array(0) },
        { valueSat: 7_00000000n, scriptPubKey: p2pkhScript(ADDR_A) },
        { valueSat: 0n, scriptPubKey: p2pkhScript(ADDR_B) },
      ],
      lockTime: 0,
    });
    const coinstake = { raw: coinstakeRaw, txid: txidFromRaw(coinstakeRaw), outputs: [] };
    chain.addBlock([makeCoinbaseTx(null, 0n, 50), coinstake]);
    chain.addBlock([makeCoinbaseTx(null, 0n, 51)]);
    const peer = new MockPeer(chain);
    const { node } = makeNode({ addresses: [ADDR_A, ADDR_B], chain, peers: { 'peer.test': peer } });
    await node.init();
    node.start();
    try {
      await waitUntil(() => node.getStatus(), (s) => s.synced);
      const data = await node.getWalletData([ADDR_A, ADDR_B]);
      expect(fmt(data.balanceSat)).toBe('7');
      expect(fmt(data.spendableSat)).toBe('0');
      expect(fmt(data.immatureSat)).toBe('7');
      expect(data.utxos).toHaveLength(1);
      expect(data.utxos[0].coinbase).toBe(true);
      expect(data.utxos[0].spendable).toBe(false);
    } finally {
      await node.stop();
    }
  });

  it('rotates away from an unreachable peer and starts a new wallet near the tip', async () => {
    const chain = new MockChain();
    chain.addEmptyBlocks(2); // h1-h2
    const oldCredit = makeSpendTx({ inputs: [{ txid: 'cc'.repeat(32), vout: 0 }], outputs: [{ address: ADDR_A, valueSat: 100_00000000n }] });
    chain.addBlock([makeCoinbaseTx(null, 0n, 3), oldCredit]); // h3: before the tip window
    chain.addEmptyBlocks(6); // h4-h9
    const recentCredit = makeSpendTx({ inputs: [{ txid: 'dd'.repeat(32), vout: 0 }], outputs: [{ address: ADDR_A, valueSat: 2_00000000n }] });
    chain.addBlock([makeCoinbaseTx(null, 0n, 10), recentCredit]); // h10
    chain.addEmptyBlocks(2); // h11-h12
    expect(chain.tip.height).toBe(12);

    const peer = new MockPeer(chain);
    const { node, transportFactory } = makeNode({
      addresses: [ADDR_A],
      chain,
      peers: { 'down.test': { refuse: true }, 'peer.test': peer },
      startMode: 'new',
    });
    await node.init();
    node.start();
    try {
      await waitUntil(() => node.getStatus(), (s) => s.synced, 15_000);
      expect(transportFactory.connectAttempts.slice(0, 2)).toEqual(['down.test:17014', 'peer.test:17014']);
      const data = await node.getWalletData([ADDR_A]);
      // New wallet scans only the newest 7 blocks (6..12), so the old h3 credit is not included.
      expect(fmt(data.balanceSat)).toBe('2');
      expect(data.txs).toHaveLength(1);
      expect(data.txs[0].txid).toBe(recentCredit.txid);
      expect(data.utxos[0].height).toBe(10);
      expect(data.txs.some((t) => t.txid === oldCredit.txid)).toBe(false);
    } finally {
      await node.stop();
    }
  });

  it('walks more than 2000 headers in batches and resumes from saved state', async () => {
    const chain = new MockChain();
    chain.addEmptyBlocks(2005);
    const recentCredit = makeSpendTx({ inputs: [{ txid: 'ee'.repeat(32), vout: 0 }], outputs: [{ address: ADDR_A, valueSat: 4_00000000n }] });
    chain.addBlock([makeCoinbaseTx(null, 0n, 2006), recentCredit]); // h2006
    const peer = new MockPeer(chain);
    const store = new MemoryStateStore();
    const first = makeNode({ addresses: [ADDR_A], chain, peers: { 'peer.test': peer }, startMode: 'new', store });
    await first.node.init();
    first.node.start();
    try {
      await waitUntil(() => first.node.getStatus(), (s) => s.synced, 20_000);
      expect(peer.headersRequests).toBeGreaterThanOrEqual(1);
      const data = await first.node.getWalletData([ADDR_A]);
      expect(fmt(data.balanceSat)).toBe('4');
      expect(peer.connectedCount).toBe(1);
    } finally {
      await first.node.stop();
    }

    // Resume: a new node with the same store loads saved state and does not rescan old blocks.
    const second = makeNode({ addresses: [ADDR_A], chain, peers: { 'peer.test': peer }, startMode: 'new', store });
    const headersBefore = peer.headersRequests;
    const getdataBefore = peer.getDataRequests;
    await second.node.init();
    second.node.start();
    try {
      await waitUntil(() => second.node.getStatus(), (s) => s.synced, 10_000);
      const data = await second.node.getWalletData([ADDR_A]);
      expect(fmt(data.balanceSat)).toBe('4');
      expect(peer.headersRequests - headersBefore).toBeLessThanOrEqual(2);
      expect(peer.getDataRequests - getdataBefore).toBe(0);
    } finally {
      await second.node.stop();
    }
  }, 30_000);

  it('resumes a scan saved in the middle of a header batch without scanning old blocks again', async () => {
    // Saved by 1.3.4 as seen on the phone: the header tip is ahead of the scanned block, and the
    // header hashes between them are no longer in the short recent-header list.
    const chain = new MockChain();
    const earlyCredit = makeSpendTx({ inputs: [{ txid: '61'.repeat(32), vout: 0 }], outputs: [{ address: ADDR_A, valueSat: 3_00000000n }] });
    chain.addBlock([makeCoinbaseTx(null, 0n, 1), earlyCredit]); // h1
    chain.addEmptyBlocks(2048); // h2-h2049
    const tipCredit = makeSpendTx({ inputs: [{ txid: '62'.repeat(32), vout: 0 }], outputs: [{ address: ADDR_A, valueSat: 2_00000000n }] });
    chain.addBlock([makeCoinbaseTx(null, 0n, 2050), tipCredit]); // h2050
    const peer = new MockPeer(chain);
    const store = new MemoryStateStore();
    const walletId = makeWalletId([ADDR_A]);
    await store.save({
      version: 1,
      walletId,
      anchorHeight: 0,
      anchorHash: chain.blocks[0].hash,
      headerHeight: 2050,
      headerHash: chain.blocks[2050].hash,
      headerTime: 0,
      recentHeaders: chain.blocks.slice(2011).map((b) => ({ height: b.height, hash: b.hash })),
      startMode: 'full',
      scanStartHeight: 1,
      scanHeight: 2048,
      scanHash: chain.blocks[2048].hash,
      scanStartHash: chain.blocks[0].hash,
      utxos: [
        { txid: earlyCredit.txid, vout: 0, address: ADDR_A, valueSat: '300000000', height: 1, time: chain.blocks[1].time, protectedOutput: false },
      ],
      history: [{ txid: earlyCredit.txid, height: 1, time: chain.blocks[1].time, deltaSat: '300000000' }],
      undos: [],
      pending: [],
      usedAddresses: [ADDR_A],
      updatedAt: 1,
    });
    const transportFactory = createMockTransportFactory({ 'peer.test': peer });
    const node = new LiteDogeLightNode({
      walletId,
      addresses: [ADDR_A],
      peers: ['peer.test'],
      startMode: 'full',
      checkpoint: { height: 0, hash: chain.blocks[0].hash },
      store,
      transportFactory,
    });
    await node.init();
    node.start();
    try {
      await waitUntil(() => node.getStatus(), (s) => s.synced && s.chainHeight === 2050, 20_000);
      // Only blocks 2049 and 2050 are fetched; the saved scan and its coins stay.
      expect(peer.getDataRequests).toBe(1);
      const data = await node.getWalletData([ADDR_A]);
      expect(fmt(data.balanceSat)).toBe('5');
      expect(data.utxos.map((u) => u.txid).sort()).toEqual([earlyCredit.txid, tipCredit.txid].sort());
    } finally {
      await node.stop();
    }
  }, 30_000);

  it('recovers a mid-batch state saved without a scan hash and keeps the scanned coins', async () => {
    // Saved by 1.3.3: header tip 2050, scanned to block 2000, no scanHash and no header hashes for
    // blocks 2001..2010. Headers are fetched again from the checkpoint, checked against the saved
    // header tip, and the scan continues at block 2001.
    const chain = new MockChain();
    const earlyCredit = makeSpendTx({ inputs: [{ txid: '63'.repeat(32), vout: 0 }], outputs: [{ address: ADDR_A, valueSat: 3_00000000n }] });
    chain.addBlock([makeCoinbaseTx(null, 0n, 1), earlyCredit]); // h1
    chain.addEmptyBlocks(2047); // h2-h2048
    const tipCredit = makeSpendTx({ inputs: [{ txid: '64'.repeat(32), vout: 0 }], outputs: [{ address: ADDR_A, valueSat: 2_00000000n }] });
    chain.addBlock([makeCoinbaseTx(null, 0n, 2049), tipCredit]); // h2049
    chain.addEmptyBlocks(1); // h2050
    const peer = new MockPeer(chain);
    const store = new MemoryStateStore();
    const walletId = makeWalletId([ADDR_A]);
    await store.save({
      version: 1,
      walletId,
      anchorHeight: 0,
      anchorHash: chain.blocks[0].hash,
      headerHeight: 2050,
      headerHash: chain.blocks[2050].hash,
      headerTime: 0,
      recentHeaders: chain.blocks.slice(2011).map((b) => ({ height: b.height, hash: b.hash })),
      startMode: 'full',
      scanStartHeight: 1,
      scanHeight: 2000,
      utxos: [
        { txid: earlyCredit.txid, vout: 0, address: ADDR_A, valueSat: '300000000', height: 1, time: chain.blocks[1].time, protectedOutput: false },
      ],
      history: [{ txid: earlyCredit.txid, height: 1, time: chain.blocks[1].time, deltaSat: '300000000' }],
      undos: [],
      pending: [],
      usedAddresses: [ADDR_A],
      updatedAt: 1,
    });
    const transportFactory = createMockTransportFactory({ 'peer.test': peer });
    const node = new LiteDogeLightNode({
      walletId,
      addresses: [ADDR_A],
      peers: ['peer.test'],
      startMode: 'full',
      checkpoint: { height: 0, hash: chain.blocks[0].hash },
      store,
      transportFactory,
    });
    await node.init();
    node.start();
    try {
      await waitUntil(() => node.getStatus(), (s) => s.synced && s.chainHeight === 2050, 20_000);
      // Blocks 2001..2050 only: the 2000 saved blocks are not scanned again.
      expect(peer.getDataRequests).toBe(1);
      expect(peer.headersRequests).toBeGreaterThanOrEqual(1);
      const data = await node.getWalletData([ADDR_A]);
      expect(fmt(data.balanceSat)).toBe('5');
      expect(data.utxos.map((u) => u.txid).sort()).toEqual([earlyCredit.txid, tipCredit.txid].sort());
      const saved = await store.load(walletId);
      expect(saved?.headerHeight).toBe(2050);
      expect(saved?.scanHeight).toBe(2050);
      expect(saved?.scanHash).toBe(chain.blocks[2050].hash);
      expect(saved?.verifyHeaderHash).toBeUndefined();
    } finally {
      await node.stop();
    }
  }, 30_000);

  it('resumes an older saved scan when the header batch that matches the saved tip starts above the next scanned block', async () => {
    // Saved by 1.3.3: header tip 2050, scanned to block 1990. The first batch from checkpoint 0
    // (1..2000) contains block 1991, so its hash is known; the batch that reaches the saved tip
    // 2050 is 2001..2100 and does not include block 1991. After the tip matches, the node goes
    // back to block 1990 and fetches headers from there again.
    const chain = new MockChain();
    const earlyCredit = makeSpendTx({ inputs: [{ txid: '71'.repeat(32), vout: 0 }], outputs: [{ address: ADDR_A, valueSat: 3_00000000n }] });
    chain.addBlock([makeCoinbaseTx(null, 0n, 1), earlyCredit]); // h1
    chain.addEmptyBlocks(1993); // h2-h1994
    const midCredit = makeSpendTx({ inputs: [{ txid: '72'.repeat(32), vout: 0 }], outputs: [{ address: ADDR_A, valueSat: 2_00000000n }] });
    chain.addBlock([makeCoinbaseTx(null, 0n, 1995), midCredit]); // h1995
    chain.addEmptyBlocks(104); // h1996-h2099
    const tipCredit = makeSpendTx({ inputs: [{ txid: '73'.repeat(32), vout: 0 }], outputs: [{ address: ADDR_A, valueSat: 4_00000000n }] });
    chain.addBlock([makeCoinbaseTx(null, 0n, 2100), tipCredit]); // h2100
    const peer = new MockPeer(chain);
    const store = new MemoryStateStore();
    const walletId = makeWalletId([ADDR_A]);
    await store.save({
      version: 1,
      walletId,
      anchorHeight: 0,
      anchorHash: chain.blocks[0].hash,
      headerHeight: 2050,
      headerHash: chain.blocks[2050].hash,
      headerTime: 0,
      recentHeaders: chain.blocks.slice(2011, 2051).map((b) => ({ height: b.height, hash: b.hash })),
      startMode: 'full',
      scanStartHeight: 1,
      scanHeight: 1990,
      utxos: [
        { txid: earlyCredit.txid, vout: 0, address: ADDR_A, valueSat: '300000000', height: 1, time: chain.blocks[1].time, protectedOutput: false },
      ],
      history: [{ txid: earlyCredit.txid, height: 1, time: chain.blocks[1].time, deltaSat: '300000000' }],
      undos: [],
      pending: [],
      usedAddresses: [ADDR_A],
      updatedAt: 1,
    });
    const transportFactory = createMockTransportFactory({ 'peer.test': peer });
    const node = new LiteDogeLightNode({
      walletId,
      addresses: [ADDR_A],
      peers: ['peer.test'],
      startMode: 'full',
      checkpoint: { height: 0, hash: chain.blocks[0].hash },
      store,
      transportFactory,
    });
    await node.init();
    node.start();
    try {
      await waitUntil(() => node.getStatus(), (s) => s.synced && s.chainHeight === 2100, 30_000);
      // Blocks 1991..2100 only (110 blocks, 2 getdata requests); the saved coin from block 1 stays.
      expect(peer.getDataRequests).toBe(2);
      const data = await node.getWalletData([ADDR_A]);
      expect(fmt(data.balanceSat)).toBe('9');
      expect(data.utxos.map((u) => u.txid).sort()).toEqual([earlyCredit.txid, midCredit.txid, tipCredit.txid].sort());
      const saved = await store.load(walletId);
      expect(saved?.verifyHeaderHash).toBeUndefined();
      expect(saved?.scanHeight).toBe(2100);
    } finally {
      await node.stop();
    }
  }, 40_000);

  it('tries another peer when a peer cannot reach the saved header tip', async () => {
    // Saved by 1.3.3: header tip 2050, scanned to block 2000. The first peer is at block 2030 and
    // has no headers up to the saved tip; the node must leave it and use the peer at block 2100.
    const chain = new MockChain();
    const earlyCredit = makeSpendTx({ inputs: [{ txid: '74'.repeat(32), vout: 0 }], outputs: [{ address: ADDR_A, valueSat: 3_00000000n }] });
    chain.addBlock([makeCoinbaseTx(null, 0n, 1), earlyCredit]); // h1
    chain.addEmptyBlocks(2028); // h2-h2029
    const midCredit = makeSpendTx({ inputs: [{ txid: '75'.repeat(32), vout: 0 }], outputs: [{ address: ADDR_A, valueSat: 2_00000000n }] });
    chain.addBlock([makeCoinbaseTx(null, 0n, 2030), midCredit]); // h2030
    chain.addEmptyBlocks(59); // h2031-h2089
    const tipCredit = makeSpendTx({ inputs: [{ txid: '76'.repeat(32), vout: 0 }], outputs: [{ address: ADDR_A, valueSat: 4_00000000n }] });
    chain.addBlock([makeCoinbaseTx(null, 0n, 2090), tipCredit]); // h2090
    chain.addEmptyBlocks(10); // h2091-h2100
    const lowChain = new MockChain();
    lowChain.blocks = chain.blocks.slice(0, 2031); // h0-h2030
    const lowPeer = new MockPeer(lowChain);
    const goodPeer = new MockPeer(chain);
    const store = new MemoryStateStore();
    const walletId = makeWalletId([ADDR_A]);
    await store.save({
      version: 1,
      walletId,
      anchorHeight: 0,
      anchorHash: chain.blocks[0].hash,
      headerHeight: 2050,
      headerHash: chain.blocks[2050].hash,
      headerTime: 0,
      recentHeaders: chain.blocks.slice(2011, 2051).map((b) => ({ height: b.height, hash: b.hash })),
      startMode: 'full',
      scanStartHeight: 1,
      scanHeight: 2000,
      utxos: [
        { txid: earlyCredit.txid, vout: 0, address: ADDR_A, valueSat: '300000000', height: 1, time: chain.blocks[1].time, protectedOutput: false },
      ],
      history: [{ txid: earlyCredit.txid, height: 1, time: chain.blocks[1].time, deltaSat: '300000000' }],
      undos: [],
      pending: [],
      usedAddresses: [ADDR_A],
      updatedAt: 1,
    });
    const transportFactory = createMockTransportFactory({ 'low.test': lowPeer, 'good.test': goodPeer });
    const errors: string[] = [];
    const node = new LiteDogeLightNode({
      walletId,
      addresses: [ADDR_A],
      peers: ['low.test', 'good.test'],
      startMode: 'full',
      checkpoint: { height: 0, hash: chain.blocks[0].hash },
      store,
      transportFactory,
    });
    node.subscribe((status) => {
      if (status.error) errors.push(status.error);
    });
    await node.init();
    node.start();
    try {
      const status = await waitUntil(() => node.getStatus(), (s) => s.synced && s.chainHeight === 2100, 40_000);
      expect(status.connectedPeers).toBe(1);
      expect(errors.some((line) => /below the saved header tip 2050/.test(line))).toBe(true);
      expect(lowPeer.headersRequests).toBeGreaterThanOrEqual(1);
      expect(goodPeer.headersRequests).toBeGreaterThanOrEqual(1);
      const data = await node.getWalletData([ADDR_A]);
      expect(fmt(data.balanceSat)).toBe('9');
      expect(data.utxos.map((u) => u.txid).sort()).toEqual([earlyCredit.txid, midCredit.txid, tipCredit.txid].sort());
    } finally {
      await node.stop();
    }
  }, 45_000);

  it('starts a new scan when a peer on another chain does not link to the headers checked so far', async () => {
    // An older saved scan was being checked against chain A (checked to block 1500, saved tip 2050).
    // The peer is on chain B, which shares only the genesis block with chain A and is at block 2100.
    // Its headers start at the genesis block, below the checked headers; the node starts a new scan.
    const chainA = new MockChain();
    const oldCredit = makeSpendTx({ inputs: [{ txid: '77'.repeat(32), vout: 0 }], outputs: [{ address: ADDR_A, valueSat: 7_00000000n }] });
    chainA.addBlock([makeCoinbaseTx(null, 0n, 1), oldCredit]); // h1
    chainA.addEmptyBlocks(2099); // h2-h2100
    const chainB = new MockChain();
    chainB.blocks = [chainA.blocks[0]];
    chainB.addEmptyBlocks(4); // h1-h4
    const newCredit = makeSpendTx({ inputs: [{ txid: '78'.repeat(32), vout: 0 }], outputs: [{ address: ADDR_A, valueSat: 4_00000000n }] });
    chainB.addBlock([makeCoinbaseTx(null, 0n, 5), newCredit]); // h5
    chainB.addEmptyBlocks(2095); // h6-h2100
    const peer = new MockPeer(chainB);
    const store = new MemoryStateStore();
    const walletId = makeWalletId([ADDR_A]);
    await store.save({
      version: 1,
      walletId,
      anchorHeight: 0,
      anchorHash: chainA.blocks[0].hash,
      headerHeight: 1500,
      headerHash: chainA.blocks[1500].hash,
      headerTime: 0,
      recentHeaders: chainA.blocks.slice(1461, 1501).map((b) => ({ height: b.height, hash: b.hash })),
      startMode: 'full',
      scanStartHeight: 1,
      scanHeight: 1990,
      verifyHeaderHeight: 2050,
      verifyHeaderHash: chainA.blocks[2050].hash,
      utxos: [
        { txid: oldCredit.txid, vout: 0, address: ADDR_A, valueSat: '700000000', height: 1, time: chainA.blocks[1].time, protectedOutput: false },
      ],
      history: [{ txid: oldCredit.txid, height: 1, time: chainA.blocks[1].time, deltaSat: '700000000' }],
      undos: [],
      pending: [],
      usedAddresses: [ADDR_A],
      updatedAt: 1,
    });
    const transportFactory = createMockTransportFactory({ 'peer.test': peer });
    const errors: string[] = [];
    const node = new LiteDogeLightNode({
      walletId,
      addresses: [ADDR_A],
      peers: ['peer.test'],
      startMode: 'full',
      checkpoint: { height: 0, hash: chainA.blocks[0].hash },
      store,
      transportFactory,
    });
    node.subscribe((status) => {
      if (status.error) errors.push(status.error);
    });
    await node.init();
    node.start();
    try {
      await waitUntil(() => node.getStatus(), (s) => s.synced && s.chainHeight === 2100, 30_000);
      expect(errors.some((line) => /different chain than the saved blocks/.test(line))).toBe(true);
      const data = await node.getWalletData([ADDR_A]);
      expect(fmt(data.balanceSat)).toBe('4');
      expect(data.utxos.map((u) => u.txid)).toEqual([newCredit.txid]);
      expect(peer.headersRequests).toBeGreaterThanOrEqual(1);
    } finally {
      await node.stop();
    }
  }, 40_000);

  it('keeps an older saved scan while a short peer on another chain cannot reach the saved header tip', async () => {
    // Saved scan checked against chain A (checked to block 1500, saved tip 2050). The only peer is
    // on chain B at block 2030, below the saved tip, and its headers start at the genesis block.
    // The node refuses it and keeps the saved coins for another peer.
    const chainA = new MockChain();
    const oldCredit = makeSpendTx({ inputs: [{ txid: '79'.repeat(32), vout: 0 }], outputs: [{ address: ADDR_A, valueSat: 7_00000000n }] });
    chainA.addBlock([makeCoinbaseTx(null, 0n, 1), oldCredit]); // h1
    chainA.addEmptyBlocks(2099); // h2-h2100
    const chainB = new MockChain();
    chainB.blocks = [chainA.blocks[0]];
    chainB.addEmptyBlocks(2030); // h1-h2030
    const peer = new MockPeer(chainB);
    const store = new MemoryStateStore();
    const walletId = makeWalletId([ADDR_A]);
    await store.save({
      version: 1,
      walletId,
      anchorHeight: 0,
      anchorHash: chainA.blocks[0].hash,
      headerHeight: 1500,
      headerHash: chainA.blocks[1500].hash,
      headerTime: 0,
      recentHeaders: chainA.blocks.slice(1461, 1501).map((b) => ({ height: b.height, hash: b.hash })),
      startMode: 'full',
      scanStartHeight: 1,
      scanHeight: 1990,
      verifyHeaderHeight: 2050,
      verifyHeaderHash: chainA.blocks[2050].hash,
      utxos: [
        { txid: oldCredit.txid, vout: 0, address: ADDR_A, valueSat: '700000000', height: 1, time: chainA.blocks[1].time, protectedOutput: false },
      ],
      history: [{ txid: oldCredit.txid, height: 1, time: chainA.blocks[1].time, deltaSat: '700000000' }],
      undos: [],
      pending: [],
      usedAddresses: [ADDR_A],
      updatedAt: 1,
    });
    const transportFactory = createMockTransportFactory({ 'peer.test': peer });
    const errors: string[] = [];
    const node = new LiteDogeLightNode({
      walletId,
      addresses: [ADDR_A],
      peers: ['peer.test'],
      startMode: 'full',
      checkpoint: { height: 0, hash: chainA.blocks[0].hash },
      store,
      transportFactory,
    });
    node.subscribe((status) => {
      if (status.error) errors.push(status.error);
    });
    await node.init();
    node.start();
    try {
      await waitUntil(() => errors, (list) => list.some((line) => /below the saved header tip 2050/.test(line)), 10_000);
      const saved = await store.load(walletId);
      expect(saved?.utxos.map((u) => u.txid)).toEqual([oldCredit.txid]);
      expect(saved?.verifyHeaderHash).toBe(chainA.blocks[2050].hash);
      expect(saved?.verifyHeaderHeight).toBe(2050);
      expect(peer.getDataRequests).toBe(0);
    } finally {
      await node.stop();
    }
  }, 20_000);

  it('starts a new scan when the fetched headers do not match the saved blocks', async () => {
    const stale = new MockChain();
    const staleCredit = makeSpendTx({ inputs: [{ txid: '65'.repeat(32), vout: 0 }], outputs: [{ address: ADDR_A, valueSat: 7_00000000n }] });
    stale.addBlock([makeCoinbaseTx(null, 0n, 1), staleCredit]); // h1
    stale.addEmptyBlocks(2049); // tip 2050
    const main = new MockChain();
    main.blocks = [stale.blocks[0]];
    main.addEmptyBlocks(2048); // h1-h2048
    const mainCredit = makeSpendTx({ inputs: [{ txid: '66'.repeat(32), vout: 0 }], outputs: [{ address: ADDR_A, valueSat: 4_00000000n }] });
    main.addBlock([makeCoinbaseTx(null, 0n, 2049), mainCredit]); // h2049
    main.addEmptyBlocks(1); // tip 2050
    const peer = new MockPeer(main);
    const store = new MemoryStateStore();
    const walletId = makeWalletId([ADDR_A]);
    // A mid-batch state from the stale branch without a scan hash. Its saved header tip does not exist on the main chain.
    await store.save({
      version: 1,
      walletId,
      anchorHeight: 0,
      anchorHash: stale.blocks[0].hash,
      headerHeight: 2050,
      headerHash: stale.blocks[2050].hash,
      headerTime: 0,
      recentHeaders: stale.blocks.slice(2011).map((b) => ({ height: b.height, hash: b.hash })),
      startMode: 'full',
      scanStartHeight: 1,
      scanHeight: 2000,
      utxos: [
        { txid: staleCredit.txid, vout: 0, address: ADDR_A, valueSat: '700000000', height: 1, time: stale.blocks[1].time, protectedOutput: false },
      ],
      history: [{ txid: staleCredit.txid, height: 1, time: stale.blocks[1].time, deltaSat: '700000000' }],
      undos: [],
      pending: [],
      usedAddresses: [ADDR_A],
      updatedAt: 1,
    });
    const errors: string[] = [];
    const transportFactory = createMockTransportFactory({ 'peer.test': peer });
    const node = new LiteDogeLightNode({
      walletId,
      addresses: [ADDR_A],
      peers: ['peer.test'],
      startMode: 'full',
      checkpoint: { height: 0, hash: main.blocks[0].hash },
      store,
      transportFactory,
    });
    node.subscribe((status) => {
      if (status.error) errors.push(status.error);
    });
    await node.init();
    node.start();
    try {
      await waitUntil(() => node.getStatus(), (s) => s.synced && s.chainHeight === 2050, 25_000);
      const data = await node.getWalletData([ADDR_A]);
      expect(fmt(data.balanceSat)).toBe('4');
      expect(data.utxos.map((u) => u.txid)).toEqual([mainCredit.txid]);
      expect(errors.some((line) => /different chain than the saved blocks/.test(line))).toBe(true);
      expect(peer.getDataRequests).toBeGreaterThanOrEqual(1);
    } finally {
      await node.stop();
    }
  }, 40_000);

  it('follows a longer chain from a peer that sends small header batches', async () => {
    // Stale branch tip 2500; main branch tip 2600 with a payment to A. The peer reports 2600 but
    // sends only 500 headers per reply, so the first batch from the shared genesis ends far below
    // the saved tip. The node keeps asking while the branch is below its tip.
    const stale = new MockChain();
    stale.addEmptyBlocks(2500);
    const main = new MockChain();
    main.blocks = [stale.blocks[0]];
    main.addEmptyBlocks(2500); // h1-h2500
    const mainCredit = makeSpendTx({ inputs: [{ txid: '67'.repeat(32), vout: 0 }], outputs: [{ address: ADDR_A, valueSat: 6_00000000n }] });
    main.addBlock([makeCoinbaseTx(null, 0n, 2501), mainCredit]); // h2501
    main.addEmptyBlocks(99); // h2502-h2600
    const peer = new MockPeer(stale);
    peer.maxHeadersPerReply = 500;
    const { node } = makeNode({ addresses: [ADDR_A], chain: stale, peers: { 'peer.test': peer }, startMode: 'full' });
    await node.init();
    node.start();
    try {
      await waitUntil(() => node.getStatus(), (s) => s.synced && s.chainHeight === 2500, 25_000);
      expect(fmt((await node.getWalletData([ADDR_A])).balanceSat)).toBe('0');

      peer.chain = main;
      peer.announce(main.tip.hash);
      const status = await waitUntil(() => node.getStatus(), (s) => s.synced && s.chainHeight === 2600, 40_000);
      expect(status.connectedPeers).toBe(1);
      const data = await node.getWalletData([ADDR_A]);
      expect(fmt(data.balanceSat)).toBe('6');
      expect(data.utxos.map((u) => u.txid)).toEqual([mainCredit.txid]);
      expect(peer.getDataRequests).toBeGreaterThan(2);
    } finally {
      await node.stop();
    }
  }, 60_000);

  it('scans a full wallet across more than 2000 headers in batches', async () => {
    const chain = new MockChain();
    const earlyCredit = makeSpendTx({ inputs: [{ txid: '12'.repeat(32), vout: 0 }], outputs: [{ address: ADDR_A, valueSat: 3_00000000n }] });
    chain.addBlock([makeCoinbaseTx(null, 0n, 1), earlyCredit]); // h1
    // The second header batch has 51 headers. That pushes the old tip (h2000) out of the 40-header recent list.
    chain.addEmptyBlocks(2049); // h2-h2050
    const lateCredit = makeSpendTx({ inputs: [{ txid: '34'.repeat(32), vout: 0 }], outputs: [{ address: ADDR_A, valueSat: 2_00000000n }] });
    chain.addBlock([makeCoinbaseTx(null, 0n, 2051), lateCredit]); // h2051
    const peer = new MockPeer(chain);
    const { node } = makeNode({ addresses: [ADDR_A], chain, peers: { 'peer.test': peer }, startMode: 'full' });
    await node.init();
    node.start();
    try {
      await waitUntil(() => node.getStatus(), (s) => s.synced && s.chainHeight === 2051, 25_000);
      expect(peer.headersRequests).toBeGreaterThanOrEqual(2);
      const data = await node.getWalletData([ADDR_A]);
      expect(fmt(data.balanceSat)).toBe('5');
      expect(data.utxos.map((u) => u.txid).sort()).toEqual([earlyCredit.txid, lateCredit.txid].sort());
    } finally {
      await node.stop();
    }
  }, 30_000);

  it('resyncs from the checkpoint after a reorg deeper than the undo window', async () => {
    const chain = new MockChain();
    const oldCredit = makeSpendTx({ inputs: [{ txid: '56'.repeat(32), vout: 0 }], outputs: [{ address: ADDR_A, valueSat: 7_00000000n }] });
    chain.addBlock([makeCoinbaseTx(null, 0n, 1), oldCredit]); // h1
    chain.addEmptyBlocks(129); // tip 130: more than the 128-block undo window
    const peer = new MockPeer(chain);
    const { node } = makeNode({ addresses: [ADDR_A], chain, peers: { 'peer.test': peer }, startMode: 'full' });
    await node.init();
    node.start();
    try {
      await waitUntil(() => node.getStatus(), (s) => s.synced, 15_000);
      expect(fmt((await node.getWalletData()).balanceSat)).toBe('7');

      // The peer moves to a longer chain that forks at the checkpoint (height 0) and has no payment to A.
      const fork = new MockChain();
      fork.blocks = [chain.blocks[0]];
      fork.addEmptyBlocks(140); // h1'-h140'
      peer.chain = fork;
      peer.announce(fork.tip.hash);
      await waitUntil(
        async () => ({ status: node.getStatus(), wallet: await node.getWalletData() }),
        ({ status, wallet }) => status.synced && status.chainHeight === 140 && wallet.balanceSat === 0n,
        20_000,
      );
      const data = await node.getWalletData();
      expect(data.utxos).toHaveLength(0);
      expect(data.txs).toHaveLength(0);
      expect(peer.connectedCount).toBeGreaterThanOrEqual(2);
    } finally {
      await node.stop();
    }
  }, 30_000);

  it('reports used addresses and removes them again after a reorg rollback', async () => {
    const chain = new MockChain();
    chain.addBlock([
      makeCoinbaseTx(null, 0n, 1),
      makeSpendTx({ inputs: [{ txid: 'ab'.repeat(32), vout: 0 }], outputs: [{ address: ADDR_A, valueSat: 5_00000000n }] }),
    ]); // h1
    chain.addBlock([
      makeCoinbaseTx(null, 0n, 2),
      makeSpendTx({ inputs: [{ txid: 'cd'.repeat(32), vout: 0 }], outputs: [{ address: ADDR_B, valueSat: 2_00000000n }] }),
    ]); // h2
    chain.addBlock([makeCoinbaseTx(null, 0n, 3)]); // h3
    const peer = new MockPeer(chain);
    const { node } = makeNode({ addresses: [ADDR_A, ADDR_B], chain, peers: { 'peer.test': peer }, startMode: 'full' });
    await node.init();
    node.start();
    try {
      await waitUntil(() => node.getStatus(), (s) => s.synced && s.chainHeight === 3);
      let data = await node.getWalletData();
      expect(data.usedAddresses).toEqual(expect.arrayContaining([ADDR_A, ADDR_B]));

      // Fork after block 1 with a longer branch that has no payment to B.
      const fork = new MockChain();
      fork.blocks = [chain.blocks[0], chain.blocks[1]];
      fork.addEmptyBlocks(3); // h2', h3', h4' -> tip 4
      peer.chain = fork;
      peer.announce(fork.tip.hash);
      await waitUntil(
        async () => ({ status: node.getStatus(), wallet: await node.getWalletData() }),
        ({ status, wallet }) => status.synced && status.chainHeight === 4 && (wallet.usedAddresses ?? []).length === 1,
        20_000,
      );
      data = await node.getWalletData();
      expect(data.usedAddresses).toContain(ADDR_A);
      expect(data.usedAddresses).not.toContain(ADDR_B);
      expect(fmt(data.balanceSat)).toBe('5');
    } finally {
      await node.stop();
    }
  }, 25_000);

  it('checks the chain with other peers and switches away from an outvoted peer', async () => {
    const main = new MockChain();
    const mainCredit = makeSpendTx({ inputs: [{ txid: 'a1'.repeat(32), vout: 0 }], outputs: [{ address: ADDR_A, valueSat: 8_00000000n }] });
    main.addBlock([makeCoinbaseTx(null, 0n, 1), mainCredit]); // h1
    main.addEmptyBlocks(4); // tip 5

    const fork = new MockChain();
    fork.blocks = [main.blocks[0]];
    fork.addEmptyBlocks(3); // tip 3, no payment to A

    const forkPeer = new MockPeer(fork);
    const mainPeer1 = new MockPeer(main);
    const mainPeer2 = new MockPeer(main);
    const logs: string[] = [];
    const transportFactory = createMockTransportFactory({ 'fork.test': forkPeer, 'main1.test': mainPeer1, 'main2.test': mainPeer2 });
    const node = new LiteDogeLightNode({
      walletId: makeWalletId([ADDR_A]),
      addresses: [ADDR_A],
      peers: ['fork.test', 'main1.test', 'main2.test'],
      startMode: 'full',
      checkpoint: { height: 0, hash: main.blocks[0].hash },
      store: new MemoryStateStore(),
      transportFactory,
      onLog: (scope, message) => logs.push(`${scope}: ${message}`),
    });
    await node.init();
    node.start();
    try {
      await waitUntil(
        async () => ({ status: node.getStatus(), wallet: await node.getWalletData() }),
        ({ status, wallet }) => status.synced && status.chainHeight === 5 && wallet.balanceSat === 8_00000000n,
        25_000,
      );
      const status = node.getStatus();
      expect(status.consensus).toBe('agree');
      expect(status.peersAgree).toBeGreaterThanOrEqual(1);
      expect(transportFactory.connectAttempts.some((attempt) => attempt.startsWith('fork.test'))).toBe(true);
      expect(forkPeer.connectedCount).toBeGreaterThanOrEqual(2); // primary connection and later chain-check probe
      expect(logs.some((line) => /Chain check/.test(line))).toBe(true);
      expect(logs.some((line) => /disagrees with the other peers/.test(line))).toBe(true);
      const data = await node.getWalletData();
      expect(data.txs.some((t) => t.txid === mainCredit.txid)).toBe(true);
    } finally {
      await node.stop();
    }
  }, 30_000);

  it('switches to a peer that has a longer chain', async () => {
    const full = new MockChain();
    const early = makeSpendTx({ inputs: [{ txid: 'a2'.repeat(32), vout: 0 }], outputs: [{ address: ADDR_A, valueSat: 2_00000000n }] });
    full.addBlock([makeCoinbaseTx(null, 0n, 1), early]); // h1
    full.addEmptyBlocks(3); // h2-h4: tip of the peer that is behind
    const late = makeSpendTx({ inputs: [{ txid: 'b2'.repeat(32), vout: 0 }], outputs: [{ address: ADDR_A, valueSat: 3_00000000n }] });
    full.addBlock([makeCoinbaseTx(null, 0n, 5), late]); // h5
    full.addEmptyBlocks(1); // h6
    const behind = new MockChain();
    behind.blocks = full.blocks.slice(0, 5); // h0-h4
    const behindPeer = new MockPeer(behind);
    const fullPeer = new MockPeer(full);
    const logs: string[] = [];
    const node = new LiteDogeLightNode({
      walletId: makeWalletId([ADDR_A]),
      addresses: [ADDR_A],
      peers: ['behind.test', 'full.test'],
      startMode: 'full',
      checkpoint: { height: 0, hash: full.blocks[0].hash },
      store: new MemoryStateStore(),
      transportFactory: createMockTransportFactory({ 'behind.test': behindPeer, 'full.test': fullPeer }),
      onLog: (scope, message) => logs.push(`${scope}: ${message}`),
    });
    await node.init();
    node.start();
    try {
      const status = await waitUntil(() => node.getStatus(), (s) => s.synced && s.chainHeight === 6, 20_000);
      const data = await node.getWalletData();
      expect(fmt(data.balanceSat)).toBe('5');
      expect(data.utxos.map((u) => u.txid).sort()).toEqual([early.txid, late.txid].sort());
      expect(fullPeer.connectedCount).toBeGreaterThanOrEqual(1);
      expect(status.consensus).toBe('agree');
      expect(logs.some((line) => /has a longer chain/.test(line))).toBe(true);
    } finally {
      await node.stop();
    }
  }, 25_000);

  it('rejects peer headers that do not match a bundled checkpoint', async () => {
    const chain = new MockChain();
    chain.addEmptyBlocks(2);
    const peer = new MockPeer(chain);
    const node = new LiteDogeLightNode({
      walletId: makeWalletId([ADDR_A]),
      addresses: [ADDR_A],
      peers: ['peer.test'],
      startMode: 'full',
      checkpoint: { height: 0, hash: chain.blocks[0].hash },
      checkpoints: [
        { height: 0, hash: chain.blocks[0].hash },
        { height: 1, hash: '11'.repeat(32) },
      ],
      store: new MemoryStateStore(),
      transportFactory: createMockTransportFactory({ 'peer.test': peer }),
    });
    await node.init();
    node.start();
    try {
      const status = await waitUntil(
        () => node.getStatus(),
        (s) => !s.synced && Boolean(s.error && s.error.includes('checkpoint')),
        8000,
      );
      expect(status.error).toMatch(/checkpoint/);
      expect(status.chainHeight).toBe(0);
      expect((await node.getWalletData()).synced).toBe(false);
    } finally {
      await node.stop();
    }
  }, 15_000);

  it('starts from the newer built-in anchor when the saved state never left the old one', async () => {
    const chain = new MockChain();
    chain.addEmptyBlocks(6); // h1-h6
    const peer = new MockPeer(chain);
    const store = new MemoryStateStore();
    const walletId = makeWalletId([ADDR_A]);
    // A saved state from an older app: it sits on its anchor (block 2), with no headers or blocks after it.
    await store.save({
      version: 1,
      walletId,
      anchorHeight: 2,
      anchorHash: chain.blocks[2].hash,
      headerHeight: 2,
      headerHash: chain.blocks[2].hash,
      headerTime: 0,
      recentHeaders: [{ height: 2, hash: chain.blocks[2].hash }],
      startMode: 'new',
      scanStartHeight: null,
      scanHeight: 2,
      utxos: [],
      history: [],
      undos: [],
      pending: [],
      usedAddresses: [],
      updatedAt: 1,
    });
    const transportFactory = createMockTransportFactory({ 'peer.test': peer });
    const node = new LiteDogeLightNode({
      walletId,
      addresses: [ADDR_A],
      peers: ['peer.test'],
      startMode: 'new',
      checkpoint: { height: 4, hash: chain.blocks[4].hash },
      store,
      transportFactory,
    });
    await node.init();
    node.start();
    try {
      await waitUntil(() => node.getStatus(), (s) => s.synced && s.chainHeight === 6, 15_000);
      const saved = await store.load(walletId);
      expect(saved?.anchorHeight).toBe(4);
      expect(saved?.anchorHash).toBe(chain.blocks[4].hash);
      expect(saved?.headerHeight).toBe(6);
      expect(transportFactory.connectAttempts[0]).toBe('peer.test:17014');
    } finally {
      await node.stop();
    }
  }, 20_000);

  it('keeps the saved anchor for a state that already scanned blocks', async () => {
    const chain = new MockChain();
    chain.addEmptyBlocks(3); // h1-h3
    const credit = makeSpendTx({ inputs: [{ txid: '77'.repeat(32), vout: 0 }], outputs: [{ address: ADDR_A, valueSat: 2_00000000n }] });
    chain.addBlock([makeCoinbaseTx(null, 0n, 4), credit]); // h4
    chain.addEmptyBlocks(2); // h5-h6
    const peer = new MockPeer(chain);
    const store = new MemoryStateStore();
    const walletId = makeWalletId([ADDR_A]);
    // A saved wallet that scanned from the older anchor (block 2) and saw block 3.
    await store.save({
      version: 1,
      walletId,
      anchorHeight: 2,
      anchorHash: chain.blocks[2].hash,
      headerHeight: 3,
      headerHash: chain.blocks[3].hash,
      headerTime: 0,
      recentHeaders: [
        { height: 2, hash: chain.blocks[2].hash },
        { height: 3, hash: chain.blocks[3].hash },
      ],
      startMode: 'full',
      scanStartHeight: 3,
      scanHeight: 3,
      utxos: [],
      history: [],
      undos: [{ height: 3, created: [], spent: [], txids: [] }],
      pending: [],
      usedAddresses: [],
      updatedAt: 1,
    });
    const node = new LiteDogeLightNode({
      walletId,
      addresses: [ADDR_A],
      peers: ['peer.test'],
      startMode: 'full',
      checkpoint: { height: 4, hash: chain.blocks[4].hash },
      store,
      transportFactory: createMockTransportFactory({ 'peer.test': peer }),
    });
    await node.init();
    node.start();
    try {
      await waitUntil(() => node.getStatus(), (s) => s.synced && s.chainHeight === 6, 15_000);
      const data = await node.getWalletData();
      expect(fmt(data.balanceSat)).toBe('2');
      expect(data.utxos.map((u) => u.txid)).toEqual([credit.txid]);
      const saved = await store.load(walletId);
      expect(saved?.anchorHeight).toBe(2);
      expect(saved?.headerHeight).toBe(6);
    } finally {
      await node.stop();
    }
  }, 20_000);

  it('skips a peer that is below the built-in checkpoint', async () => {
    const chain = new MockChain();
    chain.addEmptyBlocks(6); // h1-h6
    const behind = new MockChain();
    behind.blocks = chain.blocks.slice(0, 4); // h0-h3: below the anchor
    const behindPeer = new MockPeer(behind);
    const fullPeer = new MockPeer(chain);
    const logs: string[] = [];
    const transportFactory = createMockTransportFactory({ 'behind.test': behindPeer, 'full.test': fullPeer });
    const node = new LiteDogeLightNode({
      walletId: makeWalletId([ADDR_A]),
      addresses: [ADDR_A],
      peers: ['behind.test', 'full.test'],
      startMode: 'new',
      checkpoint: { height: 4, hash: chain.blocks[4].hash },
      store: new MemoryStateStore(),
      transportFactory,
      onLog: (scope, message) => logs.push(`${scope}: ${message}`),
    });
    await node.init();
    node.start();
    try {
      const status = await waitUntil(() => node.getStatus(), (s) => s.synced && s.chainHeight === 6, 15_000);
      expect(transportFactory.connectAttempts[0]).toBe('behind.test:17014');
      expect(logs.some((line) => /below the built-in checkpoint at block 4/.test(line))).toBe(true);
      expect(behindPeer.connectedCount).toBeGreaterThanOrEqual(1);
      expect(fullPeer.connectedCount).toBeGreaterThanOrEqual(1);
      expect(status.connectedPeers).toBe(1);
    } finally {
      await node.stop();
    }
  }, 20_000);

  it('does not treat empty headers from a forked peer as the tip', async () => {
    const chain = new MockChain();
    chain.addEmptyBlocks(6); // h1-h6
    const fork = new MockChain();
    fork.addEmptyBlocks(8); // a longer chain that shares only the genesis block
    const forkPeer = new MockPeer(fork);
    const fullPeer = new MockPeer(chain);
    const transportFactory = createMockTransportFactory({ 'fork.test': forkPeer, 'full.test': fullPeer });
    const node = new LiteDogeLightNode({
      walletId: makeWalletId([ADDR_A]),
      addresses: [ADDR_A],
      peers: ['fork.test', 'full.test'],
      startMode: 'new',
      checkpoint: { height: 4, hash: chain.blocks[4].hash },
      store: new MemoryStateStore(),
      transportFactory,
    });
    await node.init();
    node.start();
    try {
      const status = await waitUntil(() => node.getStatus(), (s) => s.synced && s.chainHeight === 6, 15_000);
      expect(transportFactory.connectAttempts.slice(0, 2)).toEqual(['fork.test:17014', 'full.test:17014']);
      expect(fullPeer.connectedCount).toBeGreaterThanOrEqual(1);
      expect(status.error).toBeNull();
    } finally {
      await node.stop();
    }
  }, 20_000);

  it('uses peers added to the running node at once and keeps its synced state', async () => {
    const main = new MockChain();
    const credit = makeSpendTx({ inputs: [{ txid: 'c3'.repeat(32), vout: 0 }], outputs: [{ address: ADDR_A, valueSat: 6_00000000n }] });
    main.addBlock([makeCoinbaseTx(null, 0n, 1), credit]); // h1
    main.addEmptyBlocks(4); // tip 5
    const stale = new MockChain();
    stale.blocks = [main.blocks[0]];
    stale.addEmptyBlocks(3); // tip 3, shares only the genesis block with the main chain
    const stalePeer = new MockPeer(stale);
    const mainPeer1 = new MockPeer(main);
    const mainPeer2 = new MockPeer(main);
    const logs: string[] = [];
    const transportFactory = createMockTransportFactory({ 'stale.test': stalePeer, 'main1.test': mainPeer1, 'main2.test': mainPeer2 });
    const node = new LiteDogeLightNode({
      walletId: makeWalletId([ADDR_A]),
      addresses: [ADDR_A],
      peers: ['stale.test'],
      startMode: 'new',
      checkpoint: { height: 0, hash: main.blocks[0].hash },
      store: new MemoryStateStore(),
      transportFactory,
      onLog: (scope, message) => logs.push(`${scope}: ${message}`),
    });
    await node.init();
    node.start();
    try {
      await waitUntil(() => node.getStatus(), (s) => s.synced && s.chainHeight === 3, 10_000);
      // Saved list after Load from explorer: the old peer stays first, the new peers go at the end.
      node.setPeers(['stale.test', 'main1.test', 'main2.test']);
      // Same running node: the synced view does not reset while the added peers are checked.
      expect(node.getStatus().synced).toBe(true);
      expect(node.getStatus().chainHeight).toBe(3);
      const status = await waitUntil(() => node.getStatus(), (s) => s.synced && s.chainHeight === 5, 20_000);
      expect(status.connectedPeers).toBe(1);
      expect(status.totalPeers).toBe(3);
      expect(logs.some((line) => /Chain check with main1\.test:17014: disagree/.test(line))).toBe(true);
      const data = await node.getWalletData();
      expect(fmt(data.balanceSat)).toBe('6');
      expect(data.txs.some((t) => t.txid === credit.txid)).toBe(true);
      expect(transportFactory.connectAttempts.some((attempt) => attempt.startsWith('main1.test'))).toBe(true);
      expect(transportFactory.connectAttempts.some((attempt) => attempt.startsWith('main2.test'))).toBe(true);
    } finally {
      await node.stop();
    }
  }, 30_000);

  it('drops a pending connection attempt when a new peer is added and tries it first', async () => {
    const chain = new MockChain();
    const credit = makeSpendTx({ inputs: [{ txid: 'c4'.repeat(32), vout: 0 }], outputs: [{ address: ADDR_A, valueSat: 2_00000000n }] });
    chain.addBlock([makeCoinbaseTx(null, 0n, 1), credit]); // h1
    chain.addEmptyBlocks(2); // tip 3
    const peer = new MockPeer(chain);
    const transportFactory = createMockTransportFactory({ 'hang.test': { hang: true }, 'peer.test': peer });
    const node = new LiteDogeLightNode({
      walletId: makeWalletId([ADDR_A]),
      addresses: [ADDR_A],
      peers: ['hang.test'],
      startMode: 'new',
      checkpoint: { height: 0, hash: chain.blocks[0].hash },
      store: new MemoryStateStore(),
      transportFactory,
    });
    await node.init();
    node.start();
    try {
      await waitUntil(() => transportFactory.connectAttempts.length, (n) => n > 0, 5000);
      expect(transportFactory.connectAttempts[0]).toBe('hang.test:17014');
      node.setPeers(['hang.test', 'peer.test']);
      await waitUntil(() => node.getStatus(), (s) => s.synced && s.chainHeight === 3, 10_000);
      expect(transportFactory.connectAttempts.slice(0, 2)).toEqual(['hang.test:17014', 'peer.test:17014']);
      const data = await node.getWalletData();
      expect(fmt(data.balanceSat)).toBe('2');
    } finally {
      await node.stop();
    }
  }, 20_000);
});

describe('LiteDoge light node broadcast and reorgs', () => {
  it('broadcasts a signed transaction, shows it pending, confirms it, then rolls back a reorg', async () => {
    const keys = new WalletKeys({ wif: realWif() });
    expect(keys.receiveAddresses[0]).toBe(ADDR_A);
    const chain = new MockChain();
    const funding = makeSpendTx({ inputs: [{ txid: 'ff'.repeat(32), vout: 0 }], outputs: [{ address: ADDR_A, valueSat: 10_00000000n }] });
    chain.addBlock([makeCoinbaseTx(null, 0n, 1), funding]); // h1
    chain.addEmptyBlocks(3); // h2-h4
    const peer = new MockPeer(chain);
    const { node } = makeNode({ addresses: keys.allAddresses, chain, peers: { 'peer.test': peer }, startMode: 'full' });
    await node.init();
    node.start();
    try {
      await waitUntil(() => node.getStatus(), (s) => s.synced);
      let data = await node.getWalletData();
      expect(fmt(data.balanceSat)).toBe('10');
      const spendable = data.utxos.filter((u) => u.spendable);
      expect(spendable).toHaveLength(1);

      const built = buildSignedTransaction({
        utxos: spendable,
        recipient: ADDR_B,
        amountSat: 3_00000000n,
        changeAddress: keys.changeAddress(),
        getKey: (address) => keys.getKey(address),
        nowSeconds: 1_700_001_000,
      });
      expect(built.changeSat).toBeGreaterThan(0n);
      const result = await node.broadcast(built.rawHex);
      expect(result.txid).toBe(built.txid);
      expect(peer.receivedTxs).toContain(built.txid);

      // Pending view: money leaves at once, change is not spendable until confirmed.
      data = await node.getWalletData();
      expect(data.txs[0].txid).toBe(built.txid);
      expect(data.txs[0].pending).toBe(true);
      expect(data.txs[0].confirmations).toBe(0);
      expect(data.balanceSat).toBe(10_00000000n - 3_00000000n - built.feeSat);
      expect(data.spendableSat).toBe(0n);
      expect(data.utxos[0].spendable).toBe(false);

      // Mine the transaction into block 5 and announce it.
      const confirmBlock = chain.addBlock([makeCoinbaseTx(null, 0n, 5), { raw: built.raw, txid: built.txid, outputs: built.outputs }]);
      peer.announce(confirmBlock.hash);
      await waitUntil(async () => (await node.getWalletData()).txs, (txs) => txs.length > 0 && !txs[0].pending && txs[0].confirmations === 1);
      data = await node.getWalletData();
      const expectedChange = 10_00000000n - 3_00000000n - built.feeSat;
      expect(data.balanceSat).toBe(expectedChange);
      expect(data.spendableSat).toBe(expectedChange);
      expect(data.txs[0].deltaSat).toBe(-(3_00000000n + built.feeSat));
      expect(data.utxos).toHaveLength(1);
      expect(data.utxos[0].valueSat).toBe(expectedChange);
      expect(node.getStatus().synced).toBe(true);

      // Reorg block 5 away: new blocks 5' and 6' do not include the payment.
      // The payment must go back to pending, lock its input again and be sent to the peer again.
      const expectedDebit = 3_00000000n + built.feeSat;
      const reorged = chain.reorgFrom(4, [[makeCoinbaseTx(null, 0n, 105)], [makeCoinbaseTx(null, 0n, 106)]]);
      peer.announce(reorged[reorged.length - 1].hash);
      await waitUntil(async () => {
        const status = node.getStatus();
        const wallet = await node.getWalletData();
        return { status, wallet };
      }, ({ status, wallet }) =>
        status.synced && status.chainHeight === 6 && wallet.balanceSat === 10_00000000n - expectedDebit && wallet.txs.some((t) => t.txid === built.txid && t.pending),
      );
      data = await node.getWalletData();
      expect(fmt(data.balanceSat)).toBe(fmt(10_00000000n - expectedDebit));
      expect(fmt(data.spendableSat)).toBe('0');
      expect(data.txs[0].txid).toBe(built.txid);
      expect(data.txs[0].pending).toBe(true);
      expect(data.utxos).toHaveLength(1);
      expect(data.utxos[0].txid).toBe(funding.txid);
      expect(data.utxos[0].spendable).toBe(false);
      expect(peer.receivedTxs.filter((id) => id === built.txid).length).toBeGreaterThanOrEqual(2);

      // Include the payment again on the new branch: it confirms a second time.
      const reconfirm = chain.addBlock([makeCoinbaseTx(null, 0n, 7), { raw: built.raw, txid: built.txid, outputs: built.outputs }]);
      peer.announce(reconfirm.hash);
      await waitUntil(async () => (await node.getWalletData()).txs, (txs) => txs.length > 0 && !txs[0].pending && txs[0].confirmations === 1);
      data = await node.getWalletData();
      expect(data.balanceSat).toBe(expectedChange);
      expect(data.spendableSat).toBe(expectedChange);
      expect(data.utxos).toHaveLength(1);
      expect(data.utxos[0].valueSat).toBe(expectedChange);
    } finally {
      await node.stop();
    }
  }, 30_000);

  it('keeps its synced chain when a peer sends a shorter fork', async () => {
    const chain = new MockChain();
    const credit = makeSpendTx({ inputs: [{ txid: '77'.repeat(32), vout: 0 }], outputs: [{ address: ADDR_A, valueSat: 6_00000000n }] });
    chain.addBlock([makeCoinbaseTx(null, 0n, 1), credit]); // h1
    chain.addEmptyBlocks(3); // h2-h4
    const peer = new MockPeer(chain);
    const { node } = makeNode({ addresses: [ADDR_A], chain, peers: { 'peer.test': peer }, startMode: 'full' });
    await node.init();
    node.start();
    try {
      await waitUntil(() => node.getStatus(), (s) => s.synced && s.chainHeight === 4);
      // The peer switches to a different chain that forks right after the anchor and is shorter.
      const fork = new MockChain();
      fork.blocks = [chain.blocks[0]];
      fork.addEmptyBlocks(2); // h1', h2'
      peer.chain = fork;
      peer.announce(fork.tip.hash);
      // Give the node time to see the fork, reject it and reconnect.
      await new Promise((resolve) => setTimeout(resolve, 2500));
      const status = node.getStatus();
      expect(status.chainHeight).toBe(4);
      expect(status.synced).toBe(true);
      expect(peer.headersRequests).toBeGreaterThan(1);
      const data = await node.getWalletData();
      expect(fmt(data.balanceSat)).toBe('6');
      expect(data.utxos).toHaveLength(1);
      expect(data.utxos[0].txid).toBe(credit.txid);
    } finally {
      await node.stop();
    }
  }, 20_000);

  it('follows a longer fork when the first headers batch ends below the saved tip', async () => {
    // Stale branch: tip 2001. Main branch: tip 2005, sharing only the genesis block.
    // The main peer's first headers batch (1..2000) ends below the saved tip 2001.
    const stale = new MockChain();
    stale.addEmptyBlocks(2000);
    const staleCredit = makeSpendTx({ inputs: [{ txid: '51'.repeat(32), vout: 0 }], outputs: [{ address: ADDR_A, valueSat: 9_00000000n }] });
    stale.addBlock([makeCoinbaseTx(null, 0n, 2001), staleCredit]); // h2001
    const main = new MockChain();
    main.blocks = [stale.blocks[0]];
    main.addEmptyBlocks(2002); // h1-h2002
    const mainCredit = makeSpendTx({ inputs: [{ txid: '52'.repeat(32), vout: 0 }], outputs: [{ address: ADDR_A, valueSat: 4_00000000n }] });
    main.addBlock([makeCoinbaseTx(null, 0n, 2003), mainCredit]); // h2003
    main.addEmptyBlocks(2); // h2004-h2005

    const peer = new MockPeer(stale);
    const { node } = makeNode({ addresses: [ADDR_A], chain: stale, peers: { 'peer.test': peer } });
    await node.init();
    node.start();
    try {
      await waitUntil(() => node.getStatus(), (s) => s.synced && s.chainHeight === 2001, 25_000);
      expect(fmt((await node.getWalletData([ADDR_A])).balanceSat)).toBe('9');

      // The same peer switches to the longer main branch and announces it.
      peer.chain = main;
      peer.announce(main.tip.hash);
      const status = await waitUntil(() => node.getStatus(), (s) => s.synced && s.chainHeight === 2005, 35_000);
      expect(status.connectedPeers).toBe(1);
      const data = await node.getWalletData([ADDR_A]);
      expect(fmt(data.balanceSat)).toBe('4');
      expect(data.txs.some((t) => t.txid === mainCredit.txid)).toBe(true);
      expect(data.txs.some((t) => t.txid === staleCredit.txid)).toBe(false);
      expect(data.utxos.map((u) => u.txid)).toEqual([mainCredit.txid]);
      expect(peer.connectedCount).toBeGreaterThanOrEqual(1);
    } finally {
      await node.stop();
    }
  }, 60_000);

  it('switches to a longer-chain peer when the probe batch ends below the saved tip', async () => {
    // The primary peer serves the stale branch (tip 2001). The other peer is on the main
    // branch (tip 2005). The probe's first headers batch (1..2000) ends below the saved
    // tip, so only the peer's reported height shows that it is ahead.
    const stale = new MockChain();
    stale.addEmptyBlocks(2000);
    stale.addBlock([makeCoinbaseTx(null, 0n, 31)]); // h2001
    const main = new MockChain();
    main.blocks = [stale.blocks[0]];
    main.addEmptyBlocks(2003); // h1-h2003
    const mainCredit = makeSpendTx({ inputs: [{ txid: '53'.repeat(32), vout: 0 }], outputs: [{ address: ADDR_A, valueSat: 6_00000000n }] });
    main.addBlock([makeCoinbaseTx(null, 0n, 2004), mainCredit]); // h2004
    main.addEmptyBlocks(1); // h2005

    const stalePeer = new MockPeer(stale);
    const mainPeer = new MockPeer(main);
    const logs: string[] = [];
    const transportFactory = createMockTransportFactory({ 'stale.test': stalePeer, 'main.test': mainPeer });
    const node = new LiteDogeLightNode({
      walletId: makeWalletId([ADDR_A]),
      addresses: [ADDR_A],
      peers: ['stale.test', 'main.test'],
      startMode: 'full',
      checkpoint: { height: 0, hash: stale.blocks[0].hash },
      store: new MemoryStateStore(),
      transportFactory,
      onLog: (scope, message) => logs.push(`${scope}: ${message}`),
    });
    await node.init();
    node.start();
    try {
      const { status } = await waitUntil(
        async () => ({ status: node.getStatus(), wallet: await node.getWalletData() }),
        ({ status, wallet }) => status.synced && status.chainHeight === 2005 && wallet.balanceSat === 6_00000000n,
        40_000,
      );
      expect(status.connectedPeers).toBe(1);
      expect(logs.some((line) => /Chain check with main\.test:17014: ahead\./.test(line))).toBe(true);
      expect(logs.some((line) => /main\.test:17014 has a longer chain/.test(line))).toBe(true);
      const data = await node.getWalletData();
      expect(data.txs).toHaveLength(1);
      expect(data.txs[0].txid).toBe(mainCredit.txid);
      expect(mainPeer.connectedCount).toBeGreaterThanOrEqual(1);
    } finally {
      await node.stop();
    }
  }, 60_000);

  it('rejects broadcasts that spend unknown coins or conflict with a pending payment', async () => {
    const keys = new WalletKeys({ wif: realWif() });
    const chain = new MockChain();
    // Two coins for A: a 5 LDOGE coin and a 4 LDOGE coin.
    const funding = makeSpendTx({
      inputs: [{ txid: '88'.repeat(32), vout: 0 }],
      outputs: [
        { address: ADDR_A, valueSat: 5_00000000n },
        { address: ADDR_A, valueSat: 4_00000000n },
      ],
    });
    chain.addBlock([makeCoinbaseTx(null, 0n, 1), funding]);
    const peer = new MockPeer(chain);
    const { node } = makeNode({ addresses: [ADDR_A], chain, peers: { 'peer.test': peer }, startMode: 'full' });
    await node.init();
    node.start();
    try {
      await waitUntil(() => node.getStatus(), (s) => s.synced);
      const data = await node.getWalletData();
      const spendable = data.utxos.filter((u) => u.spendable);
      expect(spendable).toHaveLength(2);
      // The first payment spends both coins.
      const first = buildSignedTransaction({
        utxos: spendable,
        recipient: ADDR_B,
        amountSat: 6_00000000n,
        changeAddress: keys.changeAddress(),
        getKey: (address) => keys.getKey(address),
        nowSeconds: 1_700_001_000,
      });
      expect(first.inputs).toHaveLength(2);
      await node.broadcast(first.rawHex);
      // The second payment spends only the 5 LDOGE coin: it conflicts with the pending payment.
      const second = buildSignedTransaction({
        utxos: spendable,
        recipient: ADDR_B,
        amountSat: 1_00000000n,
        changeAddress: keys.changeAddress(),
        getKey: (address) => keys.getKey(address),
        nowSeconds: 1_700_001_100,
      });
      expect(second.inputs).toHaveLength(1);
      expect(second.txid).not.toBe(first.txid);
      await expect(node.broadcast(second.rawHex)).rejects.toThrow(/pending payment/);

      const foreignRaw = serializeTx({
        version: 1,
        time: 1_700_001_200,
        inputs: [{ txid: '99'.repeat(32), vout: 0, scriptSig: Uint8Array.of(1, 0), sequence: 0xffffffff }],
        outputs: [{ valueSat: 1_00000000n, scriptPubKey: p2pkhScript(ADDR_B) }],
        lockTime: 0,
      });
      await expect(node.broadcast(bytesToHex(foreignRaw))).rejects.toThrow(/not in your wallet/);
      expect(peer.receivedTxs).toEqual([first.txid]);
    } finally {
      await node.stop();
    }
  }, 20_000);

  it('reconnects after a peer drops the connection and keeps pending state', async () => {
    const chain = new MockChain();
    const funding = makeSpendTx({ inputs: [{ txid: '12'.repeat(32), vout: 0 }], outputs: [{ address: ADDR_A, valueSat: 1_00000000n }] });
    chain.addBlock([makeCoinbaseTx(null, 0n, 1), funding]);
    const peer = new MockPeer(chain);
    const { node } = makeNode({ addresses: [ADDR_A], chain, peers: { 'peer.test': peer }, startMode: 'full' });
    await node.init();
    node.start();
    try {
      await waitUntil(() => node.getStatus(), (s) => s.synced);
      peer.dropConnection();
      await waitUntil(() => node.getStatus(), (s) => !s.nodeConnected || s.connectedPeers === 0, 3_000).catch(() => undefined);
      await waitUntil(() => node.getStatus(), (s) => s.nodeConnected && s.synced, 10_000);
      expect(peer.connectedCount).toBeGreaterThanOrEqual(2);
      const data = await node.getWalletData();
      expect(fmt(data.balanceSat)).toBe('1');
    } finally {
      await node.stop();
    }
  }, 20_000);

  it('marks a rejected payment as failed, frees its coins, and lets the user dismiss it and send again', async () => {
    const keys = new WalletKeys({ wif: realWif() });
    const chain = new MockChain();
    const funding = makeSpendTx({ inputs: [{ txid: '91'.repeat(32), vout: 0 }], outputs: [{ address: ADDR_A, valueSat: 10_00000000n }] });
    chain.addBlock([makeCoinbaseTx(null, 0n, 1), funding]);
    const peer = new MockPeer(chain);
    peer.onTx = (raw) => {
      const tx = parseRawTx(raw);
      peer.sendReject('tx', 0x10, 'min relay fee not met', tx.txid);
    };
    const { node } = makeNode({ addresses: [ADDR_A], chain, peers: { 'peer.test': peer }, startMode: 'full' });
    await node.init();
    node.start();
    try {
      await waitUntil(() => node.getStatus(), (s) => s.synced);
      let data = await node.getWalletData();
      const spendable = data.utxos.filter((u) => u.spendable);
      const first = buildSignedTransaction({
        utxos: spendable,
        recipient: ADDR_B,
        amountSat: 3_00000000n,
        changeAddress: keys.changeAddress(),
        getKey: (address) => keys.getKey(address),
        nowSeconds: 1_700_001_000,
      });
      await node.broadcast(first.rawHex);
      await waitUntil(async () => (await node.getWalletData()).txs, (txs) => txs.some((t) => t.txid === first.txid && t.failed));

      data = await node.getWalletData();
      const failed = data.txs.find((t) => t.txid === first.txid)!;
      expect(failed.failed).toBe(true);
      expect(failed.pending).toBe(false);
      expect(failed.rejectReason).toBe('min relay fee not met');
      expect(failed.rawHex).toBe(first.rawHex);
      expect(data.balanceSat).toBe(10_00000000n);
      expect(data.spendableSat).toBe(10_00000000n);
      expect(data.utxos.filter((u) => u.spendable)).toHaveLength(1);
      expect(node.getStatus().pendingCount).toBe(0);

      // Dismiss the failed entry and send a new payment with the freed coins.
      peer.onTx = undefined;
      await node.dismissPending(first.txid);
      await waitUntil(async () => (await node.getWalletData()).txs, (txs) => !txs.some((t) => t.txid === first.txid));
      data = await node.getWalletData();
      const second = buildSignedTransaction({
        utxos: data.utxos.filter((u) => u.spendable),
        recipient: ADDR_B,
        amountSat: 2_00000000n,
        changeAddress: keys.changeAddress(),
        getKey: (address) => keys.getKey(address),
        nowSeconds: 1_700_001_100,
      });
      const result = await node.broadcast(second.rawHex);
      expect(result.txid).toBe(second.txid);
      data = await node.getWalletData();
      expect(data.txs.find((t) => t.txid === second.txid)?.pending).toBe(true);
      expect(data.txs.some((t) => t.failed)).toBe(false);
      expect(peer.receivedTxs).toContain(second.txid);
    } finally {
      await node.stop();
    }
  }, 20_000);

  it('replaces a pending payment when a new payment spends the same coins', async () => {
    const keys = new WalletKeys({ wif: realWif() });
    const chain = new MockChain();
    const funding = makeSpendTx({ inputs: [{ txid: '92'.repeat(32), vout: 0 }], outputs: [{ address: ADDR_A, valueSat: 10_00000000n }] });
    chain.addBlock([makeCoinbaseTx(null, 0n, 1), funding]);
    const peer = new MockPeer(chain);
    const { node } = makeNode({ addresses: [ADDR_A], chain, peers: { 'peer.test': peer }, startMode: 'full' });
    await node.init();
    node.start();
    try {
      await waitUntil(() => node.getStatus(), (s) => s.synced);
      const data = await node.getWalletData();
      const spendable = data.utxos.filter((u) => u.spendable);
      const first = buildSignedTransaction({
        utxos: spendable,
        recipient: ADDR_B,
        amountSat: 3_00000000n,
        changeAddress: keys.changeAddress(),
        getKey: (address) => keys.getKey(address),
        nowSeconds: 1_700_001_000,
      });
      await node.broadcast(first.rawHex);
      const second = buildSignedTransaction({
        utxos: spendable,
        recipient: ADDR_B,
        amountSat: 2_00000000n,
        changeAddress: keys.changeAddress(),
        getKey: (address) => keys.getKey(address),
        nowSeconds: 1_700_001_100,
      });
      expect(second.txid).not.toBe(first.txid);
      expect(second.inputs.map((i) => `${i.txid}:${i.vout}`)).toEqual(first.inputs.map((i) => `${i.txid}:${i.vout}`));
      const result = await node.broadcast(second.rawHex);
      expect(result.txid).toBe(second.txid);
      const after = await node.getWalletData();
      const pending = after.txs.filter((t) => t.pending);
      expect(pending).toHaveLength(1);
      expect(pending[0].txid).toBe(second.txid);
      expect(after.txs.some((t) => t.txid === first.txid)).toBe(false);
      expect(after.balanceSat).toBe(10_00000000n - 2_00000000n - second.feeSat);
      expect(peer.receivedTxs).toEqual([first.txid, second.txid]);
      expect(node.getStatus().pendingCount).toBe(1);
    } finally {
      await node.stop();
    }
  }, 20_000);

  it('relays a broadcast payment to other peers as well', async () => {
    const keys = new WalletKeys({ wif: realWif() });
    const chain = new MockChain();
    const funding = makeSpendTx({ inputs: [{ txid: 'a2'.repeat(32), vout: 0 }], outputs: [{ address: ADDR_A, valueSat: 6_00000000n }] });
    chain.addBlock([makeCoinbaseTx(null, 0n, 1), funding]);
    const primary = new MockPeer(chain);
    const relayA = new MockPeer(chain);
    const relayB = new MockPeer(chain);
    const { node } = makeNode({
      addresses: [ADDR_A],
      chain,
      peers: { 'primary.test': primary, 'relaya.test': relayA, 'relayb.test': relayB },
      startMode: 'full',
    });
    await node.init();
    node.start();
    try {
      await waitUntil(() => node.getStatus(), (s) => s.synced && (s.peersChecked ?? 0) > 0, 15_000);
      const data = await node.getWalletData();
      const built = buildSignedTransaction({
        utxos: data.utxos.filter((u) => u.spendable),
        recipient: ADDR_B,
        amountSat: 1_00000000n,
        changeAddress: keys.changeAddress(),
        getKey: (address) => keys.getKey(address),
        nowSeconds: 1_700_001_000,
      });
      const beforeA = relayA.receivedTxs.length;
      const beforeB = relayB.receivedTxs.length;
      const result = await node.broadcast(built.rawHex);
      expect(result.txid).toBe(built.txid);
      expect(primary.receivedTxs).toContain(built.txid);
      expect(relayA.receivedTxs.slice(beforeA)).toContain(built.txid);
      expect(relayB.receivedTxs.slice(beforeB)).toContain(built.txid);
    } finally {
      await node.stop();
    }
  }, 20_000);
});

function realWif(): string {
  return encodeWif(hexToBytesLocal(PRIV_A), true);
}

function hexToBytesLocal(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}
