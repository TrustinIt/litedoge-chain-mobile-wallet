import { afterEach, describe, expect, it, vi } from 'vitest';
import { ExplorerClient, addNewPeers, checkExplorerUrl, coinsToSat, fetchExplorerOverview, fetchExplorerPeers, lookupExplorer, testExplorer } from '../src/lib/explorer';
import { DEFAULT_EXPLORER_URL, defaultSettings, loadSettings, saveSettings, SETTINGS_STORAGE_KEY } from '../src/lib/wallet';

const ADDR_A = 'dWLEmTQyHgBYV5omvjGPQzE3KMrHzKyjmE';
const ADDR_B = 'dbkL3GxiQU93WfnEwoMkf5LmtzTwxd9YTM';
const ADDR_UNUSED = 'dUnusedWalletAddress000000000000000000';

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Fake eIquidus explorer that answers the public endpoints the wallet reads. Path -> response body. */
function stubExplorer(routes: Record<string, string>): { calls: string[] } {
  const calls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: unknown) => {
      const url = String(input);
      calls.push(url);
      const path = new URL(url).pathname;
      const body = routes[path];
      if (body === undefined) return { ok: false, status: 404, text: async () => 'not found' };
      return { ok: true, status: 200, text: async () => body };
    }),
  );
  return { calls };
}

type NativeRoute = { status: number; body: string } | { timedOut: true } | { error: string };

/** Fake mobile app shell with the httpGet bridge. The shell answers through __litedogeApp.onEvent. */
function stubNativeHttpGet(routes: Record<string, NativeRoute>, platform: 'android' | 'ios' = 'android') {
  const calls: string[] = [];
  const win: Record<string, unknown> = {
    location: { protocol: platform === 'ios' ? 'http:' : 'https:' },
    LiteDogeApp: {
      getCapabilities: () => JSON.stringify({ biometric: false, sdk: 34, background: true, platform, biometry: 'none' }),
      httpGet: (type: string, url: string) => {
        calls.push(url);
        const route = routes[new URL(url).pathname];
        queueMicrotask(() => {
          const sink = (win as { __litedogeApp?: { onEvent: (t: string, d: string) => void } }).__litedogeApp;
          if (!sink) return;
          if (!route) sink.onEvent(type, JSON.stringify({ ok: true, status: 404, body: 'not found' }));
          else if ('timedOut' in route) sink.onEvent(type, JSON.stringify({ ok: false, error: 'The explorer did not answer in time.', timedOut: true }));
          else if ('error' in route) sink.onEvent(type, JSON.stringify({ ok: false, error: route.error }));
          else sink.onEvent(type, JSON.stringify({ ok: true, status: route.status, body: route.body }));
        });
      },
    },
  };
  vi.stubGlobal('window', win);
  return { calls, win };
}

function explorerRoutes(): Record<string, string> {
  return {
    '/ext/getbasicstats': JSON.stringify({ block_count: 1000, money_supply: '1', last_price_usd: '0' }),
    '/api/getblockcount': '1001\n',
    [`/ext/getaddress/${ADDR_A}`]: JSON.stringify({
      address: ADDR_A,
      sent: '1',
      received: '3',
      balance: '2',
      last_txs: [
        { addresses: 'tx2', type: 'vin' },
        { addresses: 'tx1', type: 'vout' },
      ],
    }),
    [`/ext/getaddress/${ADDR_B}`]: JSON.stringify({
      address: ADDR_B,
      sent: '0',
      received: '0.5',
      balance: '0.5',
      last_txs: [{ addresses: 'tx2', type: 'vin' }],
    }),
    [`/ext/getaddress/${ADDR_UNUSED}`]: JSON.stringify({ error: 'address not found.', hash: ADDR_UNUSED }),
    '/ext/gettx/tx1': JSON.stringify({
      active: 'tx',
      tx: {
        txid: 'tx1',
        vin: [{ addresses: 'outside_wallet', amount: '900000000' }],
        // Some explorer versions send amounts wrapped as Mongo Decimal128.
        vout: [{ addresses: ADDR_A, amount: { $numberDecimal: '200000000' } }],
        total: '200000000',
        timestamp: 1_700_000_000,
        blockhash: 'h990',
        blockindex: 990,
      },
      confirmations: 12,
      blockcount: 1001,
    }),
    '/ext/gettx/tx2': JSON.stringify({
      active: 'tx',
      tx: {
        txid: 'tx2',
        vin: [{ addresses: ADDR_A, amount: '100000000' }, { addresses: ADDR_B, amount: { $numberDecimal: '50000000' } }],
        vout: [{ addresses: 'outside_wallet', amount: '140000000' }],
        total: '140000000',
        timestamp: 1_700_000_100,
        blockhash: 'h995',
        blockindex: 995,
      },
      confirmations: 7,
      blockcount: 1001,
    }),
  };
}

