import { useCallback, useRef, useState } from 'react';
import { Onboarding } from './components/Onboarding';
import { Unlock } from './components/Unlock';
import { WalletApp } from './components/WalletApp';
import { ToastProvider } from './components/ui';
import { useBackgroundSync } from './hooks/useBackgroundSync';
import { clearAllLightState } from './lib/lightnode/state';
import { diagLog } from './lib/diagnostics';
import { clearIncomingSeen } from './lib/incoming';
import { biometricDisable } from './lib/native';
import { clearWatchAddresses, saveWatchAddresses } from './lib/watchonly';
import {
  WalletKeys,
  clearVault,
  decryptSecret,
  loadSettings,
  loadVault,
  saveSettings,
  saveVault,
  type AppSettings,
  type VaultMeta,
  type VaultSecret,
} from './lib/wallet';

export default function App() {
  const [meta, setMeta] = useState<VaultMeta | null>(() => loadVault());
  const [settings, setSettings] = useState<AppSettings>(() => loadSettings());
  const [keys, setKeys] = useState<WalletKeys | null>(null);
  const keysRef = useRef<WalletKeys | null>(null);

  // Background sync lives here (not in the unlocked wallet screen), so it keeps running after a lock.
  useBackgroundSync({ meta, settings, unlocked: Boolean(keys) });

  // Wipe the old in-memory keys at once when they are replaced or removed.
  const replaceKeys = useCallback((next: WalletKeys | null) => {
    const previous = keysRef.current;
    keysRef.current = next;
    setKeys(next);
    if (previous && previous !== next) previous.destroy();
  }, []);

  const handleReady = useCallback(
    (nextMeta: VaultMeta, secret: VaultSecret) => {
      const wallet = new WalletKeys(secret);
      saveWatchAddresses(nextMeta.addressHint, wallet.allAddresses);
      saveVault(nextMeta);
      setMeta(nextMeta);
      replaceKeys(wallet);
      diagLog('wallet', `Wallet ready (${nextMeta.source}).`);
    },
    [replaceKeys],
  );

  const handleUnlock = useCallback(
    async (password: string) => {
      if (!meta) throw new Error('There is no wallet on this device.');
      const secret = await decryptSecret(meta, password);
      const wallet = new WalletKeys(secret);
      saveWatchAddresses(meta.addressHint, wallet.allAddresses);
      replaceKeys(wallet);
      diagLog('wallet', 'Wallet unlocked.');
    },
    [meta, replaceKeys],
  );

  const handleRestore = useCallback(
    (nextMeta: VaultMeta, secret: VaultSecret) => {
      // A restored wallet can have a different password, so the old fingerprint data must go.
      biometricDisable();
      const wallet = new WalletKeys(secret);
      saveWatchAddresses(nextMeta.addressHint, wallet.allAddresses);
      if (meta && meta.addressHint !== nextMeta.addressHint) {
        // Do not keep saved watch data for a wallet that was replaced.
        clearWatchAddresses(meta.addressHint);
        clearIncomingSeen(meta.addressHint);
      }
      saveVault(nextMeta);
      setMeta(nextMeta);
      replaceKeys(wallet);
      diagLog('wallet', `Wallet restored from a backup file (${nextMeta.source}).`);
    },
    [meta, replaceKeys],
  );

  const handleSaveSettings = useCallback((next: AppSettings) => {
    saveSettings(next);
    setSettings(next);
  }, []);

  const handleMetaChange = useCallback((next: VaultMeta) => {
    saveVault(next);
    setMeta(next);
  }, []);

  const handleLock = useCallback(() => {
    replaceKeys(null);
  }, [replaceKeys]);

  const removeWallet = useCallback(() => {
    const hint = meta?.addressHint;
    clearVault();
    if (hint) {
      clearWatchAddresses(hint);
      clearIncomingSeen(hint);
    }
    replaceKeys(null);
    setMeta(null);
    biometricDisable();
    diagLog('wallet', 'Wallet removed from this device.');
    // The wallet UI unmounts now and stops the light node. Wipe its saved chain data shortly after.
    window.setTimeout(() => {
      void clearAllLightState();
    }, 500);
  }, [meta, replaceKeys]);

  return (
    <ToastProvider>
      <div className="app-viewport">
        <div className="app-shell">
          {keys && meta ? (
            <WalletApp
              keys={keys}
              meta={meta}
              settings={settings}
              onSaveSettings={handleSaveSettings}
              onMetaChange={handleMetaChange}
              onLock={handleLock}
              onDelete={removeWallet}
            />
          ) : meta ? (
            <Unlock meta={meta} onUnlock={handleUnlock} onForget={removeWallet} onRestore={handleRestore} />
          ) : (
            <Onboarding onReady={handleReady} onRestore={handleRestore} />
          )}
        </div>
      </div>
    </ToastProvider>
  );
}
