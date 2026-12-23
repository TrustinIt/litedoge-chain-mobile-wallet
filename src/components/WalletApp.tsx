import { useCallback, useEffect, useRef, useState } from 'react';
import { Compass, Dog, History, House, Lock, Settings as SettingsIcon } from 'lucide-react';
import { useChain } from '../hooks/useChain';
import { decryptSecret, type AppSettings, type VaultMeta, type WalletKeys } from '../lib/wallet';
import type { ChainHistoryTx } from '../lib/chain';
import {
  LDOGE,
  buildSignedTransaction,
  findMaxSendAmount,
  hash160ToAddress,
  hexToBytes,
  parseTx,
  p2pkhHashFromScript,
  satToInputString,
} from '../lib/litedoge';
import { loadContacts, removeContact, upsertContact, type Contact } from '../lib/addressbook';
import { freezeKey, loadFrozen, toggleFrozen } from '../lib/coincontrol';
import { diagError, diagLog } from '../lib/diagnostics';
import { announceIncoming, detectFreshIncoming } from '../lib/incoming';
import { isAutoLockHeld } from '../lib/lockguard';
import { isNativeAppAvailable, requestNotificationPermission } from '../lib/native';
import { saveWatchAddresses } from '../lib/watchonly';
import { Home } from './Home';
import { Activity } from './Activity';
import { ExplorerPage } from './ExplorerPage';
import { LiteDogePage } from './LiteDogePage';
import { Settings, type CoinMergeResult } from './Settings';
import { ReceiveSheet } from './ReceiveSheet';
import { SendSheet, type SendPrefill } from './SendSheet';
import { BackupSheet } from './BackupSheet';
import { TxDetailSheet } from './TxDetailSheet';
import { Logo, cx, useToast } from './ui';

type Tab = 'home' | 'activity' | 'explorer' | 'about' | 'settings';

/** How long the app may be hidden before the lock-on-background rule fires. Lets system prompts close first. */
const BACKGROUND_LOCK_DELAY_MS = 1200;