function makeClient(url = 'http://explorer.test:3002/'): ExplorerClient {
  return new ExplorerClient({ ...defaultSettings(), chainMode: 'explorer', explorerUrl: url });
}

describe('explorer address checks', () => {
  it('accepts plain http(s) addresses and rejects bad input', () => {
    expect(checkExplorerUrl('  http://192.168.1.50:3002/// ')).toBe('http://192.168.1.50:3002');
    expect(checkExplorerUrl('https://explorer.example/ldoge/')).toBe('https://explorer.example/ldoge');
    expect(() => checkExplorerUrl('')).toThrow(/explorer address/i);
    expect(() => checkExplorerUrl('192.168.1.50:3002')).toThrow(/http/);
    expect(() => checkExplorerUrl('ftp://explorer.example')).toThrow(/http/);
    expect(() => checkExplorerUrl('http://user:pass@explorer.example')).toThrow(/user name or password/);
    expect(() => checkExplorerUrl('http://explorer.example:3002/?x=1')).toThrow(/\\? and #/);
    expect(() => checkExplorerUrl('http://explorer.example:3002/#top')).toThrow(/\\? and #/);
  });

  it('reads decimal coin amounts into satoshis exactly', () => {
    expect(coinsToSat('1.55615')).toBe(155615000n);
    expect(coinsToSat('2')).toBe(200000000n);
    expect(coinsToSat('0.00000001')).toBe(1n);
    expect(coinsToSat('1e-8')).toBe(1n);
    expect(coinsToSat('-0.5')).toBe(-50000000n);
    expect(coinsToSat({ $numberDecimal: '12.34' })).toBe(1234000000n);
    expect(() => coinsToSat('not a number')).toThrow();
    expect(() => coinsToSat('')).toThrow();
  });
});

describe('read-only explorer chain source', () => {
  it('reads status, balances and activity from the explorer public API', async () => {
    const { calls } = stubExplorer(explorerRoutes());
    const client = makeClient();

    const status = await client.getStatus();
    expect(status.kind).toBe('explorer');
    expect(status.backend).toBe('explorer');
    expect(status.available).toBe(true);
    expect(status.synced).toBe(true);
    expect(status.chainHeight).toBe(1001);
    expect(status.scannedHeight).toBe(1000);
    expect(status.progress).toBe(1);
    expect(status.nodeConnected).toBe(true);

    const wallet = await client.getWalletData([ADDR_A, ADDR_B, ADDR_UNUSED], 80);
    expect(wallet.synced).toBe(true);
    expect(wallet.balanceSat).toBe(250000000n);
    // eIquidus keeps address totals, not spendable coins. The wallet cannot build payments from it.
    expect(wallet.spendableSat).toBe(0n);
    expect(wallet.utxos).toEqual([]);
    expect(wallet.usedAddresses?.sort()).toEqual([ADDR_A, ADDR_B].sort());
    expect(wallet.chainHeight).toBe(1001);
    expect(wallet.txs.map((tx) => tx.txid)).toEqual(['tx2', 'tx1']);
    const [tx2, tx1] = wallet.txs;
    // tx2 spends 1 LDOGE from A and 0.5 LDOGE from B to an outside address.
    expect(tx2.deltaSat).toBe(-150000000n);
    expect(tx2.height).toBe(995);
    expect(tx2.time).toBe(1_700_000_100);
    expect(tx2.confirmations).toBe(7);
    expect(tx2.pending).toBe(false);
    // tx1 pays 2 LDOGE to A. Its amount is wrapped as Mongo Decimal128.
    expect(tx1.deltaSat).toBe(200000000n);
    expect(tx1.height).toBe(990);
    expect(tx1.confirmations).toBe(12);
    expect(calls.some((url) => url.endsWith(`/ext/getaddress/${ADDR_UNUSED}`))).toBe(true);

    // A second read uses the transaction cache and does not ask the explorer for the same details again.
    const txCallsBefore = calls.filter((url) => url.includes('/ext/gettx/')).length;
    expect(txCallsBefore).toBe(2);
    const again = await client.getWalletData([ADDR_A, ADDR_B], 80);
    expect(again.balanceSat).toBe(250000000n);
    expect(again.txs).toHaveLength(2);
    expect(calls.filter((url) => url.includes('/ext/gettx/')).length).toBe(txCallsBefore);
    // The explorer has no broadcast endpoint.
    await expect(client.broadcast('00')).rejects.toThrow(/read-only/i);
  });

  it('reports an explorer that is behind the node and still returns its data', async () => {
    stubExplorer({
      '/ext/getbasicstats': JSON.stringify({ block_count: 900 }),
      '/api/getblockcount': '1000',
    });
    const client = makeClient();
    const status = await client.getStatus();
    expect(status.available).toBe(true);
    expect(status.synced).toBe(false);
    expect(status.syncing).toBe(true);
    expect(status.chainHeight).toBe(1000);
    expect(status.scannedHeight).toBe(900);
    expect(status.progress).toBeCloseTo(0.9, 5);
    expect(status.message).toMatch(/100 blocks behind/);
  });

  it('reports an unreachable explorer and a disabled API clearly', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new TypeError('Failed to fetch'))));
    const offline = await makeClient().getStatus();
    expect(offline.available).toBe(false);
    expect(offline.synced).toBe(false);
    expect(offline.nodeConnected).toBe(false);
    expect(offline.error).toMatch(/Cannot reach the explorer/);
    expect(offline.error).toMatch(/CORS/);

    stubExplorer({
      '/ext/getbasicstats': JSON.stringify({ block_count: 1000 }),
      '/api/getblockcount': '1000',
      [`/ext/getaddress/${ADDR_A}`]: 'This method is disabled',
    });
    const client = makeClient();
    expect((await client.getStatus()).synced).toBe(true);
    await expect(client.getWalletData([ADDR_A], 80)).rejects.toThrow(/did not return data/);
  });

  it('saves and loads the explorer mode and address in settings', () => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => void store.delete(key),
      clear: () => store.clear(),
    });
    expect(defaultSettings().explorerUrl).toBe(DEFAULT_EXPLORER_URL);
    expect(DEFAULT_EXPLORER_URL).toBe('http://172.76.92.138:60001');
    saveSettings({ ...defaultSettings(), chainMode: 'explorer', explorerUrl: '  http://192.168.1.50:3002/  ' });
    const loaded = loadSettings();
    expect(loaded.chainMode).toBe('explorer');
    expect(loaded.explorerUrl).toBe('http://192.168.1.50:3002/');
    // Settings saved by an older build have no explorer address, so they get the default explorer.
    store.set(SETTINGS_STORAGE_KEY, JSON.stringify({ chainMode: 'lightnode', customServiceUrl: '', peers: [] }));
    const old = loadSettings();
    expect(old.chainMode).toBe('lightnode');
    expect(old.explorerUrl).toBe(DEFAULT_EXPLORER_URL);
    // A saved empty address also gets the default explorer, and the chain mode does not change.
    store.set(SETTINGS_STORAGE_KEY, JSON.stringify({ chainMode: 'service', customServiceUrl: '', explorerUrl: '', peers: [] }));
    const empty = loadSettings();
    expect(empty.chainMode).toBe('service');
    expect(empty.explorerUrl).toBe(DEFAULT_EXPLORER_URL);
    // The optional USD value is off by default and round-trips when turned on.
    expect(defaultSettings().showFiatValue).toBe(false);
    expect(empty.showFiatValue).toBe(false);
    saveSettings({ ...defaultSettings(), showFiatValue: true });
    expect(loadSettings().showFiatValue).toBe(true);
  });

  it('adds the explorer peers to the default list and upgrades an unchanged old default list', () => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => void store.delete(key),
      clear: () => store.clear(),
    });
    const peers = defaultSettings().peers;
    const explorerPeers = [
      '37.60.226.31',
      '4.1.228.165',
      '23.234.109.115',
      '23.234.111.179',
      '47.215.187.26',
      '47.6.168.230',
      '88.68.214.207',
      '45.8.148.63',
      '161.142.143.68',
      '62.47.128.165',
      '183.96.98.169',
      '98.97.136.209',
      '45.86.162.135',
    ];
    for (const ip of explorerPeers) expect(peers).toContain(ip);
    expect(new Set(peers).size).toBe(peers.length);

    // A saved list that is still exactly the old default list moves to the new defaults.
    const oldDefaults = [
      '45.86.162.135',
      '37.60.226.31',
      '4.1.228.165',
      '88.68.230.25',
      'seed01.litedogeofficial.org',
      'seed02.litedogeofficial.org',
      'seed03.litedogeofficial.org',
      'seed04.litedogeofficial.org',
      'seed05.litedogeofficial.org',
      'seed06.litedogeofficial.org',
      'seed07.litedogeofficial.org',
      'seed08.litedogeofficial.org',
      'ldoge.nerdlabs001.com',
    ];
    store.set(SETTINGS_STORAGE_KEY, JSON.stringify({ ...defaultSettings(), peers: oldDefaults }));
    expect(loadSettings().peers).toEqual(peers);

    // A custom peer list stays as saved.
    saveSettings({ ...defaultSettings(), peers: ['my-peer.example'] });
    expect(loadSettings().peers).toEqual(['my-peer.example']);
  });
});

