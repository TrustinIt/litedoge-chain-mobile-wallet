import { useCallback, useEffect, useRef, useState } from 'react';
import { HttpChainClient, type ChainBackend, type ChainMode, type ChainStatus, type WalletData } from '../lib/chain';
import { ExplorerClient } from '../lib/explorer';
import { LiteDogeLightNode, makeWalletId } from '../lib/lightnode/lightnode';
import { noteLightNodeStop, waitForLightNodeStop } from '../lib/lightnode/session';
import { createDefaultStateStore } from '../lib/lightnode/state';
import { mergeWalletData } from '../lib/walletdata';
import type { AppSettings, RestoreStart, VaultMeta } from '../lib/wallet';
import { diagError, diagLog } from '../lib/diagnostics';

export { mergeWalletData } from '../lib/walletdata';

export interface UseChainResult {
  status: ChainStatus | null;
  data: WalletData | null;
  error: string | null;
  refreshing: boolean;
  refresh: () => Promise<void>;
  broadcast: (rawHex: string) => Promise<{ txid: string }>;
  dismissPending: (txid: string) => Promise<void>;
}

const SERVICE_ADDRESS_CHUNK = 80;
/** The explorer reads up to 200 addresses per poll. A slower poll keeps the load on it small. */
const EXPLORER_POLL_MS = 20_000;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function offlineStatus(kind: ChainMode, message: string): ChainStatus {
  return {
    kind,
    demo: false,
    available: false,
    syncing: false,
    synced: false,
    nodeConnected: false,
    chainHeight: null,
    scannedHeight: null,
    progress: 0,
    backend: kind === 'service' ? 'none' : kind,
    message,
    error: message,
    updatedAt: Date.now(),
  };
}

function lightStart(restoreStart: RestoreStart | undefined): { startMode: 'new' | 'full' | 'tip'; startHeight: number | null } {
  if (restoreStart === 'new') return { startMode: 'new', startHeight: null };
  if (restoreStart === 'recent') return { startMode: 'tip', startHeight: null };
  if (typeof restoreStart === 'number' && Number.isFinite(restoreStart)) return { startMode: 'full', startHeight: Math.floor(restoreStart) };
  return { startMode: 'full', startHeight: null };
}

/**
 * Connects the wallet UI to its chain source: either the chain-data service
 * (HTTP, no RPC details shown to the user) or the in-app light node that talks
 * to LiteDoge peers directly.
 */
