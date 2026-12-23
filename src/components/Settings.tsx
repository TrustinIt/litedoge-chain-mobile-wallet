import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  Bell,
  Blocks,
  BookOpen,
  ChevronRight,
  CircleDollarSign,
  Coins,
  Copy,
  Database,
  Download,
  Fingerprint,
  Globe,
  KeyRound,
  Lock,
  Radio,
  RefreshCw,
  Server,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { LDOGE, formatLdoge, shortAddress } from '../lib/litedoge';
import {
  DEFAULT_EXPLORER_URL,
  DEFAULT_PEERS,
  WrongPasswordError,
  changeVaultPassword,
  decryptSecret,
  parsePeerList,
  type AppSettings,
  type VaultMeta,
} from '../lib/wallet';
import type { ChainStatus, WalletData } from '../lib/chain';
import { addNewPeers, checkExplorerUrl, fetchExplorerPeers, normalizeExplorerUrl, type ExplorerCheckResult } from '../lib/explorer';
import { isNativeTransportAvailable } from '../lib/lightnode/transport';
import { CHECKPOINTS } from '../lib/lightnode/checkpoints';
import { APP_VERSION } from '../lib/version';
import { backupFilename, exportVaultBackup, saveBackupText } from '../lib/backup';
import { freezeKey } from '../lib/coincontrol';
import { clearDiagnostics, diagLog, formatDiagnostics } from '../lib/diagnostics';
import { compactNumber, copyText, percent } from '../lib/format';
import {
  biometricAvailable,
  biometricDisable,
  biometricEnable,
  biometricIsEnabled,
  biometricName,
  biometricTitle,
  getNativeCapabilities,
  isIosApp,
  isNativeAppAvailable,
  openExternalUrl,
} from '../lib/native';
import { checkForUpdate } from '../lib/update';
import type { Contact } from '../lib/addressbook';
import { ConfirmDialog, Notice, Sheet, Spinner, cx, useToast } from './ui';
import { ExplorerCheckButton, ExplorerCheckNotice } from './ExplorerCheck';

export interface CoinMergeResult {
  txid: string;
  count: number;
  amountSat: bigint;
}

interface SettingsProps {
  meta: VaultMeta;
  settings: AppSettings;
  status: ChainStatus | null;
  data: WalletData | null;
  frozen: string[];
  contacts: Contact[];
  onSaveSettings: (next: AppSettings) => void;
  onMetaChange: (next: VaultMeta) => void;
  onLockNow: () => void;
  onShowBackup: () => void;
  onDeleteWallet: (password: string) => Promise<void>;
  onConsolidate: (password: string) => Promise<CoinMergeResult>;
  onRemoveContact: (address: string) => void;
}

interface UpdateView {
  available: boolean;
  latest?: string;
  notes?: string;
  url?: string;
  message?: string;
  error?: boolean;
}

function ToggleRow({
  label,
  hint,
  checked,
  onChange,
  disabled = false,
}: {
  label: string;
  hint: string;
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <div className="setting-toggle">
      <div className="setting-toggle-text">
        <strong>{label}</strong>
        <small>{hint}</small>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        className={cx('switch', checked && 'switch-on')}
        disabled={disabled}
        onClick={() => onChange(!checked)}
      >
        <span className="switch-knob" />
      </button>
    </div>
  );
}