describe('explorer check', () => {
  function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  }

  it('reports a wrong address without a request', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const bad = await testExplorer('192.168.1.50:3002');
    expect(bad.ok).toBe(false);
    expect(bad.cause).toBe('wrong-address');
    expect(bad.title).toMatch(/wrong address/i);
    expect(fetchMock).not.toHaveBeenCalled();
    const empty = await testExplorer('   ');
    expect(empty.cause).toBe('wrong-address');
    expect(empty.url).toBeNull();
  });

  it('names http blocked on an HTTPS page, but lets the mobile app try', async () => {
    vi.stubGlobal('window', { location: { protocol: 'https:' } });
    const fetchMock = vi.fn(async () => jsonResponse({ block_count: 10 }));
    vi.stubGlobal('fetch', fetchMock);
    const blocked = await testExplorer('http://172.76.92.138:60001');
    expect(blocked.ok).toBe(false);
    expect(blocked.cause).toBe('http-on-https');
    expect(blocked.title).toMatch(/https/i);
    expect(fetchMock).not.toHaveBeenCalled();
    // The Android WebView allows mixed content and has the LiteDogeApp bridge.
    vi.stubGlobal('window', { location: { protocol: 'https:' }, LiteDogeApp: {} });
    const inApp = await testExplorer('http://172.76.92.138:60001');
    expect(inApp.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalled();
  });

  it('reports a working explorer when basic stats answer', async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown, init?: RequestInit) => {
        calls.push(`${init?.mode ?? 'cors'} ${String(input)}`);
        return jsonResponse({ block_count: 5_525_000, money_supply: '16422580992' });
      }),
    );
    const good = await testExplorer('http://172.76.92.138:60001/');
    expect(good).toMatchObject({ ok: true, cause: 'ok', url: 'http://172.76.92.138:60001' });
    expect(good.message).toMatch(/only reads/i);
    expect(calls).toEqual(['cors http://172.76.92.138:60001/ext/getbasicstats']);
  });

  it('falls back to getsummary when getbasicstats is off, and names wrong-address data', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown) => {
        const path = new URL(String(input)).pathname;
        if (path === '/ext/getbasicstats') return new Response('not found', { status: 404 });
        if (path === '/ext/getsummary') return jsonResponse({ blockcount: 10, supply: '1' });
        return new Response('nope', { status: 404 });
      }),
    );
    const summary = await testExplorer('https://explorer.example');
    expect(summary.ok).toBe(true);
    // A 200 answer with no explorer data on getbasicstats still tries getsummary.
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown) => {
        const path = new URL(String(input)).pathname;
        return path === '/ext/getbasicstats' ? jsonResponse({}) : jsonResponse({ blockcount: 10, supply: '1' });
      }),
    );
    const emptyStats = await testExplorer('https://explorer.example');
    expect(emptyStats.ok).toBe(true);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>hello</html>', { status: 200 })));
    const html = await testExplorer('https://wallet.example');
    expect(html.ok).toBe(false);
    expect(html.cause).toBe('wrong-address');
    expect(html.message).toMatch(/not like a LiteDoge explorer/i);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('server error', { status: 500 })));
    const broken = await testExplorer('https://wallet.example');
    expect(broken.cause).toBe('wrong-address');
    expect(broken.message).toMatch(/HTTP 500/);
  });

  it('tells no CORS apart from no connection', async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown, init?: RequestInit) => {
        const mode = init?.mode ?? 'cors';
        calls.push(`${mode} ${String(input)}`);
        if (mode === 'cors') throw new TypeError('Failed to fetch');
        return { ok: false, status: 0, type: 'opaque' } as Response;
      }),
    );
    const cors = await testExplorer('https://explorer.example');
    expect(cors.ok).toBe(false);
    expect(cors.cause).toBe('no-cors');
    expect(cors.title).toMatch(/CORS/);
    expect(cors.message).toMatch(/webserver\.cors\.enabled/);
    expect(calls).toEqual(['cors https://explorer.example/ext/getbasicstats', 'no-cors https://explorer.example/ext/getbasicstats']);

    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    }));
    const offline = await testExplorer('https://explorer.example');
    expect(offline.cause).toBe('no-connection');
    expect(offline.title).toMatch(/no connection/i);
  });

  it('reads the explorer through the app bridge without CORS', async () => {
    const fetchMock = vi.fn(async () => {
      throw new TypeError('CORS blocked');
    });
    vi.stubGlobal('fetch', fetchMock);
    const native = stubNativeHttpGet({ '/ext/getbasicstats': { status: 200, body: JSON.stringify({ block_count: 42 }) } });
    const check = await testExplorer('https://explorer.example/');
    expect(check).toMatchObject({ ok: true, cause: 'ok', url: 'https://explorer.example' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(native.calls).toEqual(['https://explorer.example/ext/getbasicstats']);
  });

  it('names bridge failures: timeout, certificate and HTTP errors', async () => {
    stubNativeHttpGet({ '/ext/getbasicstats': { timedOut: true } });
    const slow = await testExplorer('https://explorer.example', 1000);
    expect(slow.cause).toBe('no-connection');
    expect(slow.message).toMatch(/did not answer in time/i);

    stubNativeHttpGet({ '/ext/getbasicstats': { error: 'The explorer HTTPS connection failed. Check the address and its certificate.' } });
    const cert = await testExplorer('https://explorer.example');
    expect(cert.cause).toBe('no-connection');
    expect(cert.message).toMatch(/certificate/i);

    stubNativeHttpGet({ '/ext/getbasicstats': { status: 404, body: 'no' }, '/ext/getsummary': { status: 404, body: 'no' } });
    const wrong = await testExplorer('https://explorer.example');
    expect(wrong.cause).toBe('wrong-address');
    expect(wrong.message).toMatch(/HTTP 404/);
  });

  it('keeps plain http explorers on the browser path in the iPhone app', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ block_count: 7 }));
    vi.stubGlobal('fetch', fetchMock);
    const native = stubNativeHttpGet({}, 'ios');
    const check = await testExplorer('http://172.76.92.138:60001');
    expect(check.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalled();
    expect(native.calls).toEqual([]);
  });
});