export function useChain(params: {
  addresses: string[];
  settings: AppSettings;
  vaultMeta: VaultMeta;
}): UseChainResult {
  const { addresses, settings, vaultMeta } = params;
  const [status, setStatus] = useState<ChainStatus | null>(null);
  const [data, setData] = useState<WalletData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const backendRef = useRef<ChainBackend | null>(null);
  const lightNodeRef = useRef<LiteDogeLightNode | null>(null);
  const refreshRef = useRef<(manual?: boolean) => Promise<void>>(async () => {});
  const addressKey = addresses.join(',');
  const peersKey = settings.peers.join('\n');

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setInterval> | null = null;
    let unsubscribe: (() => void) | null = null;
    let lightNode: LiteDogeLightNode | null = null;
    let inFlight = false;

    backendRef.current = null;
    setStatus(null);
    setData(null);
    setError(null);
    setRefreshing(false);

    const list = addressKey ? addressKey.split(',') : [];

    const applyWalletData = (incoming: WalletData) => {
      if (cancelled) return;
      // Keep the last complete snapshot while a short re-sync or reconnect runs.
      setData((previous) => (incoming.synced || !previous ? incoming : previous));
    };

    const makeTick = (backend: ChainBackend, manualFlag: { value: boolean }, chunkForService: boolean) => {
      let lastStatusKey = '';
      let lastLoggedError = '';
      const loadWallet = async (): Promise<WalletData> => {
        if (!chunkForService || list.length <= SERVICE_ADDRESS_CHUNK) return backend.getWalletData(list, 80);
        const parts: WalletData[] = [];
        for (let i = 0; i < list.length; i += SERVICE_ADDRESS_CHUNK) {
          parts.push(await backend.getWalletData(list.slice(i, i + SERVICE_ADDRESS_CHUNK), 80));
        }
        return mergeWalletData(parts);
      };
      return async (manual = false): Promise<void> => {
        if (cancelled) return;
        if (inFlight) return;
        inFlight = true;
        if (manual) {
          manualFlag.value = true;
          setRefreshing(true);
        }
        try {
          const nextStatus = await backend.getStatus();
          if (cancelled) return;
          setStatus(nextStatus);
          const statusKey = `${nextStatus.available}|${nextStatus.nodeConnected}|${nextStatus.synced}|${nextStatus.connectedPeers ?? 0}`;
          if (statusKey !== lastStatusKey) {
            lastStatusKey = statusKey;
            diagLog(
              nextStatus.kind === 'lightnode' ? 'lightnode' : nextStatus.kind === 'explorer' ? 'explorer' : 'service',
              `status: synced=${nextStatus.synced} connected=${nextStatus.nodeConnected} height=${nextStatus.chainHeight ?? '-'} scanned=${nextStatus.scannedHeight ?? '-'}${nextStatus.kind === 'lightnode' ? ` peers=${nextStatus.connectedPeers ?? 0}/${nextStatus.totalPeers ?? 0} agree=${nextStatus.peersAgree ?? 0} disagree=${nextStatus.peersDisagree ?? 0}` : ''}${nextStatus.error ? ` error=${nextStatus.error}` : ''}`,
            );
          }
          if (nextStatus.available) {
            try {
              const wallet = await loadWallet();
              if (cancelled) return;
              applyWalletData(wallet);
              setError(null);
              lastLoggedError = '';
            } catch (walletError) {
              if (!cancelled) {
                const message = errorText(walletError);
                setError(message);
                if (message !== lastLoggedError) {
                  lastLoggedError = message;
                  diagError('chain', walletError);
                }
              }
            }
          }
        } catch (tickError) {
          if (!cancelled) {
            const message = errorText(tickError);
            setError(message);
            if (message !== lastLoggedError) {
              lastLoggedError = message;
              diagError('chain', tickError);
            }
          }
        } finally {
          inFlight = false;
          if (manual && manualFlag.value) {
            manualFlag.value = false;
            if (!cancelled) setRefreshing(false);
          }
        }
      };
    };

    if (settings.chainMode === 'service') {
      let client: HttpChainClient;
      try {
        client = new HttpChainClient(settings);
      } catch (clientError) {
        const message = errorText(clientError);
        setStatus(offlineStatus('service', message));
        setError(message);
        diagError('service', clientError);
        return () => {
          cancelled = true;
        };
      }
      diagLog('service', `Using chain service${settings.customServiceUrl ? ` at ${settings.customServiceUrl}` : ' at this address'}.`);
      backendRef.current = client;
      const manualFlag = { value: false };
      const tick = makeTick(client, manualFlag, true);
      refreshRef.current = (manual = false) => tick(manual);
      void tick();
      timer = setInterval(() => void tick(), 3500);
    } else if (settings.chainMode === 'explorer') {
      let client: ExplorerClient;
      try {
        client = new ExplorerClient(settings);
      } catch (clientError) {
        const message = errorText(clientError);
        setStatus(offlineStatus('explorer', message));
        setError(message);
        diagError('explorer', clientError);
        return () => {
          cancelled = true;
        };
      }
      diagLog('explorer', `Using explorer ${settings.explorerUrl.trim().replace(/\/+$/, '')} (read-only).`);
      backendRef.current = client;
      const manualFlag = { value: false };
      const tick = makeTick(client, manualFlag, false);
      refreshRef.current = (manual = false) => tick(manual);
      void tick();
      timer = setInterval(() => void tick(), EXPLORER_POLL_MS);
    } else {
      const { startMode, startHeight } = lightStart(vaultMeta.restoreStart);
      const node = new LiteDogeLightNode({
        walletId: makeWalletId(list),
        addresses: list,
        peers: settings.peers,
        startMode,
        startHeight,
        store: createDefaultStateStore(),
        onLog: (scope, message) => diagLog(`lightnode/${scope}`, message),
      });
      lightNode = node;
      lightNodeRef.current = node;
      const backend: ChainBackend = {
        getStatus: async () => node.getStatus(),
        getWalletData: async (addrs, limit) => node.getWalletData(addrs, limit),
        broadcast: async (rawHex) => node.broadcast(rawHex),
        dismissPending: async (txid) => node.dismissPending(txid),
      };
      backendRef.current = backend;
      const manualFlag = { value: false };
      const tick = makeTick(backend, manualFlag, false);
      refreshRef.current = (manual = false) => tick(manual);

      setStatus({
        kind: 'lightnode',
        demo: false,
        available: true,
        syncing: true,
        synced: false,
        nodeConnected: false,
        chainHeight: null,
        scannedHeight: null,
        progress: 0,
        connectedPeers: 0,
        totalPeers: settings.peers.length,
        backend: 'lightnode',
        message: 'Starting the built-in light node…',
        error: null,
        updatedAt: Date.now(),
      });

      void (async () => {
        try {
          await waitForLightNodeStop();
          if (cancelled) return;
          await node.init();
          if (cancelled) {
            await node.stop();
            return;
          }
          unsubscribe = node.subscribe((nextStatus) => {
            if (!cancelled) setStatus(nextStatus);
          });
          node.start();
          void tick();
          timer = setInterval(() => void tick(), 2000);
        } catch (initError) {
          if (cancelled) return;
          const message = errorText(initError);
          setStatus(offlineStatus('lightnode', message));
          setError(message);
          diagError('lightnode', initError);
        }
      })();
    }

    return () => {
      cancelled = true;
      if (timer) clearInterval(timer);
      unsubscribe?.();
      if (lightNode) {
        if (lightNodeRef.current === lightNode) lightNodeRef.current = null;
        noteLightNodeStop(lightNode.stop());
      }
      if (backendRef.current) backendRef.current = null;
    };
    // The peer list is applied to the running light node by the effect below, so a saved peer list does not restart it.
  }, [settings.chainMode, settings.customServiceUrl, settings.explorerUrl, addressKey, vaultMeta.restoreStart]);

  // A saved peer list (Load from explorer, Save peers, Reset defaults) reaches the running node in place:
  // it keeps its connection and synced data, and starts using added peers at once.
  useEffect(() => {
    lightNodeRef.current?.setPeers(settings.peers);
    // Only the peer list matters here; the effect reads the list of the same render.
  }, [peersKey]);

  const refresh = useCallback(async () => {
    await refreshRef.current(true);
  }, []);

  const broadcast = useCallback(async (rawHex: string): Promise<{ txid: string }> => {
    const backend = backendRef.current;
    if (!backend) throw new Error('The chain source is not ready yet. Wait a moment and try again.');
    try {
      const result = await backend.broadcast(rawHex);
      diagLog('broadcast', `Sent transaction ${result.txid}.`);
      void refreshRef.current(false);
      // Light-node mode updates its local state at once, so read it again promptly.
      setTimeout(() => void refreshRef.current(false), 250);
      return result;
    } catch (error) {
      diagError('broadcast', error);
      throw error;
    }
  }, []);

  const dismissPending = useCallback(async (txid: string): Promise<void> => {
    const backend = backendRef.current;
    if (!backend?.dismissPending) throw new Error('This chain source cannot remove payments from the list.');
    await backend.dismissPending(txid);
    diagLog('pending', `Removed payment ${txid} from the list.`);
    void refreshRef.current(false);
  }, []);

  return { status, data, error, refreshing, refresh, broadcast, dismissPending };
}
