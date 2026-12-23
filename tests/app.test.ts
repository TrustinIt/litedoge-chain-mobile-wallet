import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanContactName, contactNameFor, loadContacts, removeContact, upsertContact, type Contact } from '../src/lib/addressbook';
import { BACKUP_FORMAT, backupFilename, exportVaultBackup, parseVaultBackup } from '../src/lib/backup';
import { freezeKey, loadFrozen, toggleFrozen } from '../src/lib/coincontrol';
import { clearDiagnostics, diagLog, formatDiagnostics, getDiagEntries } from '../src/lib/diagnostics';
import { announceIncoming, clearIncomingSeen, detectFreshIncoming } from '../src/lib/incoming';
import type { ChainHistoryTx } from '../src/lib/chain';
import { makePaymentUri, parsePaymentQr } from '../src/lib/qr';
import { COINPAPRIKA_TICKER_URL, fetchLdogePrice, formatUsdPrice, formatUsdValue, ldogeUsdValue } from '../src/lib/price';
import { checkForUpdate, compareVersions } from '../src/lib/update';
import { createMeta, encryptSecret, isValidVaultMeta } from '../src/lib/wallet';
import { clearWatchAddresses, loadWatchAddresses, saveWatchAddresses } from '../src/lib/watchonly';
import { mergeWalletData } from '../src/lib/walletdata';

const ADDRESS = 'dbkL3GxiQU93WfnEwoMkf5LmtzTwxd9YTM';
const ADDRESS_2 = 'dWLEmTQyHgBYV5omvjGPQzE3KMrHzKyjmE';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('address book', () => {
  it('adds, renames and removes contacts and cleans names', () => {
    expect(cleanContactName('  Alice   Smith  ')).toBe('Alice Smith');
    expect(cleanContactName('x'.repeat(60)).length).toBe(40);
    let list: Contact[] = [];
    list = upsertContact(list, ADDRESS, 'Alice');
    expect(list.length).toBe(1);
    expect(contactNameFor(list, ADDRESS)).toBe('Alice');
    // Updating the same address replaces the name instead of adding a second entry.
    list = upsertContact(list, ADDRESS, 'Alice B');
    expect(list.length).toBe(1);
    expect(contactNameFor(list, ADDRESS)).toBe('Alice B');
    list = upsertContact(list, ADDRESS_2, 'Bob');
    expect(list.map((c) => c.name)).toEqual(['Bob', 'Alice B']);
    list = removeContact(list, ADDRESS_2);
    expect(list.map((c) => c.address)).toEqual([ADDRESS]);
    expect(() => upsertContact(list, 'not-an-address', 'Bad')).toThrow();
    expect(() => upsertContact(list, ADDRESS, '   ')).toThrow();
    // Storage is optional in a plain test environment.
    expect(loadContacts()).toEqual([]);
  });
});

describe('payment QR codes', () => {
  it('reads plain addresses and litedoge payment links with an amount', () => {
    expect(parsePaymentQr(ADDRESS)).toEqual({ address: ADDRESS });
    expect(parsePaymentQr(`  ${ADDRESS}  `)).toEqual({ address: ADDRESS });
    expect(parsePaymentQr(`litedoge:${ADDRESS}?amount=12.5`)).toEqual({ address: ADDRESS, amountText: '12.5' });
    expect(parsePaymentQr(`LITEDOGE:${ADDRESS}?label=Shop&amount=1,000.25`)).toEqual({ address: ADDRESS, amountText: '1000.25' });
    // A bad amount does not hide a valid address.
    expect(parsePaymentQr(`litedoge:${ADDRESS}?amount=abc`)).toEqual({ address: ADDRESS, amountText: undefined });
    expect(() => parsePaymentQr('')).toThrow();
    expect(() => parsePaymentQr('https://example.com')).toThrow();
    expect(() => parsePaymentQr(`litedoge:${ADDRESS_2.slice(0, -1)}x?amount=1`)).toThrow();
  });

  it('builds the QR text for a plain address or an amount request', () => {
    expect(makePaymentUri(ADDRESS)).toBe(ADDRESS);
    expect(makePaymentUri(ADDRESS, '  ')).toBe(ADDRESS);
    expect(makePaymentUri(ADDRESS, '12.5')).toBe(`litedoge:${ADDRESS}?amount=12.5`);
    // An invalid amount falls back to a plain address code.
    expect(makePaymentUri(ADDRESS, '1.2.3')).toBe(ADDRESS);
  });
});

