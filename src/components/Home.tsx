import { useEffect, useMemo, useState } from 'react';
import {
  ArrowDownLeft,
  ArrowUpRight,
  Copy,
  Eye,
  EyeOff,
  Inbox,
  RefreshCw,
  Settings2,
  ShieldCheck,
  WifiOff,
} from 'lucide-react';
import type { ChainHistoryTx, ChainStatus, WalletData } from '../lib/chain';
import { formatLdoge, shortAddress } from '../lib/litedoge';
import { compactNumber, copyText, formatSignedLdoge, percent } from '../lib/format';
import { fetchLdogePrice, formatUsdPrice, formatUsdValue, ldogeUsdValue } from '../lib/price';
import { Notice, ProgressBar, Spinner, cx, useToast } from './ui';
import { TxRow } from './TxRow';

interface HomeProps {
  status: ChainStatus | null;
  data: WalletData | null;
  error: string | null;
  refreshing: boolean;
  hidden: boolean;
  /** Show the balance value in USD (CoinPaprika). Off unless the user turns it on in Settings. */
  showFiatValue?: boolean;
  onToggleHidden: () => void;
  address: string;
  onRefresh: () => void;
  onReceive: () => void;
  onSend: () => void;
  onSeeAll: () => void;
  onOpenSettings: () => void;
  onOpenTx: (tx: ChainHistoryTx) => void;
}