export function Settings({
  meta,
  settings,
  status,
  data,
  frozen,
  contacts,
  onSaveSettings,
  onMetaChange,
  onLockNow,
  onShowBackup,
  onDeleteWallet,
  onConsolidate,
  onRemoveContact,
}: SettingsProps) {
  const { notify } = useToast();
  const nativeAvailable = isNativeTransportAvailable();
  const inApp = isNativeAppAvailable();
  const iosApp = inApp && isIosApp();
  // "fingerprint" on Android, "Face ID" or "Touch ID" on iPhone.
  const bioName = biometricName();
  const bioTitle = biometricTitle();
  const [serviceUrlDraft, setServiceUrlDraft] = useState(settings.customServiceUrl || '');
  const [serviceError, setServiceError] = useState<string | null>(null);
  const [explorerUrlDraft, setExplorerUrlDraft] = useState(settings.explorerUrl || '');
  const [explorerError, setExplorerError] = useState<string | null>(null);
  const [explorerCheck, setExplorerCheck] = useState<ExplorerCheckResult | null>(null);
  const [peersDraft, setPeersDraft] = useState(settings.peers.join('\n'));
  const [peersError, setPeersError] = useState<string | null>(null);
  const [peersInfo, setPeersInfo] = useState<{ tone: 'success' | 'info'; text: string } | null>(null);
  const [peersBusy, setPeersBusy] = useState(false);
  // Latest settings for refreshPeers: other settings can change while the explorer answers.
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deletePassword, setDeletePassword] = useState('');
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);

  // Change wallet password.
  const [pwOpen, setPwOpen] = useState(false);
  const [pwCurrent, setPwCurrent] = useState('');
  const [pwNew, setPwNew] = useState('');
  const [pwConfirm, setPwConfirm] = useState('');
  const [pwError, setPwError] = useState<string | null>(null);
  const [pwBusy, setPwBusy] = useState(false);

  // Fingerprint / Face ID / Touch ID unlock (Android API 29+ or iOS).
  const bioSupported = inApp && biometricAvailable();
  const [bioEnabled, setBioEnabled] = useState<boolean>(() => inApp && biometricIsEnabled());
  const [bioOpen, setBioOpen] = useState(false);
  const [bioPassword, setBioPassword] = useState('');
  const [bioError, setBioError] = useState<string | null>(null);
  const [bioBusy, setBioBusy] = useState(false);

  // Update check.
  const [updateDraft, setUpdateDraft] = useState(settings.updateUrl || '');
  const [updateBusy, setUpdateBusy] = useState(false);
  const [updateView, setUpdateView] = useState<UpdateView | null>(null);

  // Coin merge.
  const [mergeOpen, setMergeOpen] = useState(false);
  const [mergePassword, setMergePassword] = useState('');
  const [mergeError, setMergeError] = useState<string | null>(null);
  const [mergeBusy, setMergeBusy] = useState(false);
  const [mergeResult, setMergeResult] = useState<CoinMergeResult | null>(null);

  // Connection log.
  const [diagOpen, setDiagOpen] = useState(false);
  const [diagTick, setDiagTick] = useState(0);

  useEffect(() => {
    setServiceUrlDraft(settings.customServiceUrl || '');
  }, [settings.customServiceUrl]);

  useEffect(() => {
    setExplorerUrlDraft(settings.explorerUrl || '');
    setExplorerCheck(null);
  }, [settings.explorerUrl]);

  useEffect(() => {
    setPeersDraft(settings.peers.join('\n'));
  }, [settings.peers]);

  useEffect(() => {
    setUpdateDraft(settings.updateUrl || '');
  }, [settings.updateUrl]);

  function chooseMode(mode: AppSettings['chainMode']) {
    if (mode === settings.chainMode) return;
    if (mode === 'lightnode' && !nativeAvailable) return;
    onSaveSettings({ ...settings, chainMode: mode });
    notify(
      mode === 'lightnode'
        ? 'Switched to the built-in light node. Such peer.'
        : mode === 'explorer'
          ? 'Switched to the explorer. Explorer mode is read-only. Very read-only.'
          : 'Switched to chain service mode. Much data.',
      'success',
    );
  }

  function saveExplorerUrl() {
    setExplorerError(null);
    let url: string;
    try {
      url = checkExplorerUrl(explorerUrlDraft);
    } catch (error) {
      setExplorerError(error instanceof Error ? error.message : 'Enter a valid explorer address.');
      return;
    }
    onSaveSettings({ ...settings, explorerUrl: url });
    setExplorerCheck(null);
    notify('Explorer address saved. Such wow.', 'success');
  }

  async function submitPasswordChange(event: FormEvent) {
    event.preventDefault();
    setPwError(null);
    if (!pwCurrent) {
      setPwError('Enter your current wallet password.');
      return;
    }
    if (pwNew !== pwConfirm) {
      setPwError('The two new passwords do not match.');
      return;
    }
    setPwBusy(true);
    try {
      const next = await changeVaultPassword(meta, pwCurrent, pwNew);
      onMetaChange(next);
      const bioWasOn = bioEnabled;
      if (bioWasOn) {
        biometricDisable();
        setBioEnabled(false);
      }
      diagLog('wallet', 'Wallet password changed.');
      notify(bioWasOn ? `Wallet password changed. Turn on ${bioName} unlock again.` : 'Wallet password changed.', 'success');
      setPwOpen(false);
      setPwCurrent('');
      setPwNew('');
      setPwConfirm('');
    } catch (error) {
      setPwError(
        error instanceof WrongPasswordError
          ? 'That password is not correct.'
          : error instanceof Error
            ? error.message
            : 'Could not change the wallet password.',
      );
    } finally {
      setPwBusy(false);
    }
  }

  function saveServiceUrl() {
    setServiceError(null);
    const url = serviceUrlDraft.trim().replace(/\/+$/, '');
    if (url) {
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        setServiceError('Enter a full address that starts with http:// or https://, or leave it empty.');
        return;
      }
      if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
        setServiceError('Enter a full address that starts with http:// or https://, or leave it empty.');
        return;
      }
      if (parsed.username || parsed.password) {
        setServiceError('Do not put a user name or password in the service address.');
        return;
      }
      if (parsed.search || parsed.hash) {
        setServiceError('Remove the ? and # parts from the service address.');
        return;
      }
      if (/\/api$/i.test(parsed.pathname)) {
        setServiceError('Remove /api from the end. The wallet adds the API paths itself.');
        return;
      }
    }
    onSaveSettings({ ...settings, customServiceUrl: url });
    notify(url ? 'Chain service address saved.' : 'Using the same address as this page.', 'success');
  }

  function savePeers() {
    setPeersError(null);
    setPeersInfo(null);
    const lines = peersDraft.split(/[\n,;]+/).map((line) => line.trim()).filter(Boolean);
    const parsed = parsePeerList(peersDraft);
    if (parsed.length === 0) {
      setPeersError('Add at least one valid peer address, for example 45.86.162.135');
      return;
    }
    onSaveSettings({ ...settings, peers: parsed });
    if (parsed.length < lines.length) {
      notify(`Saved ${parsed.length} peers. ${lines.length - parsed.length} invalid entries were removed.`, 'info');
    } else {
      notify(`Saved ${parsed.length} peers.`, 'success');
    }
  }

  function resetPeers() {
    setPeersError(null);
    setPeersInfo(null);
    setPeersDraft(DEFAULT_PEERS.join('\n'));
    onSaveSettings({ ...settings, peers: [...DEFAULT_PEERS] });
    notify('Default peer list restored.', 'success');
  }

  async function refreshPeers() {
    if (peersBusy) return;
    setPeersError(null);
    setPeersInfo(null);
    setPeersBusy(true);
    try {
      const url = settingsRef.current.explorerUrl || DEFAULT_EXPLORER_URL;
      const found = await fetchExplorerPeers(url);
      const current = settingsRef.current;
      const { peers, added } = addNewPeers(current.peers, found);
      if (added.length > 0) {
        onSaveSettings({ ...current, peers });
        setPeersInfo({
          tone: 'success',
          text: `Added ${added.length} new ${added.length === 1 ? 'peer' : 'peers'} from the explorer (${found.length} listed). Saved ${peers.length} peers.`,
        });
        diagLog('peers', `Explorer peer list: ${found.length} listed, ${added.length} added.`);
      } else {
        setPeersInfo({
          tone: 'info',
          text: `No new peers. The explorer lists ${found.length} ${found.length === 1 ? 'peer' : 'peers'}, and all are in your list.`,
        });
      }
    } catch (error) {
      setPeersError(error instanceof Error ? error.message : 'Could not load the peer list from the explorer.');
    } finally {
      setPeersBusy(false);
    }
  }

  async function confirmDelete() {
    if (!deletePassword) {
      setDeleteError('Enter your wallet password.');
      return;
    }
    setDeleting(true);
    setDeleteError(null);
    try {
      await onDeleteWallet(deletePassword);
    } catch (error) {
      setDeleteError(error instanceof WrongPasswordError ? 'That password is not correct.' : error instanceof Error ? error.message : 'Could not delete the wallet.');
      setDeleting(false);
    }
  }

  function handleExportBackup() {
    try {
      const text = exportVaultBackup(meta);
      const result = saveBackupText(backupFilename(), text);
      if (result === 'failed') {
        notify('Could not save the backup file.', 'error');
        return;
      }
      diagLog('backup', `Backup file exported (${result}).`);
      notify(result === 'shared' ? 'Backup file ready to share. Keep it private.' : 'Backup file saved to your downloads.', 'success');
    } catch {
      notify('Could not save the backup file.', 'error');
    }
  }

  async function confirmBiometric() {
    if (!bioPassword) {
      setBioError('Enter your wallet password.');
      return;
    }
    setBioBusy(true);
    setBioError(null);
    try {
      try {
        await decryptSecret(meta, bioPassword);
      } catch {
        setBioError('That password is not correct.');
        setBioBusy(false);
        return;
      }
      const result = await biometricEnable(bioPassword);
      if (result.ok) {
        setBioEnabled(true);
        setBioOpen(false);
        setBioPassword('');
        diagLog('biometric', `${bioTitle} unlock turned on.`);
        notify(`${bioTitle} unlock is on.`, 'success');
      } else {
        setBioError(result.error || `${bioTitle} unlock could not be set up on this device.`);
      }
    } finally {
      setBioBusy(false);
    }
  }

  function disableBiometric() {
    biometricDisable();
    setBioEnabled(false);
    diagLog('biometric', `${bioTitle} unlock turned off.`);
    notify(`${bioTitle} unlock is off.`, 'success');
  }

  async function handleCheckUpdate() {
    if (updateBusy) return;
    setUpdateBusy(true);
    setUpdateView(null);
    const url = updateDraft.trim();
    // Only a valid address (or an empty one) is saved, so a typo stays in the field and is not kept.
    let urlError: string | null = null;
    if (url) {
      try {
        const parsed = new URL(url);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') urlError = 'The update address must start with http:// or https://.';
      } catch {
        urlError = 'Enter a full http:// or https:// address for the update file.';
      }
    }
    if (urlError) {
      setUpdateView({ available: false, message: urlError, error: true });
      setUpdateBusy(false);
      return;
    }
    if (url !== (settings.updateUrl || '')) onSaveSettings({ ...settings, updateUrl: url });
    try {
      const result = await checkForUpdate(APP_VERSION, url);
      setUpdateView({ available: result.updateAvailable, latest: result.latest, notes: result.notes, url: result.url });
      diagLog('update', `Update check: current ${APP_VERSION}, latest ${result.latest ?? '?'}.`);
    } catch (error) {
      setUpdateView({ available: false, message: error instanceof Error ? error.message : 'Could not check for updates.', error: true });
    } finally {
      setUpdateBusy(false);
    }
  }

  async function confirmMerge() {
    if (!mergePassword) {
      setMergeError('Enter your wallet password.');
      return;
    }
    setMergeBusy(true);
    setMergeError(null);
    try {
      const result = await onConsolidate(mergePassword);
      setMergeResult(result);
      setMergeOpen(false);
      setMergePassword('');
      notify(`Merged ${result.count} coins into one.`, 'success');
    } catch (error) {
      setMergeError(error instanceof Error ? error.message : 'Could not merge coins.');
    } finally {
      setMergeBusy(false);
    }
  }

  const statusLine = status
    ? !status.available && (status.kind === 'service' || status.kind === 'explorer')
      ? 'Offline'
      : status.synced
        ? 'Synced'
        : status.kind === 'lightnode' && !status.nodeConnected
          ? status.error
            ? 'Offline'
            : 'Connecting…'
          : status.kind === 'explorer'
            ? `Updating (${percent(status.progress)})`
            : `Syncing (${percent(status.progress)})`
    : 'Checking…';
  const urlUnchanged = (settings.customServiceUrl || '').trim() === serviceUrlDraft.trim().replace(/\/+$/, '');
  const explorerUrlUnchanged = normalizeExplorerUrl(settings.explorerUrl || '') === normalizeExplorerUrl(explorerUrlDraft);
  const nonEmptyPeerLines = peersDraft.split(/[\n,;]+/).map((l) => l.trim()).filter(Boolean).length;
  const peerDraftParsed = parsePeerList(peersDraft);
  const peerDraftDirty = !(peerDraftParsed.length === settings.peers.length && peerDraftParsed.every((p, i) => p === settings.peers[i]) && nonEmptyPeerLines === peerDraftParsed.length);

  const backgroundSyncActive = inApp && settings.backgroundSync;
  const serviceUrlMissing = settings.chainMode === 'service' && !settings.customServiceUrl.trim();
  const explorerUrlMissing = settings.chainMode === 'explorer' && !settings.explorerUrl.trim();
  const backgroundSyncMissingHint =
    settings.chainMode === 'service' && serviceUrlMissing
      ? 'Add a chain service address first. Background sync needs it in chain-service mode.'
      : settings.chainMode === 'explorer' && explorerUrlMissing
        ? 'Add an explorer address first. Background sync needs it in explorer mode.'
        : '';
  const frozenSet = new Set(frozen);
  const spendableCoins = (data?.utxos ?? []).filter((u) => u.spendable && u.valueSat > 0n);
  const frozenCoins = spendableCoins.filter((u) => frozenSet.has(freezeKey(u.txid, u.vout)));
  const mergeableCoins = spendableCoins.filter((u) => !frozenSet.has(freezeKey(u.txid, u.vout)));
  const mergeableSat = mergeableCoins.reduce((sum, u) => sum + u.valueSat, 0n);
  const pendingCount = status?.pendingCount ?? (data?.txs ?? []).filter((tx) => tx.pending && !tx.failed).length;

  function diagInfo(): string[] {
    void diagTick;
    const caps = getNativeCapabilities();
    const sourceText =
      settings.chainMode === 'explorer'
        ? `explorer (${settings.explorerUrl.trim() ? settings.explorerUrl.trim() : 'no explorer address set'}, read-only)`
        : settings.chainMode === 'service'
          ? `service (${settings.customServiceUrl ? settings.customServiceUrl : inApp ? 'no chain service address set' : 'same address as the app'})`
          : `lightnode (${settings.peers.length} peers)`;
    return [
      `LiteDoge-Chain Mobile Wallet ${APP_VERSION}`,
      `Time: ${new Date().toISOString()}`,
      `Source: ${sourceText}`,
      `Status: ${statusLine}${status?.error ? ` — ${status.error}` : ''}`,
      `Chain height: ${compactNumber(status?.chainHeight)} · Scanned: ${compactNumber(status?.scannedHeight)} · Progress: ${percent(status?.progress ?? 0)}`,
      `Node connected: ${status?.nodeConnected ? 'yes' : 'no'} · Peers connected: ${status?.connectedPeers ?? 0}/${status?.totalPeers ?? settings.peers.length}`,
      `Peer checks: agree ${status?.peersAgree ?? 0} · disagree ${status?.peersDisagree ?? 0} · consensus ${status?.consensus ?? 'unknown'}`,
      `Pending payments: ${pendingCount}`,
      `Platform: ${inApp ? (iosApp ? `iPhone app (iOS ${caps.sdk})` : `Android app (API ${caps.sdk})`) : 'web'} · Background sync: ${backgroundSyncActive ? `on (${settings.chainMode === 'service' ? 'chain service' : settings.chainMode === 'explorer' ? 'explorer' : 'light node'})` : 'off'}`,
      `Watch while locked: ${backgroundSyncActive ? 'on (saved public addresses)' : 'off'}`,
      `Lock on background: ${settings.lockOnBackground ? 'on' : 'off'} · Auto-lock: ${settings.autoLockMinutes ? `${settings.autoLockMinutes} min` : 'off'}`,
      `Backend: ${status?.backend ?? '—'}${status?.demo ? ' (demo)' : ''}`,
      `Coins: ${spendableCoins.length} spendable · ${frozenCoins.length} frozen · ${mergeableCoins.length} mergeable`,
    ];
  }

  async function copyDiag() {
    const ok = await copyText(formatDiagnostics(diagInfo()));
    notify(ok ? 'Connection log copied.' : 'Copy failed.', ok ? 'success' : 'error');
  }

  return (
    <div className="tab-page settings-page">
      <div className="page-head">
        <div className="page-head-main">
          <p className="eyebrow">Much settings · very control</p>
          <h1>Settings</h1>
          <p>Chain source, security, tools and wallet backup. Such wow.</p>
        </div>
      </div>

      <section className="settings-card">
        <div className="settings-card-head">
          <span className="settings-icon"><Radio size={18} /></span>
          <div>
            <h2>Chain source</h2>
            <p>Choose how the wallet reads balances. No RPC client is needed. Such simple.</p>
          </div>
        </div>

        <div className="mode-list" role="radiogroup" aria-label="Chain source">
          <button
            type="button"
            role="radio"
            aria-checked={settings.chainMode === 'service'}
            className={cx('mode-card', settings.chainMode === 'service' && 'mode-card-active')}
            onClick={() => chooseMode('service')}
          >
            <span className="mode-radio" aria-hidden="true" />
            <span className="mode-text">
              <strong><Database size={16} /> Chain service</strong>
              <small>Balances come from a chain-data service. Works in this browser and in the app.</small>
            </span>
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={settings.chainMode === 'lightnode'}
            className={cx('mode-card', settings.chainMode === 'lightnode' && 'mode-card-active', !nativeAvailable && 'mode-card-disabled')}
            onClick={() => chooseMode('lightnode')}
            disabled={!nativeAvailable}
          >
            <span className="mode-radio" aria-hidden="true" />
            <span className="mode-text">
              <strong><Blocks size={16} /> Built-in light node <em>{nativeAvailable ? 'On device' : 'Mobile app only'}</em></strong>
              <small>
                {nativeAvailable
                  ? 'Connects directly to LiteDoge peers (port 17014) and scans blocks on your phone.'
                  : 'Needs the mobile app (Android or iPhone). Web browsers cannot open direct peer connections.'}
              </small>
            </span>
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={settings.chainMode === 'explorer'}
            className={cx('mode-card', settings.chainMode === 'explorer' && 'mode-card-active')}
            onClick={() => chooseMode('explorer')}
          >
            <span className="mode-radio" aria-hidden="true" />
            <span className="mode-text">
              <strong><Globe size={16} /> LiteDoge explorer <em>Read-only</em></strong>
              <small>Shows balance and activity from an eIquidus LiteDoge block explorer (default: {DEFAULT_EXPLORER_URL}). Sending is off in this mode.</small>
            </span>
          </button>
        </div>

        {settings.chainMode === 'service' ? (
          <div className="settings-sub">
            <label className="field" htmlFor="service-url">
              <span className="field-label">Chain service address</span>
              <input
                id="service-url"
                className="input"
                value={serviceUrlDraft}
                onChange={(event) => {
                  setServiceUrlDraft(event.target.value);
                  if (serviceError) setServiceError(null);
                }}
                placeholder={typeof window !== 'undefined' && window.location.protocol.startsWith('http') ? "Leave empty to use this site's chain service" : 'https://chain-service.example'}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                inputMode="url"
              />
              <span className="field-hint">
                This is a chain-data service address, not a node RPC address. Leave it empty when this page is served by the wallet service. Use https:// for services on the internet; http:// is not encrypted.
              </span>
            </label>
            {serviceError ? <Notice tone="error">{serviceError}</Notice> : null}
            <button type="button" className="btn btn-secondary btn-sm" onClick={saveServiceUrl} disabled={urlUnchanged}>
              Save service address
            </button>
          </div>
        ) : settings.chainMode === 'explorer' ? (
          <div className="settings-sub">
            <label className="field" htmlFor="explorer-url">
              <span className="field-label">Explorer address</span>
              <input
                id="explorer-url"
                className="input"
                value={explorerUrlDraft}
                onChange={(event) => {
                  setExplorerUrlDraft(event.target.value);
                  setExplorerCheck(null);
                  if (explorerError) setExplorerError(null);
                }}
                placeholder={DEFAULT_EXPLORER_URL}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                inputMode="url"
              />
              <span className="field-hint">
                The web address of the eIquidus LiteDoge explorer. The default is <span className="mono">{DEFAULT_EXPLORER_URL}</span>. The app only reads the explorer's public API. It does not change the node, litedoge.conf or blockchain data. The explorer must allow cross-origin reads (CORS) from the wallet. This mode is read-only: to send coins, use the built-in light node or a chain service.
              </span>
            </label>
            {explorerError ? <Notice tone="error">{explorerError}</Notice> : null}
            <div className="btn-row btn-row-wrap">
              <button type="button" className="btn btn-secondary btn-sm" onClick={saveExplorerUrl} disabled={explorerUrlUnchanged}>
                Save explorer address
              </button>
              <ExplorerCheckButton url={explorerUrlDraft} onResult={setExplorerCheck} />
            </div>
            <ExplorerCheckNotice result={explorerCheck} />
            <Notice tone="info">Read-only. Turn on CORS in the explorer's settings.json (webserver.cors.enabled) so the wallet can read it. No node or blockchain settings change.</Notice>
          </div>
        ) : (
          <div className="settings-sub">
            <label className="field" htmlFor="peer-list">
              <span className="field-label">LiteDoge peers</span>
              <textarea
                id="peer-list"
                className="input textarea mono"
                rows={5}
                value={peersDraft}
                onChange={(event) => {
                  setPeersDraft(event.target.value);
                  if (peersError) setPeersError(null);
                  if (peersInfo) setPeersInfo(null);
                }}
                placeholder="45.86.162.135"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                disabled={!nativeAvailable}
              />
              <span className="field-hint">
                One host or host:port per line. Default port is 17014. Keep at least three peers so the node can compare answers and drop a peer that sends bad data. Load from explorer reads the Network page list from {settings.explorerUrl || DEFAULT_EXPLORER_URL} and adds new peers to the saved list. It is off while the box has unsaved edits.
              </span>
            </label>
            {peersError ? <Notice tone="error">{peersError}</Notice> : null}
            {peersInfo ? <Notice tone={peersInfo.tone}>{peersInfo.text}</Notice> : null}
            <div className="btn-row btn-row-wrap">
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => void refreshPeers()} disabled={!nativeAvailable || peersBusy || peerDraftDirty}>
                {peersBusy ? <Spinner size={15} /> : <RefreshCw size={15} />} {peersBusy ? 'Loading peers…' : 'Load from explorer'}
              </button>
              <button type="button" className="btn btn-secondary btn-sm" onClick={resetPeers} disabled={!nativeAvailable || peersBusy}>
                Reset defaults
              </button>
              <button type="button" className="btn btn-primary btn-sm" onClick={savePeers} disabled={!nativeAvailable || !peerDraftDirty || peersBusy}>
                Save peers
              </button>
            </div>
            <Notice tone="info">The light node needs outbound TCP on port 17014. Some Wi-Fi and mobile networks block it. If no peer answers, use chain service mode.</Notice>
          </div>
        )}

        <div className="status-mini">
          <div>
            <span>Source</span>
            <strong>{settings.chainMode === 'lightnode' ? 'Built-in light node' : settings.chainMode === 'explorer' ? 'LiteDoge explorer (read-only)' : 'Chain service'}</strong>
          </div>
          <div>
            <span>Network</span>
            <strong>{status?.demo ? 'Demo (no value)' : 'LiteDoge mainnet'}</strong>
          </div>
          <div>
            <span>Status</span>
            <strong>{statusLine}</strong>
          </div>
          <div>
            <span>Chain height</span>
            <strong>{compactNumber(status?.chainHeight)}</strong>
          </div>
          <div>
            <span>Scanned</span>
            <strong>{compactNumber(status?.scannedHeight)}</strong>
          </div>
          {settings.chainMode === 'lightnode' ? (
            <>
              <div>
                <span>Peers connected</span>
                <strong>
                  {status?.connectedPeers ?? 0} / {status?.totalPeers ?? settings.peers.length}
                </strong>
              </div>
              <div>
                <span>Peer checks agree</span>
                <strong>{status?.peersAgree ?? 0}</strong>
              </div>
              <div>
                <span>Peer checks disagree</span>
                <strong>{status?.peersDisagree ?? 0}</strong>
              </div>
            </>
          ) : null}
          <div>
            <span>Pending payments</span>
            <strong>{pendingCount}</strong>
          </div>
        </div>
        {settings.chainMode === 'lightnode' && status?.consensus === 'disagree' ? (
          <Notice tone="warn">
            <strong>Peers do not agree.</strong> The main peer sent data that the other peers do not confirm. The node stops using an outvoted peer and tries another one. Check the connection log below.
          </Notice>
        ) : null}
        {settings.chainMode === 'lightnode' ? (
          <Notice tone="warn">
            <strong>Light-node trust limit.</strong> The light node checks block hashes and merkle roots and compares peers, but it cannot fully check proof-of-stake blocks. With one or two peers it cannot outvote a bad peer. For large payments, use your own chain service.
          </Notice>
        ) : null}
      </section>

      <section className="settings-card">
        <div className="settings-card-head">
          <span className="settings-icon"><ShieldCheck size={18} /></span>
          <div>
            <h2>Security</h2>
            <p>Protect the wallet on this device. Very safe.</p>
          </div>
        </div>

        <label className="field" htmlFor="auto-lock">
          <span className="field-label">Auto-lock</span>
          <select
            id="auto-lock"
            className="input select"
            value={settings.autoLockMinutes}
            onChange={(event) => onSaveSettings({ ...settings, autoLockMinutes: Number(event.target.value) })}
          >
            <option value={0}>Off</option>
            <option value={1}>After 1 minute</option>
            <option value={5}>After 5 minutes</option>
            <option value={15}>After 15 minutes</option>
            <option value={30}>After 30 minutes</option>
          </select>
          <span className="field-hint">Locks the wallet after this much time without activity. Keys are then removed from memory.</span>
        </label>

        <ToggleRow
          label="Lock when you leave the app"
          hint={
            backgroundSyncActive
              ? 'Locks the wallet about one second after the app goes to the background. Background sync keeps watching your saved public addresses while the wallet is locked.'
              : 'Locks the wallet about one second after the app goes to the background. The lock button delays for system prompts.'
          }
          checked={settings.lockOnBackground}
          onChange={(next) => onSaveSettings({ ...settings, lockOnBackground: next })}
        />

        <ToggleRow
          label="Background sync and payment alerts"
          hint={
            inApp
              ? backgroundSyncMissingHint ||
                (iosApp
                  ? 'Keeps syncing while the app is in the background or the wallet is locked, and shows a notification for new incoming payments. iPhone pauses apps in the background after a short time, so open the app again to resume.'
                  : 'Keeps syncing while the app is in the background or the wallet is locked. Shows a phone notification for new incoming payments. Works with the light node, chain service and explorer mode.')
              : 'Mobile app only. It keeps the wallet syncing while the app is in the background or locked.'
          }
          checked={settings.backgroundSync}
          onChange={(next) => onSaveSettings({ ...settings, backgroundSync: next })}
          disabled={!inApp}
        />

        {bioSupported ? (
          <div className="settings-sub">
            {bioEnabled ? (
              <button type="button" className="btn btn-secondary btn-sm" onClick={disableBiometric}>
                <Fingerprint size={16} /> Turn off {bioName} unlock
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => {
                  setBioPassword('');
                  setBioError(null);
                  setBioOpen(true);
                }}
              >
                <Fingerprint size={16} /> Turn on {bioName} unlock
              </button>
            )}
            <span className="field-hint">
              {iosApp
                ? `${bioTitle} unlock keeps an encrypted copy of your wallet password behind ${bioName} on this iPhone. Your ${bioName} data never leaves the phone. If you change ${bioName} in iPhone Settings, turn it on again. After several failed attempts you must use the wallet password.`
                : "Fingerprint unlock keeps an encrypted copy of your wallet password behind the phone's fingerprint lock (Android 10 or newer). Your fingerprint never leaves the phone. After several failed attempts you must use the wallet password."}
            </span>
          </div>
        ) : inApp ? (
          <p className="field-hint">
            {iosApp
              ? `${bioTitle} is not set up on this iPhone. Set up Face ID or Touch ID in iPhone Settings, then open the app again.`
              : 'Fingerprint unlock needs Android 10 or newer and a fingerprint sensor set up on this phone.'}
          </p>
        ) : null}

        {inApp ? (
          <p className="field-hint">
            <Bell size={14} />{' '}
            {iosApp
              ? 'In the iPhone app, the wallet screen is hidden in the app switcher when you leave the app.'
              : 'In the Android app, screenshots and screen recording are blocked while the wallet is open.'}
          </p>
        ) : null}

        <div className="settings-rows">
          <button
            type="button"
            className="settings-row"
            onClick={() => {
              setPwCurrent('');
              setPwNew('');
              setPwConfirm('');
              setPwError(null);
              setPwOpen(true);
            }}
          >
            <span className="settings-row-icon"><KeyRound size={18} /></span>
            <span className="settings-row-text">
              <strong>Change wallet password</strong>
              <small>Keeps your keys and addresses. Backup files made before keep the old password.</small>
            </span>
            <ChevronRight size={18} />
          </button>
          <button type="button" className="settings-row" onClick={onShowBackup}>
            <span className="settings-row-icon"><KeyRound size={18} /></span>
            <span className="settings-row-text">
              <strong>{meta.source === 'mnemonic' ? 'Show recovery phrase' : 'Show private key'}</strong>
              <small>Requires your wallet password</small>
            </span>
            <ChevronRight size={18} />
          </button>
          <button type="button" className="settings-row" onClick={handleExportBackup}>
            <span className="settings-row-icon"><Download size={18} /></span>
            <span className="settings-row-text">
              <strong>Save wallet backup file</strong>
              <small>Encrypted .json file. Needs your wallet password to open.</small>
            </span>
            <ChevronRight size={18} />
          </button>
          <button type="button" className="settings-row" onClick={onLockNow}>
            <span className="settings-row-icon"><Lock size={18} /></span>
            <span className="settings-row-text">
              <strong>Lock now</strong>
              <small>Remove keys from memory</small>
            </span>
            <ChevronRight size={18} />
          </button>
          <button
            type="button"
            className="settings-row settings-row-danger"
            onClick={() => {
              setDeletePassword('');
              setDeleteError(null);
              setDeleting(false);
              setDeleteOpen(true);
            }}
          >
            <span className="settings-row-icon"><Trash2 size={18} /></span>
            <span className="settings-row-text">
              <strong>Delete wallet from this device</strong>
              <small>Your recovery phrase is needed to restore it</small>
            </span>
            <ChevronRight size={18} />
          </button>
        </div>
        <p className="field-hint">
          A backup file is protected only by your wallet password. Keep it private. To use it, choose "Restore from backup file" on the unlock screen or on a new wallet.
        </p>
      </section>

      <section className="settings-card">
        <div className="settings-card-head">
          <span className="settings-icon"><CircleDollarSign size={18} /></span>
          <div>
            <h2>Display</h2>
            <p>Optional live market value. Off by default.</p>
          </div>
        </div>
        <ToggleRow
          label="Show balance value in USD"
          hint="Shows your balance in US dollars on Home. When this is on, the app reads the LDOGE price from the public CoinPaprika API; when it is off, the app makes no request to CoinPaprika. Demo coins show no USD value."
          checked={settings.showFiatValue}
          onChange={(next) => onSaveSettings({ ...settings, showFiatValue: next })}
        />
      </section>

      <section className="settings-card">
        <div className="settings-card-head">
          <span className="settings-icon"><Coins size={18} /></span>
          <div>
            <h2>Coins</h2>
            <p>See your coins, freeze them, or merge small coins into one. Much coins.</p>
          </div>
        </div>

        <div className="status-mini">
          <div>
            <span>Spendable coins</span>
            <strong>{spendableCoins.length}</strong>
          </div>
          <div>
            <span>Frozen coins</span>
            <strong>{frozenCoins.length}</strong>
          </div>
          <div>
            <span>Coins for merge</span>
            <strong>{mergeableCoins.length}</strong>
          </div>
          <div>
            <span>Value for merge</span>
            <strong>{formatLdoge(mergeableSat, { minDecimals: 2, maxDecimals: 8 })} LDOGE</strong>
          </div>
        </div>

        <p className="field-hint">
          Each payment you receive can make a new coin. Many small coins make a payment bigger and cost more in fees. Merge sends all coins that are not frozen back to your own first receive address, minus the network fee. Frozen coins stay out of payments and merge.
        </p>
        {settings.chainMode === 'explorer' ? (
          <Notice tone="info">The explorer keeps address totals only, not a list of coins. Coin control and coin merge need the built-in light node or a chain service.</Notice>
        ) : null}

        {mergeResult ? (
          <Notice tone="success">
            <strong>Merged {mergeResult.count} coins into one.</strong> {formatLdoge(mergeResult.amountSat, { minDecimals: 2, maxDecimals: 8 })} LDOGE, minus the network fee. Transaction ID: <span className="mono">{shortAddress(mergeResult.txid, 12, 10)}</span>
          </Notice>
        ) : null}

        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={() => {
            setMergePassword('');
            setMergeError(null);
            setMergeOpen(true);
          }}
          disabled={!data?.synced || mergeableCoins.length < 2}
        >
          <Coins size={16} /> Merge coins into one
        </button>
        {data?.synced && mergeableCoins.length < 2 ? (
          <span className="field-hint">
            {' '}
            {settings.chainMode === 'explorer'
              ? 'Not available in explorer mode. Switch to the built-in light node or a chain service to merge coins.'
              : 'You need at least two spendable coins that are not frozen.'}
          </span>
        ) : null}
        {settings.chainMode !== 'explorer' ? (
          <p className="field-hint">You can freeze or unfreeze single coins in the Send screen under Coin control.</p>
        ) : null}
      </section>

      <section className="settings-card">
        <div className="settings-card-head">
          <span className="settings-icon"><BookOpen size={18} /></span>
          <div>
            <h2>Address book</h2>
            <p>Names for addresses you pay often. Stored on this device only. Very handy.</p>
          </div>
        </div>

        {contacts.length === 0 ? (
          <p className="field-hint">No saved addresses yet. When you send a payment, tap "Save this address to your address book". Saved names show as chips in the Send screen.</p>
        ) : (
          <ul className="contact-list">
            {contacts.map((contact) => (
              <li key={contact.address} className="contact-row">
                <div className="contact-main">
                  <strong>{contact.name}</strong>
                  <span className="mono">{shortAddress(contact.address, 12, 10)}</span>
                </div>
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => onRemoveContact(contact.address)} aria-label={`Remove ${contact.name}`}>
                  <Trash2 size={15} /> Remove
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="settings-card">
        <div className="settings-card-head">
          <span className="settings-icon"><RefreshCw size={18} /></span>
          <div>
            <h2>App updates</h2>
            <p>You have LiteDoge-Chain Mobile Wallet {APP_VERSION}. Much fresh.</p>
          </div>
        </div>

        <label className="field" htmlFor="update-url">
          <span className="field-label">Update file address (optional)</span>
          <input
            id="update-url"
            className="input"
            value={updateDraft}
            onChange={(event) => {
              setUpdateDraft(event.target.value);
              if (updateView) setUpdateView(null);
            }}
            placeholder="https://example.com/update.json"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            inputMode="url"
          />
          <span className="field-hint">
            A JSON file with "version", "url" and "notes". Leave it empty to look for update.json next to the app on a web server. The check only reads the file; it never installs anything by itself.
          </span>
        </label>

        <div className="btn-row btn-row-wrap">
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleCheckUpdate()} disabled={updateBusy}>
            <RefreshCw size={15} /> {updateBusy ? 'Checking…' : 'Check for updates'}
          </button>
        </div>

        {updateView ? (
          updateView.error ? (
            <Notice tone="error">{updateView.message || 'Could not check for updates.'}</Notice>
          ) : updateView.available ? (
            <Notice tone="info">
              <strong>Version {updateView.latest} is available.</strong> {updateView.notes ? `${updateView.notes} ` : ''}
              {updateView.url ? (
                <button type="button" className="inline-link" onClick={() => updateView.url && openExternalUrl(updateView.url)}>
                  Open the download page
                </button>
              ) : (
                'Ask the app provider where to get the new version.'
              )}
            </Notice>
          ) : (
            <Notice tone="success">You have the newest version ({APP_VERSION}).</Notice>
          )
        ) : null}
      </section>

      <section className="settings-card">
        <div className="settings-card-head">
          <span className="settings-icon"><Server size={18} /></span>
          <div>
            <h2>Connection log</h2>
            <p>For tests on a real phone and network. Newest 200 lines, kept on this device.</p>
          </div>
        </div>
        <p className="field-hint">
          The log shows chain source status, peer checks, sync progress, broadcasts and errors. It never contains keys or passwords. It can contain addresses and peer names, so read it before you share it.
        </p>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={() => {
            setDiagTick((value) => value + 1);
            setDiagOpen(true);
          }}
        >
          {diagOpen ? <RefreshCw size={15} /> : <ChevronRight size={15} />} {diagOpen ? 'Refresh log' : 'Show connection log'}
        </button>
        {diagOpen ? (
          <div className="diag-wrap">
            <pre className="diag-log">{formatDiagnostics(diagInfo())}</pre>
            <div className="btn-row btn-row-wrap">
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => void copyDiag()}>
                <Copy size={15} /> Copy log
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => {
                  clearDiagnostics();
                  setDiagTick((value) => value + 1);
                  notify('Connection log cleared.', 'success');
                }}
              >
                <Trash2 size={15} /> Clear log
              </button>
            </div>
          </div>
        ) : null}
      </section>

      <section className="settings-card settings-about">
        <div className="settings-card-head">
          <span className="settings-icon"><Server size={18} /></span>
          <div>
            <h2>About</h2>
            <p>LiteDoge-Chain Mobile Wallet {APP_VERSION} · such shibe</p>
          </div>
        </div>
        <dl className="about-list">
          <div>
            <dt>Network</dt>
            <dd>{LDOGE.name} mainnet · {LDOGE.ticker} · 64-second blocks</dd>
          </div>
          <div>
            <dt>Network fee</dt>
            <dd>0.1 LDOGE per 1,000 bytes or part</dd>
          </div>
          <div>
            <dt>Coin maturity</dt>
            <dd>501 confirmations for coinbase and staking outputs</dd>
          </div>
          <div>
            <dt>Built-in checkpoints</dt>
            <dd>{CHECKPOINTS.length} checkpoints · highest block {LDOGE.checkpoint.height.toLocaleString('en-US')}</dd>
          </div>
          <div>
            <dt>Address discovery</dt>
            <dd>100 receive addresses and 100 change addresses at start. The wallet makes more when you reach the end of the list.</dd>
          </div>
          <div>
            <dt>Keys</dt>
            <dd>Encrypted on this device with AES-256-GCM. They never go to the chain service or to peers.</dd>
          </div>
          <div>
            <dt>No RPC client</dt>
            <dd>You never need node credentials. Chain service operators run their own LiteDoge node.</dd>
          </div>
          <div>
            <dt>Light node trust</dt>
            <dd>
              The light node checks block hashes and merkle roots and compares answers from up to three peers. With only one or two peers it cannot outvote a bad peer. It does not fully validate proof-of-stake. Use a chain service you trust for large balances.
            </dd>
          </div>
        </dl>
        {status?.demo ? (
          <Notice tone="demo">This chain service runs in demo mode. Balances are simulated and coins have no value.</Notice>
        ) : null}
      </section>

      <Sheet
        open={pwOpen}
        title="Change wallet password"
        subtitle="Your keys and addresses stay the same. Much safe."
        onClose={() => {
          if (!pwBusy) setPwOpen(false);
        }}
        closeDisabled={pwBusy}
      >
        <form className="settings-password-form" onSubmit={submitPasswordChange}>
          <label className="field" htmlFor="pw-current">
            <span className="field-label">Current password</span>
            <input
              id="pw-current"
              className="input"
              type="password"
              value={pwCurrent}
              onChange={(event) => {
                setPwCurrent(event.target.value);
                if (pwError) setPwError(null);
              }}
              placeholder="Enter your current wallet password"
              autoComplete="current-password"
              disabled={pwBusy}
            />
          </label>
          <label className="field" htmlFor="pw-new">
            <span className="field-label">New password</span>
            <input
              id="pw-new"
              className="input"
              type="password"
              value={pwNew}
              onChange={(event) => {
                setPwNew(event.target.value);
                if (pwError) setPwError(null);
              }}
              placeholder="At least 8 characters"
              autoComplete="new-password"
              disabled={pwBusy}
            />
          </label>
          <label className="field" htmlFor="pw-confirm">
            <span className="field-label">Confirm new password</span>
            <input
              id="pw-confirm"
              className="input"
              type="password"
              value={pwConfirm}
              onChange={(event) => {
                setPwConfirm(event.target.value);
                if (pwError) setPwError(null);
              }}
              placeholder="Type the new password again"
              autoComplete="new-password"
              disabled={pwBusy}
            />
          </label>
          {pwError ? <Notice tone="error">{pwError}</Notice> : null}
          <Notice tone="info">
            Backup files made before this change still need the old password. Save a new backup file after the change.
            {bioEnabled ? ` ${bioTitle} unlock turns off after the change. Turn it on again with the new password.` : ''}
          </Notice>
          <div className="btn-row">
            <button type="button" className="btn btn-secondary" onClick={() => setPwOpen(false)} disabled={pwBusy}>
              Cancel
            </button>
            <button type="submit" className="btn btn-primary" disabled={pwBusy || !pwCurrent || !pwNew || !pwConfirm}>
              {pwBusy ? 'Changing…' : 'Change password'}
            </button>
          </div>
        </form>
      </Sheet>

      <ConfirmDialog
        open={bioOpen}
        title={`Turn on ${bioName} unlock?`}
        message={
          <>
            <p>Your wallet password is kept encrypted on this phone and unlocked only by your {bioName}. The phone asks for your {bioName} each time you unlock the wallet.</p>
            <label className="field" htmlFor="bio-password">
              <span className="field-label">Wallet password</span>
              <input
                id="bio-password"
                className="input"
                type="password"
                value={bioPassword}
                onChange={(event) => {
                  setBioPassword(event.target.value);
                  if (bioError) setBioError(null);
                }}
                placeholder="Enter your wallet password"
                autoComplete="current-password"
                disabled={bioBusy}
              />
            </label>
            {bioError ? <Notice tone="error">{bioError}</Notice> : null}
          </>
        }
        confirmLabel={bioBusy ? 'Waiting…' : 'Turn on'}
        cancelLabel="Cancel"
        busy={bioBusy}
        onCancel={() => {
          if (!bioBusy) setBioOpen(false);
        }}
        onConfirm={() => void confirmBiometric()}
      />

      <ConfirmDialog
        open={mergeOpen}
        title="Merge coins into one?"
        message={
          <>
            <p>
              {mergeableCoins.length} coins that are not frozen ({formatLdoge(mergeableSat, { minDecimals: 2, maxDecimals: 8 })} LDOGE) go back to your own first receive address, minus the network fee. Frozen coins and coins that are still maturing are not touched. This cannot be undone, but the coins stay yours.
            </p>
            <label className="field" htmlFor="merge-password">
              <span className="field-label">Wallet password</span>
              <input
                id="merge-password"
                className="input"
                type="password"
                value={mergePassword}
                onChange={(event) => {
                  setMergePassword(event.target.value);
                  if (mergeError) setMergeError(null);
                }}
                placeholder="Enter your password to confirm"
                autoComplete="current-password"
                disabled={mergeBusy}
              />
            </label>
            {mergeError ? <Notice tone="error">{mergeError}</Notice> : null}
          </>
        }
        confirmLabel={mergeBusy ? 'Merging…' : 'Merge coins'}
        cancelLabel="Cancel"
        busy={mergeBusy}
        onCancel={() => {
          if (!mergeBusy) setMergeOpen(false);
        }}
        onConfirm={() => void confirmMerge()}
      />

      <ConfirmDialog
        open={deleteOpen}
        title="Delete this wallet?"
        message={
          <>
            <p>
              This removes the encrypted wallet and its light-node data from this device, and turns off fingerprint unlock. You can restore it only with your{' '}
              {meta.source === 'mnemonic' ? 'recovery phrase' : 'private key (WIF)'} or a backup file.
            </p>
            <label className="field" htmlFor="delete-password">
              <span className="field-label">Wallet password</span>
              <input
                id="delete-password"
                className="input"
                type="password"
                value={deletePassword}
                onChange={(event) => {
                  setDeletePassword(event.target.value);
                  if (deleteError) setDeleteError(null);
                }}
                placeholder="Enter your password to confirm"
                autoComplete="current-password"
                disabled={deleting}
              />
            </label>
            {deleteError ? <Notice tone="error">{deleteError}</Notice> : null}
          </>
        }
        confirmLabel={deleting ? 'Deleting…' : 'Delete wallet'}
        cancelLabel="Keep wallet"
        danger
        busy={deleting}
        onCancel={() => {
          if (!deleting) setDeleteOpen(false);
        }}
        onConfirm={() => void confirmDelete()}
      />
      <p className="privacy-line">
        <ShieldCheck size={15} /> Much settings. Very wow. Not financial advice.
      </p>
    </div>
  );
}