describe('encrypted backup files', () => {
  it('round-trips an encrypted vault and rejects other files', async () => {
    const meta = await encryptSecret(
      { mnemonic: 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about' },
      'backup-pass-123',
      createMeta({ source: 'mnemonic', addressHint: ADDRESS }),
    );
    const text = exportVaultBackup(meta);
    expect(text).toContain(BACKUP_FORMAT);
    expect(text).not.toContain('abandon');
    const parsed = parseVaultBackup(text);
    expect(parsed).toEqual(meta);
    expect(isValidVaultMeta(parsed)).toBe(true);
    expect(() => parseVaultBackup('not json')).toThrow();
    expect(() => parseVaultBackup(JSON.stringify({ format: 'other', version: 1, vault: meta }))).toThrow();
    expect(() => parseVaultBackup(JSON.stringify({ format: BACKUP_FORMAT, version: 2, vault: meta }))).toThrow();
    expect(() => parseVaultBackup(JSON.stringify({ format: BACKUP_FORMAT, version: 1, vault: { ...meta, source: 'bad' } }))).toThrow();
    expect(backupFilename(new Date(2026, 11, 19))).toBe('litedoge-pocket-backup-20261219.json');
  });
});

describe('update check', () => {
  it('compares dotted versions as numbers', () => {
    expect(compareVersions('1.1.0', '1.1.0')).toBe(0);
    expect(compareVersions('1.2.0', '1.1.0')).toBe(1);
    expect(compareVersions('1.10.0', '1.9.9')).toBe(1);
    expect(compareVersions('1.1', '1.1.0')).toBe(0);
    expect(compareVersions('1.0.9', '1.0.10')).toBe(-1);
    expect(compareVersions('2.0.0', '10.0.0')).toBe(-1);
  });

  it('reads update.json and reports newer versions only', async () => {
    const payload = { version: '1.2.0', url: 'https://example.com/download', notes: 'New things.' };
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => payload })));
    const newer = await checkForUpdate('1.1.0', 'https://example.com/update.json');
    expect(newer).toEqual({ updateAvailable: true, latest: '1.2.0', url: 'https://example.com/download', notes: 'New things.' });
    const same = await checkForUpdate('1.2.0', 'https://example.com/update.json');
    expect(same.updateAvailable).toBe(false);

    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ version: '9.9', url: 'javascript:alert(1)' }) })));
    const noUrl = await checkForUpdate('1.1.0', 'https://example.com/update.json');
    expect(noUrl.updateAvailable).toBe(true);
    expect(noUrl.url).toBeUndefined();

    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 404, json: async () => ({}) })));
    await expect(checkForUpdate('1.1.0', 'https://example.com/update.json')).rejects.toThrow(/404/);

    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ version: 'bad' }) })));
    await expect(checkForUpdate('1.1.0', 'https://example.com/update.json')).rejects.toThrow(/version/);

    await expect(checkForUpdate('1.1.0', 'ftp://example.com/update.json')).rejects.toThrow();
    await expect(checkForUpdate('1.1.0', 'not a url')).rejects.toThrow();
  });
});

describe('CoinPaprika USD value', () => {
  it('reads the LDOGE price and formats USD values', async () => {
    const payload = { id: 'ldoge-litedoge', quotes: { USD: { price: 0.000002324798921998343 } } };
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => payload }));
    vi.stubGlobal('fetch', fetchMock);
    const price = await fetchLdogePrice();
    expect(fetchMock).toHaveBeenCalledWith(COINPAPRIKA_TICKER_URL, expect.objectContaining({ cache: 'no-store' }));
    expect(price).toBeCloseTo(0.0000023248, 10);
    // 100,000,000,000 satoshis is 1,000 LDOGE.
    expect(ldogeUsdValue(100_000_000_000n, price)).toBeCloseTo(0.0023248, 6);
    expect(formatUsdPrice(price)).toBe('$0.00000232');
    expect(formatUsdPrice(1.5)).toBe('$1.50');
    expect(formatUsdValue(232.479892)).toBe('$232.48');
    expect(formatUsdValue(0.004)).toBe('< $0.01');
    expect(formatUsdValue(0)).toBe('$0.00');

    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ quotes: { USD: {} } }) })));
    await expect(fetchLdogePrice()).rejects.toThrow(/price/i);
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ quotes: { USD: { price: -1 } } }) })));
    await expect(fetchLdogePrice()).rejects.toThrow(/price/i);
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 429, json: async () => ({}) })));
    await expect(fetchLdogePrice()).rejects.toThrow(/429/);
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    }));
    await expect(fetchLdogePrice()).rejects.toThrow(/Cannot reach/);
  });
});

describe('frozen coins, diagnostics and lock guard', () => {
  it('toggles frozen coin keys and keeps them per wallet', () => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => void store.delete(key),
      clear: () => store.clear(),
    });
    const key = freezeKey('ab'.repeat(32), 1);
    expect(key).toBe(`${'ab'.repeat(32)}:1`);
    expect(loadFrozen(ADDRESS)).toEqual([]);
    expect(toggleFrozen(ADDRESS, key)).toEqual([key]);
    expect(loadFrozen(ADDRESS)).toEqual([key]);
    expect(loadFrozen(ADDRESS_2)).toEqual([]);
    expect(toggleFrozen(ADDRESS, key)).toEqual([]);
    expect(loadFrozen(ADDRESS)).toEqual([]);
  });

  it('keeps a short connection log without secrets and formats it', () => {
    clearDiagnostics();
    expect(getDiagEntries()).toEqual([]);
    diagLog('lightnode', 'status: synced=true   height=100');
    diagLog('broadcast', 'Sent transaction abc');
    const entries = getDiagEntries();
    expect(entries.length).toBe(2);
    expect(entries[0].scope).toBe('lightnode');
    expect(entries[0].message).toBe('status: synced=true height=100');
    const text = formatDiagnostics(['LiteDoge-Chain Mobile Wallet 1.2.0', 'Source: lightnode']);
    expect(text).toContain('LiteDoge-Chain Mobile Wallet 1.2.0');
    expect(text).toContain('[lightnode] status: synced=true height=100');
    expect(text).toContain('[broadcast] Sent transaction abc');
    clearDiagnostics();
    expect(formatDiagnostics([])).toContain('(no log lines yet)');
  });
});