describe('in-app explorer page reads', () => {
  const TXID1 = 'a'.repeat(64);
  const TXID2 = 'b'.repeat(64);

  function pageRoutes(): Record<string, string> {
    return {
      '/ext/getsummary': JSON.stringify({
        blockcount: 3694300,
        supply: '16422580992.00000000',
        difficulty: 'POS: 1.5',
        hashrate: '1234567890.5',
        connections: 12,
      }),
      '/api/getblockcount': '3694301\n',
      '/ext/getlasttxs/0/0/8': JSON.stringify([
        { blockindex: 3694300, blockhash: 'h', txid: TXID2, recipients: 2, amount: '12.5', timestamp: 1_765_200_000 },
      ]),
      '/ext/getbasicstats': JSON.stringify({ block_count: 1000, money_supply: '100' }),
      '/api/getdifficulty': '2.5',
      '/api/getnetworkhashps': '999.5',
      '/api/getconnectioncount': '7',
      [`/ext/getaddress/${ADDR_A}`]: JSON.stringify({
        address: ADDR_A,
        sent: '1',
        received: '3',
        balance: '2',
        last_txs: [
          { addresses: TXID2, type: 'vin' },
          { addresses: TXID1, type: 'vout' },
        ],
      }),
      [`/ext/getaddress/${ADDR_UNUSED}`]: JSON.stringify({ error: 'address not found.', hash: ADDR_UNUSED }),
      [`/ext/gettx/${TXID1}`]: JSON.stringify({
        active: 'tx',
        tx: {
          txid: TXID1,
          vin: [{ addresses: 'outside_wallet', amount: '900000000' }],
          vout: [{ addresses: ADDR_A, amount: { $numberDecimal: '200000000' } }],
          total: '200000000',
          timestamp: 1_700_000_000,
          blockindex: 990,
        },
        confirmations: 12,
        blockcount: 3694301,
      }),
      [`/ext/gettx/${TXID2}`]: JSON.stringify({
        active: 'tx',
        tx: {
          txid: TXID2,
          vin: [{ addresses: ADDR_A, amount: '100000000' }],
          vout: [{ addresses: 'outside_wallet', amount: '140000000' }],
          total: '140000000',
          timestamp: 1_700_000_100,
          blockindex: 995,
        },
        confirmations: 7,
        blockcount: 3694301,
      }),
    };
  }

  it('reads summary, node height and latest transactions', async () => {
    stubExplorer(pageRoutes());
    const overview = await fetchExplorerOverview('http://explorer.test:3002');
    expect(overview.explorerHeight).toBe(3694300);
    expect(overview.nodeHeight).toBe(3694301);
    expect(overview.supply).toBe('16422580992.00000000');
    expect(overview.difficulty).toBe('POS: 1.5');
    expect(overview.hashrate).toBe('1234567890.5');
    expect(overview.connections).toBe(12);
    expect(overview.latestTxsError).toBeNull();
    expect(overview.latestTxs).toEqual([
      { txid: TXID2, height: 3694300, time: 1_765_200_000, amountSat: 1_250_000_000n, recipients: 2 },
    ]);
  });

  it('falls back to the basic endpoints when getsummary is off', async () => {
    stubExplorer({
      '/ext/getsummary': 'This method is disabled',
      '/ext/getlasttxs/0/0/8': 'This method is disabled',
      '/ext/getbasicstats': JSON.stringify({ block_count: 1000, money_supply: '100' }),
      '/api/getblockcount': '1001',
      '/api/getdifficulty': '2.5',
      '/api/getnetworkhashps': '999.5',
      '/api/getconnectioncount': '7',
    });
    const overview = await fetchExplorerOverview('http://explorer.test:3002');
    expect(overview.explorerHeight).toBe(1000);
    expect(overview.nodeHeight).toBe(1001);
    expect(overview.supply).toBe('100');
    expect(overview.difficulty).toBe('2.5');
    expect(overview.hashrate).toBe('999.5');
    expect(overview.connections).toBe(7);
    expect(overview.latestTxs).toEqual([]);
    expect(overview.latestTxsError).toMatch(/Latest transactions/);

    stubExplorer({ '/ext/getsummary': 'This method is disabled', '/ext/getbasicstats': 'This method is disabled' });
    await expect(fetchExplorerOverview('http://explorer.test:3002')).rejects.toThrow(/did not return data/);
  });

  it('looks up a transaction ID and an address, and reports misses', async () => {
    stubExplorer(pageRoutes());
    const txResult = await lookupExplorer('http://explorer.test:3002', TXID1);
    expect(txResult.kind).toBe('tx');
    if (txResult.kind === 'tx') {
      expect(txResult.tx.txid).toBe(TXID1);
      expect(txResult.tx.height).toBe(990);
      expect(txResult.tx.confirmations).toBe(12);
      expect(txResult.tx.totalSat).toBe(200_000_000n);
      expect(txResult.tx.vout).toEqual([{ address: ADDR_A, amountSat: 200_000_000n }]);
      expect(txResult.tx.vin).toEqual([{ address: 'outside_wallet', amountSat: 900_000_000n }]);
    }

    const addressResult = await lookupExplorer('http://explorer.test:3002', ADDR_A);
    expect(addressResult.kind).toBe('address');
    if (addressResult.kind === 'address') {
      expect(addressResult.address).toBe(ADDR_A);
      expect(addressResult.balanceSat).toBe(200_000_000n);
      expect(addressResult.receivedSat).toBe(300_000_000n);
      expect(addressResult.sentSat).toBe(100_000_000n);
      expect(addressResult.txs.map((tx) => tx.txid)).toEqual([TXID2, TXID1]);
      expect(addressResult.txs[0].height).toBe(995);
    }

    const missing = await lookupExplorer('http://explorer.test:3002', ADDR_UNUSED);
    expect(missing.kind).toBe('notfound');
    const bad = await lookupExplorer('http://explorer.test:3002', 'not an address!');
    expect(bad.kind).toBe('notfound');
    if (bad.kind === 'notfound') expect(bad.message).toMatch(/64-character transaction ID/);
    const missingTx = await lookupExplorer('http://explorer.test:3002', 'f'.repeat(64));
    expect(missingTx.kind).toBe('notfound');
  });

  it('throws a clear error when the explorer is unreachable during a lookup', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new TypeError('Failed to fetch'))));
    await expect(fetchExplorerOverview('http://explorer.test:3002')).rejects.toThrow(/Cannot reach the explorer/);
    await expect(lookupExplorer('http://explorer.test:3002', ADDR_A)).rejects.toThrow(/Cannot reach the explorer/);
  });

  it('reads the explorer page through the app bridge (no CORS in the app)', async () => {
    const fetchMock = vi.fn(async () => {
      throw new TypeError('CORS blocked');
    });
    vi.stubGlobal('fetch', fetchMock);
    const table: Record<string, NativeRoute> = {};
    for (const [path, body] of Object.entries(pageRoutes())) table[path] = { status: 200, body };
    stubNativeHttpGet(table);
    const overview = await fetchExplorerOverview('http://explorer.test:3002');
    expect(overview.explorerHeight).toBe(3694300);
    expect(overview.nodeHeight).toBe(3694301);
    expect(overview.latestTxs).toHaveLength(1);
    const result = await lookupExplorer('http://explorer.test:3002', TXID1);
    expect(result.kind).toBe('tx');
    expect(fetchMock).not.toHaveBeenCalled();

    // An HTTP error from the bridge still becomes a clear wallet error.
    stubNativeHttpGet({ [`/ext/gettx/${TXID1}`]: { status: 500, body: 'err' } });
    await expect(lookupExplorer('http://explorer.test:3002', TXID1)).rejects.toThrow(/error \(500\)/);
  });
});