export function Home(props: HomeProps) {
  const { status, data, error, refreshing, hidden } = props;
  const wantFiat = Boolean(props.showFiatValue && status && !status.demo);
  const [price, setPrice] = useState<number | null>(null);
  const [priceFailed, setPriceFailed] = useState(false);

  // Read the LDOGE price only when the user turned on the USD value option. No request otherwise.
  useEffect(() => {
    if (!wantFiat) {
      setPrice(null);
      setPriceFailed(false);
      return;
    }
    let active = true;
    const load = async () => {
      try {
        const next = await fetchLdogePrice();
        if (!active) return;
        setPrice(next);
        setPriceFailed(false);
      } catch {
        // Keep the last price if there is one; show the error only when there is no price yet.
        if (active) setPriceFailed(true);
      }
    };
    void load();
    const timer = window.setInterval(() => void load(), 180_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [wantFiat]);

  const hasData = Boolean(data?.synced);
  const lightNode = status?.kind === 'lightnode';
  const explorer = status?.kind === 'explorer';
  const readOnly = Boolean(explorer);
  const explorerBehind = Boolean(explorer && status && status.available && !status.synced);
  const retry = (
    <button type="button" className="btn btn-secondary btn-sm" onClick={props.onRefresh} disabled={refreshing}>
      {refreshing ? <Spinner size={15} /> : <RefreshCw size={15} className={refreshing ? 'spin' : undefined} />} Retry
    </button>
  );

  return (
    <div className="tab-page home-page">
      {status?.demo ? (
        <div className="demo-ribbon">
          <span className="demo-pill">DEMO</span>
          <span>Demo network. Coins have no value.</span>
        </div>
      ) : null}

      {hasData && data ? (
        <>
          <div className="doge-banner" aria-hidden="true">
            <span className="doge-chip doge-chip-a">much wow</span>
            <span className="doge-chip doge-chip-b">such wallet</span>
            <span className="doge-chip doge-chip-c">very self-custody</span>
            <span className="doge-chip doge-chip-d">to the moon</span>
          </div>
          <BalanceCard data={data} hidden={hidden} onToggleHidden={props.onToggleHidden} address={props.address} readOnly={readOnly} fiat={wantFiat ? { usd: price, failed: priceFailed } : null} />

          {status && (!status.nodeConnected || !status.available || explorerBehind) ? (
            <div className="inline-banner">
              <span className="inline-banner-icon"><WifiOff size={16} /></span>
              <div>
                <strong>{lightNode ? 'Peer connection lost' : explorer ? (explorerBehind ? 'The explorer is behind' : 'Explorer offline') : 'Chain service offline'}</strong>
                <span>
                  {lightNode
                    ? 'Showing your last synced balance. The node is reconnecting.'
                    : explorer
                      ? status.message || (explorerBehind ? 'Showing the activity the explorer has so far.' : 'Showing your last saved balance. Check the connection.')
                      : status.message || 'Showing your last saved balance. Check your connection.'}
                </span>
              </div>
              {retry}
            </div>
          ) : null}
          {error && status?.available ? <Notice tone="warn">{error}</Notice> : null}

          <div className="action-grid">
            <button type="button" className="action-btn action-receive" onClick={props.onReceive}>
              <span className="action-icon"><ArrowDownLeft size={22} /></span>
              <span>
                <strong>Receive</strong>
                <small>Very address · show & share</small>
              </span>
            </button>
            <button type="button" className="action-btn action-send" onClick={props.onSend} disabled={readOnly || (!status?.synced && status?.kind === 'lightnode')}>
              <span className="action-icon"><ArrowUpRight size={22} /></span>
              <span>
                <strong>Send</strong>
                <small>{readOnly ? 'Read-only explorer' : data.spendableSat > 0n ? `Much send · ${formatLdoge(data.spendableSat)} available` : 'No coins to spend yet'}</small>
              </span>
            </button>
          </div>

          <RecentActivity data={data} hidden={hidden} onSeeAll={props.onSeeAll} onOpenTx={props.onOpenTx} />

          <p className="privacy-line">
            <ShieldCheck size={15} /> Keys stay on this device. No RPC. Much safe.
          </p>
        </>
      ) : (
        <SyncPanel {...props} />
      )}
    </div>
  );
}

function BalanceCard({
  data,
  hidden,
  onToggleHidden,
  address,
  readOnly = false,
  fiat = null,
}: {
  data: WalletData;
  hidden: boolean;
  onToggleHidden: () => void;
  address: string;
  readOnly?: boolean;
  fiat?: { usd: number | null; failed: boolean } | null;
}) {
  const { notify } = useToast();
  const pendingDelta = data.txs.filter((tx) => tx.pending).reduce((sum, tx) => sum + tx.deltaSat, 0n);
  const pendingCount = data.txs.filter((tx) => tx.pending).length;

  async function copyAddress() {
    const ok = await copyText(address);
    notify(ok ? 'Address copied.' : 'Copy failed.', ok ? 'success' : 'error');
  }

  return (
    <section className="balance-card" aria-label="Wallet balance">
      <div className="balance-glow balance-glow-a" aria-hidden="true" />
      <div className="balance-glow balance-glow-b" aria-hidden="true" />
      <img className="balance-mascot" src="./img/litedoge-coin.png" alt="" aria-hidden="true" />
      <div className="balance-head">
        <span className="balance-label">Such balance</span>
        <div className="balance-head-right">
          <button type="button" className="balance-eye" onClick={onToggleHidden} aria-label={hidden ? 'Show balance' : 'Hide balance'}>
            {hidden ? <EyeOff size={18} /> : <Eye size={18} />}
          </button>
        </div>
      </div>
      <div className="balance-amount">
        {hidden ? <span className="balance-dots">••••••</span> : <span>{formatLdoge(data.balanceSat, { minDecimals: 2, maxDecimals: 8 })}</span>}
        <span className="balance-ticker">LDOGE</span>
      </div>
      {fiat && !hidden ? (
        <p className={cx('balance-fiat', fiat.usd === null && 'balance-fiat-muted')}>
          {fiat.usd !== null
            ? `≈ ${formatUsdValue(ldogeUsdValue(data.balanceSat, fiat.usd))} USD · 1 LDOGE = ${formatUsdPrice(fiat.usd)} (CoinPaprika)`
            : fiat.failed
              ? 'USD value is not available now.'
              : 'Loading USD value…'}
        </p>
      ) : null}
      <div className="balance-chips">
        {readOnly ? (
          <span className="balance-chip" title="The explorer shows the address total only. It does not keep a list of spendable coins.">
            Read-only explorer
          </span>
        ) : (
          <>
            <span className="balance-chip">Spendable {hidden ? '••••' : formatLdoge(data.spendableSat, { minDecimals: 2, maxDecimals: 4 })}</span>
            {data.immatureSat > 0n ? (
              <span className="balance-chip balance-chip-muted" title="Coinbase and staking outputs need 501 confirmations.">
                Maturing {hidden ? '••••' : formatLdoge(data.immatureSat, { minDecimals: 2, maxDecimals: 4 })}
              </span>
            ) : null}
            {pendingCount > 0 ? (
              <span className="balance-chip balance-chip-pending">
                Pending {hidden ? '••••' : formatSignedLdoge(pendingDelta)}
              </span>
            ) : null}
          </>
        )}
      </div>
      {readOnly ? (
        <p className="field-hint">Balances and activity come from the LiteDoge explorer. To send coins, switch the chain source in Settings.</p>
      ) : null}
      <div className="balance-foot">
        <span className="balance-net">
          <span className="net-dot" aria-hidden="true" /> LiteDoge mainnet
        </span>
        <button type="button" className="balance-address mono" onClick={copyAddress} title="Copy your receive address">
          {shortAddress(address, 10, 8)} <Copy size={13} />
        </button>
      </div>
    </section>
  );
}

function RecentActivity({
  data,
  hidden,
  onSeeAll,
  onOpenTx,
}: {
  data: WalletData;
  hidden: boolean;
  onSeeAll: () => void;
  onOpenTx: (tx: ChainHistoryTx) => void;
}) {
  const recent = useMemo(() => data.txs.slice(0, 5), [data.txs]);
  return (
    <section className="section">
      <div className="section-head">
        <div className="section-title">
          <h2>Recent activity</h2>
          <span className="wow-mini">such history</span>
        </div>
        {data.txs.length > 0 ? (
          <button type="button" className="text-btn" onClick={onSeeAll}>
            See all
          </button>
        ) : null}
      </div>
      {recent.length ? (
        <div className="list-card">
          {recent.map((tx) => (
            <TxRow key={`${tx.pending ? 'p' : 'c'}-${tx.txid}`} tx={tx} hidden={hidden} onClick={() => onOpenTx(tx)} />
          ))}
        </div>
      ) : (
        <div className="empty-state">
          <span className="empty-icon"><Inbox size={24} /></span>
          <strong>No transactions yet</strong>
          <p>Such empty. Very quiet. Share your address to receive LDOGE, and new activity shows here automatically.</p>
        </div>
      )}
    </section>
  );
}

function SyncPanel({
  status,
  error,
  refreshing,
  onRefresh,
  onOpenSettings,
}: Pick<HomeProps, 'status' | 'error' | 'refreshing' | 'onRefresh' | 'onOpenSettings'>) {
  if (!status) {
    return (
      <section className="sync-card">
        <Spinner size={30} />
        <h2>Waking up your wallet…</h2>
        <p>LiteDoge-Chain Mobile Wallet is preparing your wallet. Much wow, one moment.</p>
      </section>
    );
  }

  const lightNode = status.kind === 'lightnode';
  const explorer = status.kind === 'explorer';
  const serviceOffline = !lightNode && !explorer && !status.available;
  const explorerOffline = explorer && !status.available;
  const nodeDown = lightNode && !status.nodeConnected && Boolean(status.error);
  const nodeConnecting = lightNode && !status.nodeConnected && !status.error;

  if (explorerOffline) {
    return (
      <section className="sync-card sync-offline">
        <span className="sync-icon sync-icon-warn"><WifiOff size={28} /></span>
        <h2>Explorer offline</h2>
        <p>{status.message || error || 'The wallet cannot reach the LiteDoge explorer right now.'}</p>
        <ul className="sync-tips">
          <li>Check your internet connection.</li>
          <li>Check the explorer address in Settings. Open the explorer page in a browser to test it.</li>
          <li>The explorer must allow cross-origin reads (CORS) from the wallet.</li>
          <li>Your keys and coins are safe while the explorer is offline.</li>
        </ul>
        <p className="wow-mini">Such offline. Very explorer.</p>
        <div className="btn-row btn-row-center">
          <button type="button" className="btn btn-primary" onClick={onRefresh} disabled={refreshing}>
            {refreshing ? <Spinner size={17} light /> : <RefreshCw size={17} className={refreshing ? 'spin' : undefined} />} Retry
          </button>
          <button type="button" className="btn btn-secondary" onClick={onOpenSettings}>
            <Settings2 size={17} /> Settings
          </button>
        </div>
        {error && status.message !== error ? <p className="field-hint">{error}</p> : null}
      </section>
    );
  }

  if (serviceOffline) {
    return (
      <section className="sync-card sync-offline">
        <span className="sync-icon sync-icon-warn"><WifiOff size={28} /></span>
        <h2>Chain service offline</h2>
        <p>{status.message || error || 'The wallet cannot reach the chain-data service right now.'}</p>
        <ul className="sync-tips">
          <li>Check your internet connection.</li>
          <li>If you use your own chain service, check its address in Settings.</li>
          <li>In the mobile app (Android or iPhone), choose Built-in light node in Settings if you have no chain service.</li>
          <li>To read a block explorer instead, choose LiteDoge explorer in Settings.</li>
          <li>Your keys and coins are safe while the service is offline.</li>
        </ul>
        <div className="btn-row btn-row-center">
          <button type="button" className="btn btn-primary" onClick={onRefresh} disabled={refreshing}>
            {refreshing ? <Spinner size={17} light /> : <RefreshCw size={17} className={refreshing ? 'spin' : undefined} />} Retry
          </button>
          <button type="button" className="btn btn-secondary" onClick={onOpenSettings}>
            <Settings2 size={17} /> Settings
          </button>
        </div>
        {error && status.message !== error ? <p className="field-hint">{error}</p> : null}
      </section>
    );
  }

  if (nodeDown) {
    return (
      <section className="sync-card sync-offline">
        <span className="sync-icon sync-icon-warn"><WifiOff size={28} /></span>
        <h2>Cannot reach a LiteDoge peer</h2>
        <p>{status.error}</p>
        <ul className="sync-tips">
          <li>Check that your phone has an internet connection.</li>
          <li>LiteDoge peers use TCP port 17014. Some Wi-Fi or mobile networks block this port.</li>
          <li>Try a different peer list in Settings, or use chain service mode.</li>
        </ul>
        <p className="wow-mini">Such offline. Very retry.</p>
        <div className="btn-row btn-row-center">
          <button type="button" className="btn btn-primary" onClick={onRefresh} disabled={refreshing}>
            {refreshing ? <Spinner size={17} light /> : <RefreshCw size={17} className={refreshing ? 'spin' : undefined} />} Retry
          </button>
          <button type="button" className="btn btn-secondary" onClick={onOpenSettings}>
            <Settings2 size={17} /> Peer settings
          </button>
        </div>
      </section>
    );
  }

  if (nodeConnecting) {
    return (
      <section className="sync-card">
        <Spinner size={30} />
        <h2>Connecting to a LiteDoge peer…</h2>
        <p>{status.message || 'Trying the peers from your peer list. Very peer.'}</p>
        <p className="field-hint">
          {status.connectedPeers ?? 0} of {status.totalPeers ?? 0} peers connected
        </p>
      </section>
    );
  }

  const percentage = percent(status.progress);
  const hasHeights = status.chainHeight !== null && status.scannedHeight !== null;
  return (
    <section className="sync-card sync-progress">
      <div className="sync-ring" aria-hidden="true">
        <svg viewBox="0 0 56 56" width="72" height="72">
          <circle cx="28" cy="28" r="24" fill="none" stroke="rgba(255,245,220,0.22)" strokeWidth="6" />
          <circle
            cx="28"
            cy="28"
            r="24"
            fill="none"
            stroke="#f2a900"
            strokeWidth="6"
            strokeLinecap="round"
            strokeDasharray={`${Math.max(0.02, Math.min(1, status.progress)) * 150.8} 150.8`}
            transform="rotate(-90 28 28)"
          />
        </svg>
        <span>{percentage}</span>
      </div>
      <h2>{lightNode ? 'Syncing with LiteDoge peers' : explorer ? 'Waiting for the LiteDoge explorer' : 'The chain service is syncing'}</h2>
      <p>{status.message || (lightNode ? 'Scanning blocks for your addresses. Such sync.' : explorer ? 'The explorer updates its database about once a minute. Much wait.' : 'Indexing blocks for your addresses. Very index.')}</p>
      <ProgressBar value={status.progress} />
      {hasHeights ? (
        <div className="sync-stats">
          <div>
            <span>Chain height</span>
            <strong>{compactNumber(status.chainHeight)}</strong>
          </div>
          <div>
            <span>{lightNode ? 'Scanned' : explorer ? 'Explorer height' : 'Indexed'}</span>
            <strong>{compactNumber(status.scannedHeight)}</strong>
          </div>
          <div>
            <span>Progress</span>
            <strong>{percentage}</strong>
          </div>
        </div>
      ) : null}
      <Notice tone="info">
        <strong>{explorer ? 'No waiting for a full scan.' : 'Keep the app open for the first sync.'}</strong>{' '}
        {lightNode
          ? 'The built-in light node checks headers from the built-in checkpoint, then scans blocks for your addresses. A new wallet only checks the newest blocks at first.'
          : explorer
            ? 'This mode reads balances and activity from the explorer database. It changes no node or blockchain settings. The explorer must allow cross-origin reads (CORS).'
            : 'The service indexes LiteDoge blocks once, then keeps up with new blocks. Your balance shows as soon as indexing finishes.'}
      </Notice>
      <button type="button" className="btn btn-secondary btn-sm" onClick={onRefresh} disabled={refreshing}>
        <RefreshCw size={15} className={cx(refreshing && 'spin')} /> {refreshing ? 'Checking…' : 'Check again'}
      </button>
    </section>
  );
}
