import { useEffect } from 'react';
import { HttpChainClient, type ChainBackend, type ChainStatus, type WalletData } from '../lib/chain';
import { ExplorerClient } from '../lib/explorer';
import { diagError, diagLog } from '../lib/diagnostics';
import { announceIncoming, detectFreshIncoming } from '../lib/incoming';
import { LiteDogeLightNode, makeWalletId } from '../lib/lightnode/lightnode';
import { noteLightNodeStop, waitForLightNodeStop } from '../lib/lightnode/session';
import { createDefaultStateStore } from '../lib/lightnode/state';
import { isNativeAppAvailable, startBackgroundSync, stopBackgroundSync } from '../lib/native';
import { loadWatchAddresses } from '../lib/watchonly';
import { mergeWalletData } from '../lib/walletdata';
import type { AppSettings, RestoreStart, VaultMeta } from '../lib/wallet';

const SERVICE_ADDRESS_CHUNK = 80;
const SERVICE_POLL_MS = 3000;
const LIGHT_POLL_MS = 2000;
/** The explorer is polled for all public addresses. Keep the locked poll slower than the service poll. */
const EXPLORER_POLL_MS = 30_000;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function lightStart(restoreStart: RestoreStart | undefined): { startMode: 'new' | 'full' | 'tip'; startHeight: number | null } {
  if (restoreStart === 'new') return { startMode: 'new', startHeight: null };
  if (restoreStart === 'recent') return { startMode: 'tip', startHeight: null };
  if (typeof restoreStart === 'number' && Number.isFinite(restoreStart)) return { startMode: 'full', startHeight: Math.floor(restoreStart) };
  return { startMode: 'full', startHeight: null };
}

async function loadServiceWallet(client: HttpChainClient, addresses: string[]): Promise<WalletData> {
  if (addresses.length <= SERVICE_ADDRESS_CHUNK) return client.getWalletData(addresses, 80);
  const parts: WalletData[] = [];
  for (let i = 0; i < addresses.length; i += SERVICE_ADDRESS_CHUNK) {
    parts.push(await client.getWalletData(addresses.slice(i, i + SERVICE_ADDRESS_CHUNK), 80));
  }
  return mergeWalletData(parts);
}

/**
 * Android app background sync. It runs at the app level, not inside the unlocked wallet screen.
 *
 * 1. A foreground service keeps the app process (and its WebView) alive while background sync is on.
 *    It stays on while the wallet is locked.
 * 2. While the wallet is locked, a watch-only sync runs on the saved public address list. It holds
 *    no keys: chain-service mode polls the service, and light-node mode runs a light node with the
 *    saved addresses. New incoming payments show a phone notification.
 */