describe('explorer peer list', () => {
  it('reads the Network page peer list and keeps IP addresses only', async () => {
    const { calls } = stubExplorer({
      '/ext/getnetworkpeers/internal': JSON.stringify({
        connection_peers: [
          { address: '37.60.226.31', port: '17014', ipv6: false },
          { address: '161.142.143.68', port: '20823', ipv6: false },
          { address: '2001:db8::1', port: '17014', ipv6: true },
          { address: '', port: '17014', ipv6: false },
        ],
        addnode_peers: [
          { address: '161.142.143.68', port: '20823', ipv6: false },
          { address: '45.8.148.63', port: '38980', ipv6: false },
        ],
        onetry_peers: [{ address: '45.8.148.63', port: '38980', ipv6: false }],
      }),
    });
    const peers = await fetchExplorerPeers('https://explorer.example/');
    expect(peers).toEqual(['37.60.226.31', '161.142.143.68', '45.8.148.63']);
    expect(calls).toEqual(['https://explorer.example/ext/getnetworkpeers/internal']);
  });

  it('adds only new peers to a saved list without duplicates', () => {
    expect(
      addNewPeers(
        ['5.6.7.8', 'peer.example:17015'],
        ['5.6.7.8:17014', 'peer.example:17015', '9.9.9.9', '1.1.1.1:17014', '9.9.9.9'],
      ),
    ).toEqual({
      peers: ['5.6.7.8', 'peer.example:17015', '9.9.9.9', '1.1.1.1:17014'],
      added: ['9.9.9.9', '1.1.1.1:17014'],
    });
    expect(addNewPeers(['5.6.7.8'], ['5.6.7.8'])).toEqual({ peers: ['5.6.7.8'], added: [] });
    // A saved host:port entry is the same peer as the explorer's bare IP.
    expect(addNewPeers(['5.6.7.8:17014'], ['5.6.7.8']).added).toEqual([]);
  });

  it('reads the peer list through the native GET bridge and names an empty list', async () => {
    const fetchMock = vi.fn(async () => {
      throw new TypeError('CORS blocked');
    });
    vi.stubGlobal('fetch', fetchMock);
    const native = stubNativeHttpGet({
      '/ext/getnetworkpeers/internal': {
        status: 200,
        body: JSON.stringify({
          connection_peers: [{ address: '37.60.226.31', port: '17014', ipv6: false }],
          addnode_peers: [],
          onetry_peers: [],
        }),
      },
    });
    await expect(fetchExplorerPeers('http://172.76.92.138:60001')).resolves.toEqual(['37.60.226.31']);
    expect(native.calls).toEqual(['http://172.76.92.138:60001/ext/getnetworkpeers/internal']);
    expect(fetchMock).not.toHaveBeenCalled();

    // On the web page path: no usable peers, an HTML answer and an HTTP error give clear errors.
    vi.stubGlobal('window', { location: { protocol: 'https:' } });
    stubExplorer({
      '/ext/getnetworkpeers/internal': JSON.stringify({ connection_peers: [], addnode_peers: [], onetry_peers: [] }),
    });
    await expect(fetchExplorerPeers('https://explorer.example')).rejects.toThrow(/usable peers/i);
    stubExplorer({ '/ext/getnetworkpeers/internal': '<html>off</html>' });
    await expect(fetchExplorerPeers('https://explorer.example')).rejects.toThrow(/peer list/i);
    stubExplorer({ '/ext/getnetworkpeers/internal': JSON.stringify({ peers: [] }) });
    await expect(fetchExplorerPeers('https://explorer.example')).rejects.toThrow(/peer list/i);
    stubExplorer({});
    await expect(fetchExplorerPeers('https://explorer.example')).rejects.toThrow(/error \(404\)/);
  });
});
