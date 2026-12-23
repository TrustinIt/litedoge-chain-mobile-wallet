import { Inbox, RefreshCw } from 'lucide-react';
import type { ChainHistoryTx, ChainStatus, WalletData } from '../lib/chain';
import { compactNumber } from '../lib/format';
import { Notice, Spinner, cx } from './ui';
import { TxRow } from './TxRow';

export function Activity({
  data,
  status,
  hidden,
  refreshing,
  onRefresh,
  onReceive,
  onOpenTx,
}: {
  data: WalletData | null;
  status: ChainStatus | null;
  hidden: boolean;
  refreshing: boolean;
  onRefresh: () => void;
  onReceive: () => void;
  onOpenTx: (tx: ChainHistoryTx) => void;
}) {
  const synced = Boolean(data?.synced);
  const offline = Boolean(status && (!status.nodeConnected || !status.available));
  const explorerBehind = Boolean(status && status.kind === 'explorer' && status.available && !status.synced);
  const txs = data?.txs ?? [];

  return (
    <div className="tab-page activity-page">
      <div className="page-head">
        <div className="page-head-main">
          <p className="eyebrow">Such history · very activity</p>
          <h1>Activity</h1>
          <p>Every payment and coin for this wallet. Much wow.</p>
        </div>
        <button type="button" className="icon-btn icon-btn-boxed" onClick={onRefresh} disabled={refreshing} aria-label="Refresh activity">
          {refreshing ? <Spinner size={17} /> : <RefreshCw size={18} className={cx(refreshing && 'spin')} />}
        </button>
      </div>

      {synced && offline ? (
        <div className="inline-banner inline-banner-compact">
          <div>
            <strong>Chain source offline</strong>
            <span>Showing your last synced activity.</span>
          </div>
        </div>
      ) : null}
      {synced && explorerBehind ? (
        <div className="inline-banner inline-banner-compact">
          <div>
            <strong>The explorer is behind</strong>
            <span>{status?.message || 'Showing the activity the explorer has so far.'}</span>
          </div>
        </div>
      ) : null}

      {!synced ? (
        <div className="empty-state">
          <span className="empty-icon"><Spinner size={24} /></span>
          <strong>{status?.available === false ? 'Chain source offline' : 'Syncing your activity…'}</strong>
          <p>
            {status?.message ||
              (status && status.chainHeight !== null
                ? `Scanned ${compactNumber(status.scannedHeight)} of ${compactNumber(status.chainHeight)} blocks.`
                : 'Transactions show here after the wallet syncs. Very soon.')}
          </p>
          <button type="button" className="btn btn-secondary btn-sm" onClick={onRefresh} disabled={refreshing}>
            Check again
          </button>
        </div>
      ) : txs.length === 0 ? (
        <div className="empty-state">
          <span className="empty-icon"><Inbox size={24} /></span>
          <strong>No transactions yet</strong>
          <p>Such empty. Very quiet. When you receive or send LDOGE, every payment shows here with its status.</p>
          <button type="button" className="btn btn-secondary btn-sm" onClick={onReceive}>
            Show my receive address
          </button>
        </div>
      ) : (
        <>
          <div className="list-card">
            {txs.map((tx) => (
              <TxRow key={`${tx.pending ? 'p' : 'c'}-${tx.txid}`} tx={tx} hidden={hidden} onClick={() => onOpenTx(tx)} />
            ))}
          </div>
          {txs.length >= 80 ? <Notice tone="info">Showing the newest 80 transactions. Older activity stays in your wallet history on the chain.</Notice> : null}
        </>
      )}
    </div>
  );
}