describe('locked background sync helpers', () => {
  function stubStorage() {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => void store.delete(key),
      clear: () => store.clear(),
    });
    return store;
  }

  it('saves only valid public addresses for watch-only sync', () => {
    stubStorage();
    clearWatchAddresses(ADDRESS);
    expect(loadWatchAddresses(ADDRESS)).toEqual([]);
    saveWatchAddresses(ADDRESS, [ADDRESS, 'not-an-address', ADDRESS, ADDRESS_2]);
    expect(loadWatchAddresses(ADDRESS)).toEqual([ADDRESS, ADDRESS_2]);
    expect(loadWatchAddresses(ADDRESS_2)).toEqual([]);
    clearWatchAddresses(ADDRESS);
    expect(loadWatchAddresses(ADDRESS)).toEqual([]);
  });

  it('reports fresh incoming payments only after the first complete snapshot', () => {
    stubStorage();
    clearIncomingSeen(ADDRESS);
    clearIncomingSeen(ADDRESS_2);
    const tx = (txid: string, deltaSat: bigint, extra: Partial<ChainHistoryTx> = {}): ChainHistoryTx => ({
      txid,
      height: 100,
      time: 1,
      deltaSat,
      confirmations: 3,
      pending: false,
      ...extra,
    });
    const earlier = [
      tx('old-in', 500n),
      tx('old-out', -200n),
      tx('pending-in', 700n, { pending: true, confirmations: 0 }),
      tx('failed-in', 900n, { failed: true, confirmations: 0 }),
      tx('unconfirmed-in', 100n, { confirmations: 0 }),
    ];
    // The first complete snapshot records what is there. Old history does not alert.
    expect(detectFreshIncoming(ADDRESS, earlier)).toEqual([]);
    expect(detectFreshIncoming(ADDRESS, earlier)).toEqual([]);
    const next = [tx('new-in', 1200n), ...earlier];
    const fresh = detectFreshIncoming(ADDRESS, next);
    expect(fresh.map((item) => item.txid)).toEqual(['new-in']);
    expect(detectFreshIncoming(ADDRESS, next)).toEqual([]);
    // Another wallet has its own alert memory.
    expect(detectFreshIncoming(ADDRESS_2, next)).toEqual([]);
    // A pending payment does not alert. It alerts when it confirms.
    const withConfirmedPending = [tx('pending-in', 700n, { confirmations: 1 }), ...next];
    expect(detectFreshIncoming(ADDRESS, withConfirmedPending).map((item) => item.txid)).toEqual(['pending-in']);
    clearDiagnostics();
    announceIncoming(fresh);
    expect(getDiagEntries().some((entry) => entry.scope === 'notify' && entry.message.includes('new-in'))).toBe(true);
    // Clearing the memory makes the next snapshot a first snapshot again.
    clearIncomingSeen(ADDRESS);
    expect(detectFreshIncoming(ADDRESS, next)).toEqual([]);
  });

  it('merges address-chunk wallet answers and adds shared transaction deltas', () => {
    const base = {
      synced: true,
      balanceSat: 0n,
      spendableSat: 0n,
      immatureSat: 0n,
      utxos: [],
      txs: [],
      chainHeight: 100 as number | null,
      scannedHeight: 100 as number | null,
    };
    const merged = mergeWalletData([
      {
        ...base,
        balanceSat: 500n,
        spendableSat: 500n,
        scannedHeight: 99,
        utxos: [{ txid: 'aa', vout: 0, address: ADDRESS, valueSat: 500n, height: 90, time: 1, confirmations: 11, coinbase: false, spendable: true }],
        txs: [{ txid: 'tx1', height: 90, time: 1, deltaSat: 500n, confirmations: 11, pending: false }],
      },
      {
        ...base,
        balanceSat: 200n,
        spendableSat: 200n,
        chainHeight: 101,
        scannedHeight: 101,
        txs: [{ txid: 'tx1', height: 90, time: 1, deltaSat: 300n, confirmations: 12, pending: false }],
      },
    ]);
    expect(merged.synced).toBe(true);
    expect(merged.balanceSat).toBe(700n);
    expect(merged.utxos.length).toBe(1);
    expect(merged.txs.length).toBe(1);
    expect(merged.txs[0].deltaSat).toBe(800n);
    expect(merged.txs[0].confirmations).toBe(12);
    expect(merged.chainHeight).toBe(101);
    expect(merged.scannedHeight).toBe(99);
    expect(mergeWalletData([{ ...base, synced: false, chainHeight: null, scannedHeight: null }]).synced).toBe(false);
  });
});