export function useBackgroundSync({ meta, settings, unlocked }: { meta: VaultMeta | null; settings: AppSettings; unlocked: boolean }): void {
  const native = isNativeAppAvailable();
  const hint = meta?.addressHint ?? '';
  const restoreStart = meta?.restoreStart;

  // Foreground service: on when a wallet exists and the setting is on, also while the wallet is locked.
  const serviceWanted = native && Boolean(hint) && settings.backgroundSync;
  useEffect(() => {
    if (!serviceWanted) return;
    startBackgroundSync();
    diagLog('native', 'Background sync service started.');
    return () => {
      stopBackgroundSync();
      diagLog('native', 'Background sync service stopped.');
    };
  }, [serviceWanted]);

  // Watch-only sync while locked. No private keys are in memory in this state.
  const peersKey = settings.peers.join('\n');
  const chainMode = settings.chainMode;
  const customServiceUrl = settings.customServiceUrl;
  const explorerUrl = settings.explorerUrl;
  const lockedWatching = native && !unlocked && Boolean(hint) && settings.backgroundSync;
  useEffect(() => {
    if (!lockedWatching) return;
    const addresses = loadWatchAddresses(hint);
    if (!addresses.length) {
      diagLog('background', 'No saved public addresses yet. Unlock the wallet once to prepare background sync.');
      return;
    }

    let cancelled = false;
    let inFlight = false;
    let timer: ReturnType<typeof setInterval> | null = null;
    let lightNode: LiteDogeLightNode | null = null;
    let lastStatusKey = '';
    let lastLoggedError = '';

    const handleWallet = (wallet: WalletData) => {
      if (cancelled || !wallet.synced) return;
      const fresh = detectFreshIncoming(hint, wallet.txs);
      if (fresh.length) announceIncoming(fresh);
    };

    const makeTick = (getStatus: () => Promise<ChainStatus>, loadWallet: () => Promise<WalletData>) => async () => {
      if (cancelled || inFlight) return;
      inFlight = true;
      try {
        const status = await getStatus();
        if (cancelled) return;
        const statusKey = `${status.available}|${status.nodeConnected}|${status.synced}|${status.connectedPeers ?? 0}`;
        if (statusKey !== lastStatusKey) {
          lastStatusKey = statusKey;
          diagLog(
            status.kind === 'lightnode' ? 'lightnode/background' : status.kind === 'explorer' ? 'explorer/background' : 'service/background',
            `status: synced=${status.synced} connected=${status.nodeConnected} height=${status.chainHeight ?? '-'} scanned=${status.scannedHeight ?? '-'}${status.error ? ` error=${status.error}` : ''}`,
          );
        }
        if (!status.available) return;
        const wallet = await loadWallet();
        if (cancelled) return;
        handleWallet(wallet);
        lastLoggedError = '';
      } catch (error) {
        if (cancelled) return;
        const message = errorText(error);
        if (message !== lastLoggedError) {
          lastLoggedError = message;
          diagError('background', error);
        }
      } finally {
        inFlight = false;
      }
    };

    if (chainMode === 'service' || chainMode === 'explorer') {
      let client: ChainBackend;
      try {
        client = chainMode === 'explorer' ? new ExplorerClient(settings) : new HttpChainClient(settings);
      } catch (error) {
        diagError('background', error);
        diagLog('background', chainMode === 'explorer' ? 'Watch-only sync needs an explorer address.' : 'Watch-only sync needs a chain service address.');
        return;
      }
      const explorer = chainMode === 'explorer';
      diagLog('background', `Watch-only sync started while locked (${explorer ? 'explorer, read-only' : 'chain service'}).`);
      const tick = makeTick(
        () => client.getStatus(),
        () => (explorer ? client.getWalletData(addresses, 80) : loadServiceWallet(client as HttpChainClient, addresses)),
      );
      void tick();
      timer = setInterval(() => void tick(), explorer ? EXPLORER_POLL_MS : SERVICE_POLL_MS);
    } else {
      const { startMode, startHeight } = lightStart(restoreStart);
      const node = new LiteDogeLightNode({
        walletId: makeWalletId(addresses),
        addresses,
        peers: settings.peers,
        startMode,
        startHeight,
        store: createDefaultStateStore(),
        onLog: (scope, message) => diagLog(`lightnode/background/${scope}`, message),
      });
      lightNode = node;
      diagLog('background', 'Watch-only sync started while locked (light node).');
      const tick = makeTick(
        async () => node.getStatus(),
        () => node.getWalletData(addresses, 80),
      );
      void (async () => {
        try {
          await waitForLightNodeStop();
          if (cancelled) return;
          await node.init();
          if (cancelled) {
            await node.stop();
            return;
          }
          node.start();
          void tick();
          timer = setInterval(() => void tick(), LIGHT_POLL_MS);
        } catch (error) {
          if (!cancelled) diagError('background', error);
        }
      })();
    }

    return () => {
      cancelled = true;
      if (timer) clearInterval(timer);
      if (lightNode) noteLightNodeStop(lightNode.stop());
      diagLog('background', 'Watch-only sync stopped.');
    };
    // All setting fields used here are listed: chainMode, customServiceUrl, explorerUrl and peers (through peersKey).
  }, [lockedWatching, hint, restoreStart, chainMode, customServiceUrl, explorerUrl, peersKey]);
}