export function WalletApp({
  keys,
  meta,
  settings,
  onSaveSettings,
  onMetaChange,
  onLock,
  onDelete,
}: {
  keys: WalletKeys;
  meta: VaultMeta;
  settings: AppSettings;
  onSaveSettings: (next: AppSettings) => void;
  onMetaChange: (next: VaultMeta) => void;
  onLock: () => void;
  onDelete: () => void;
}) {
  const { notify } = useToast();
  const { status, data, error, refreshing, refresh, broadcast, dismissPending } = useChain({
    addresses: keys.allAddresses,
    settings,
    vaultMeta: meta,
  });

  const nativeAvailable = isNativeAppAvailable();
  const [tab, setTab] = useState<Tab>('home');
  const mainRef = useRef<HTMLElement | null>(null);
  const [receiveOpen, setReceiveOpen] = useState(false);
  const [sendOpen, setSendOpen] = useState(false);
  const [backupOpen, setBackupOpen] = useState(false);
  const [selectedTx, setSelectedTx] = useState<ChainHistoryTx | null>(null);
  const [sendPrefill, setSendPrefill] = useState<SendPrefill | null>(null);
  const [contacts, setContacts] = useState<Contact[]>(() => loadContacts());
  const [frozen, setFrozen] = useState<string[]>(() => loadFrozen(meta.addressHint));
  // Bumped when more addresses are derived, so the view reads the new lists.
  const [keyTick, setKeyTick] = useState(0);
  const prefillNonce = useRef(1);
  const [hidden, setHidden] = useState<boolean>(() => {
    try {
      return localStorage.getItem('litedoge.hidden.v1') === '1';
    } catch {
      return false;
    }
  });

  // Each tab starts at the top, so its heading is in view after a switch.
  useEffect(() => {
    if (mainRef.current) mainRef.current.scrollTop = 0;
  }, [tab]);

  const receiveIndex = keyTick >= 0 ? Math.max(0, Math.min(meta.receiveIndex || 0, keys.receiveAddresses.length - 1)) : 0;
  const address = keys.receiveAddressAt(receiveIndex);
  const changeIndex = Math.max(0, Math.floor(meta.changeIndex ?? 0));
  const changeAddress = keys.changeAddressAt(changeIndex);

  const toggleHidden = useCallback(() => {
    setHidden((value) => {
      const next = !value;
      try {
        localStorage.setItem('litedoge.hidden.v1', next ? '1' : '0');
      } catch {
        // The preference is optional.
      }
      return next;
    });
  }, []);

  // Auto-lock after a period without user activity. Locking clears keys from memory.
  const minutes = settings.autoLockMinutes;
  useEffect(() => {
    if (minutes <= 0) return;
    let last = Date.now();
    const bump = () => {
      last = Date.now();
    };
    const events: (keyof WindowEventMap)[] = ['pointerdown', 'keydown', 'wheel', 'touchstart'];
    for (const name of events) window.addEventListener(name, bump, { passive: true });
    const check = () => {
      if (Date.now() - last >= minutes * 60_000) onLock();
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') check();
    };
    document.addEventListener('visibilitychange', onVisibility);
    const timer = window.setInterval(check, 5000);
    return () => {
      for (const name of events) window.removeEventListener(name, bump);
      document.removeEventListener('visibilitychange', onVisibility);
      window.clearInterval(timer);
    };
  }, [minutes, onLock]);

  // Keep the public address list on the device so watch-only background sync can run while locked.
  useEffect(() => {
    saveWatchAddresses(meta.addressHint, keys.allAddresses);
  }, [keys, meta.addressHint, keyTick]);

  // Lock when the app leaves the screen. If background sync is on, watch-only sync continues after the lock.
  useEffect(() => {
    if (!settings.lockOnBackground) return;
    let timer: number | null = null;
    const cancel = () => {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        cancel();
        timer = window.setTimeout(() => {
          timer = null;
          if (document.visibilityState === 'hidden' && !isAutoLockHeld()) {
            diagLog('lock', 'Locked because the app went to the background.');
            onLock();
          }
        }, BACKGROUND_LOCK_DELAY_MS);
      } else {
        cancel();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      cancel();
    };
  }, [settings.lockOnBackground, onLock]);

  // Payment alerts need notification permission on Android 13+. Request it when background sync is on.
  useEffect(() => {
    if (!nativeAvailable || !settings.backgroundSync) return;
    requestNotificationPermission();
  }, [nativeAvailable, settings.backgroundSync]);

  // Tell the user about new incoming payments (Android app with background sync on).
  // The seen-payment list is shared with the watch-only sync that runs while the wallet is locked.
  useEffect(() => {
    if (!data?.synced) return;
    const fresh = detectFreshIncoming(meta.addressHint, data.txs);
    if (!fresh.length) return;
    if (!nativeAvailable || !settings.backgroundSync) return;
    announceIncoming(fresh);
  }, [data, nativeAvailable, settings.backgroundSync, meta.addressHint]);

  const handleReceiveIndex = useCallback(
    (index: number) => {
      const requested = Math.max(0, Math.floor(index));
      if (requested >= keys.receiveAddresses.length) {
        keys.ensureReceiveAddressCount(requested + 20);
        setKeyTick((value) => value + 1);
      }
      onMetaChange({ ...meta, receiveIndex: requested });
    },
    [keys, meta, onMetaChange],
  );

  const handleSent = useCallback(
    (_txid: string) => {
      // Use a fresh change address for the next payment. Extend the list when it reaches the end.
      const next = changeIndex + 1;
      if (next >= keys.changeAddresses.length) {
        keys.ensureChangeAddressCount(keys.changeAddresses.length + 20);
        setKeyTick((value) => value + 1);
      }
      onMetaChange({ ...meta, changeIndex: next });
    },
    [changeIndex, keys, meta, onMetaChange],
  );

  const handleSaveContact = useCallback(
    (name: string, contactAddress: string) => {
      const next = upsertContact(contacts, contactAddress, name);
      setContacts(next);
      diagLog('contacts', `Saved contact for ${contactAddress.slice(0, 10)}…`);
    },
    [contacts],
  );

  const handleRemoveContact = useCallback(
    (contactAddress: string) => {
      setContacts(removeContact(contacts, contactAddress));
      notify('Address removed from your address book. Such clean.', 'success');
    },
    [contacts, notify],
  );

  const handleToggleFreeze = useCallback(
    (key: string) => {
      setFrozen(toggleFrozen(meta.addressHint, key));
    },
    [meta.addressHint],
  );

  const openSend = useCallback(() => {
    if (settings.chainMode === 'explorer') {
      notify('The explorer is read-only. Switch to the built-in light node or a chain service in Settings to send.', 'info');
      return;
    }
    setSendPrefill(null);
    setSendOpen(true);
  }, [notify, settings.chainMode]);

  const handleRetry = useCallback(
    (tx: ChainHistoryTx) => {
      let nextRecipient = '';
      let nextAmount = '';
      if (tx.rawHex) {
        try {
          const parsed = parseTx(hexToBytes(tx.rawHex));
          const own = new Set(keys.allAddresses);
          for (const output of parsed.outputs) {
            const hash = p2pkhHashFromScript(output.scriptPubKey);
            if (!hash) continue;
            const outAddress = hash160ToAddress(hash);
            if (own.has(outAddress)) continue;
            nextRecipient = outAddress;
            nextAmount = satToInputString(output.valueSat);
            break;
          }
        } catch (parseError) {
          diagError('retry', parseError);
        }
      }
      setSelectedTx(null);
      setSendPrefill({
        recipient: nextRecipient,
        amount: nextAmount,
        feeBoostSat: LDOGE.feePerKb,
        nonce: prefillNonce.current++,
      });
      setSendOpen(true);
    },
    [keys],
  );

  const handleDismiss = useCallback(
    async (txid: string) => {
      await dismissPending(txid);
      setSelectedTx(null);
      notify('Payment removed from your list. Such clean.', 'success');
    },
    [dismissPending, notify],
  );

  const handleConsolidate = useCallback(
    async (password: string): Promise<CoinMergeResult> => {
      if (!data?.synced) throw new Error('Wait for the wallet to finish syncing.');
      try {
        await decryptSecret(meta, password);
      } catch {
        throw new Error('That password is not correct.');
      }
      const frozenSet = new Set(frozen);
      const coins = data.utxos.filter((u) => u.spendable && u.valueSat > 0n && !frozenSet.has(freezeKey(u.txid, u.vout)));
      if (coins.length < 2) throw new Error('You need at least two spendable coins that are not frozen.');
      // Send the full amount to one of our own addresses. With the change address set to the same
      // address, the leftover (if any) merges into one output instead of making a new coin.
      const target = keys.receiveAddresses[0];
      const getKey = (keyAddress: string) => keys.getKey(keyAddress);
      const max = findMaxSendAmount({ utxos: coins, changeAddress: target, getKey });
      if (max <= 0n) throw new Error('Not enough spendable LDOGE to cover the network fee.');
      const tx = buildSignedTransaction({ utxos: coins, recipient: target, amountSat: max, changeAddress: target, getKey });
      const result = await broadcast(tx.rawHex);
      diagLog('coins', `Merged ${coins.length} coins into ${target}. txid=${result.txid}`);
      return { txid: result.txid, count: coins.length, amountSat: tx.amountSat };
    },
    [broadcast, data, frozen, keys, meta],
  );

  const handleDeleteWallet = useCallback(
    async (password: string) => {
      // Re-check the password before deleting anything. App clears the vault and light-node data.
      await decryptSecret(meta, password);
      onDelete();
    },
    [meta, onDelete],
  );

  return (
    <div className="wallet-app">
      <header className="topbar">
        <div className="brand">
          <Logo size={36} />
          <div className="brand-text">
            <span className="brand-name">LiteDoge-Chain</span>
            <span className="brand-sub">{status?.demo ? 'Mobile Wallet · demo wow' : 'Mobile Wallet · such wow'}</span>
          </div>
        </div>
        <div className="topbar-right">
          {status?.demo ? (
            <span className="demo-pill">DEMO</span>
          ) : (
            <span className="net-pill">
              <span className="net-dot" aria-hidden="true" /> Mainnet
            </span>
          )}
          <button type="button" className="icon-btn icon-btn-boxed" onClick={onLock} aria-label="Lock wallet" title="Lock wallet">
            <Lock size={18} />
          </button>
        </div>
      </header>

      <main className="main-content" ref={mainRef}>
        {tab === 'home' && (
          <Home
            status={status}
            data={data}
            error={error}
            refreshing={refreshing}
            hidden={hidden}
            showFiatValue={settings.showFiatValue}
            onToggleHidden={toggleHidden}
            address={address}
            onRefresh={() => void refresh()}
            onReceive={() => setReceiveOpen(true)}
            onSend={openSend}
            onSeeAll={() => setTab('activity')}
            onOpenSettings={() => setTab('settings')}
            onOpenTx={setSelectedTx}
          />
        )}
        {tab === 'activity' && (
          <Activity
            data={data}
            status={status}
            hidden={hidden}
            refreshing={refreshing}
            onRefresh={() => void refresh()}
            onReceive={() => setReceiveOpen(true)}
            onOpenTx={setSelectedTx}
          />
        )}
        {tab === 'explorer' && (
          <ExplorerPage
            explorerUrl={settings.explorerUrl}
            onSaveExplorerUrl={(url) => onSaveSettings({ ...settings, explorerUrl: url })}
            onOpenSettings={() => setTab('settings')}
          />
        )}
        {tab === 'about' && <LiteDogePage />}
        {tab === 'settings' && (
          <Settings
            meta={meta}
            settings={settings}
            status={status}
            data={data}
            frozen={frozen}
            contacts={contacts}
            onSaveSettings={onSaveSettings}
            onMetaChange={onMetaChange}
            onLockNow={onLock}
            onShowBackup={() => setBackupOpen(true)}
            onDeleteWallet={handleDeleteWallet}
            onConsolidate={handleConsolidate}
            onRemoveContact={handleRemoveContact}
          />
        )}
      </main>

      <nav className="tabbar" aria-label="Main navigation">
        <button type="button" className={cx('tab-btn', tab === 'home' && 'tab-btn-active')} onClick={() => setTab('home')} aria-current={tab === 'home' ? 'page' : undefined}>
          <House size={21} />
          <span>Home</span>
        </button>
        <button
          type="button"
          className={cx('tab-btn', tab === 'activity' && 'tab-btn-active')}
          onClick={() => setTab('activity')}
          aria-current={tab === 'activity' ? 'page' : undefined}
        >
          <History size={21} />
          <span>Activity</span>
        </button>
        <button
          type="button"
          className={cx('tab-btn', tab === 'explorer' && 'tab-btn-active')}
          onClick={() => setTab('explorer')}
          aria-current={tab === 'explorer' ? 'page' : undefined}
        >
          <Compass size={21} />
          <span>Explorer</span>
        </button>
        <button
          type="button"
          className={cx('tab-btn', tab === 'about' && 'tab-btn-active')}
          onClick={() => setTab('about')}
          aria-current={tab === 'about' ? 'page' : undefined}
        >
          <Dog size={21} />
          <span>LiteDoge</span>
        </button>
        <button
          type="button"
          className={cx('tab-btn', tab === 'settings' && 'tab-btn-active')}
          onClick={() => setTab('settings')}
          aria-current={tab === 'settings' ? 'page' : undefined}
        >
          <SettingsIcon size={21} />
          <span>Settings</span>
        </button>
      </nav>

      <ReceiveSheet
        open={receiveOpen}
        onClose={() => setReceiveOpen(false)}
        keys={keys}
        receiveIndex={receiveIndex}
        onIndexChange={handleReceiveIndex}
        demo={Boolean(status?.demo)}
      />
      <SendSheet
        open={sendOpen}
        onClose={() => setSendOpen(false)}
        keys={keys}
        data={data}
        vaultMeta={meta}
        demo={Boolean(status?.demo)}
        chainMode={settings.chainMode}
        changeAddress={changeAddress}
        initial={sendPrefill}
        contacts={contacts}
        onSaveContact={handleSaveContact}
        frozen={frozen}
        onToggleFreeze={handleToggleFreeze}
        onBroadcast={broadcast}
        onSent={handleSent}
      />
      <BackupSheet open={backupOpen} onClose={() => setBackupOpen(false)} meta={meta} />
      <TxDetailSheet tx={selectedTx} onClose={() => setSelectedTx(null)} hidden={hidden} onDismiss={handleDismiss} onRetry={handleRetry} />
    </div>
  );
}
