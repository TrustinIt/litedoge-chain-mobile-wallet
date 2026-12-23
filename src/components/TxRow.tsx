import { AlertTriangle, ArrowDownLeft, ArrowUpRight, Clock3 } from 'lucide-react';
import type { ChainHistoryTx } from '../lib/chain';
import { confirmationsText, formatDateTime, formatSignedLdoge } from '../lib/format';
import { cx } from './ui';

export function TxRow({ tx, hidden = false, onClick }: { tx: ChainHistoryTx; hidden?: boolean; onClick?: () => void }) {
  const failed = Boolean(tx.failed);
  const pending = tx.pending && !failed;
  const incoming = tx.deltaSat > 0n;
  const title = failed ? 'Payment failed' : pending ? 'Pending payment' : incoming ? 'Received' : 'Sent';
  const subtitle = failed
    ? tx.rejectReason || 'Not accepted by the network'
    : pending
      ? 'Waiting for a block'
      : `${formatDateTime(tx.time)} · ${confirmationsText(tx)}`;
  const icon = failed ? <AlertTriangle size={19} /> : pending ? <Clock3 size={19} /> : incoming ? <ArrowDownLeft size={20} /> : <ArrowUpRight size={20} />;
  return (
    <button type="button" className="tx-row" onClick={onClick} disabled={!onClick}>
      <span className={cx('tx-icon', failed ? 'tx-icon-failed' : pending ? 'tx-icon-pending' : incoming ? 'tx-icon-in' : 'tx-icon-out')} aria-hidden="true">
        {icon}
      </span>
      <span className="tx-main">
        <span className="tx-title">{title}</span>
        <span className="tx-sub">{subtitle}</span>
      </span>
      <span className={cx('tx-amount', incoming && !hidden && !pending && !failed ? 'tx-amount-in' : failed ? 'tx-amount-failed' : pending ? 'tx-amount-pending' : 'tx-amount-out')}>
        <span className="tx-amount-value">{formatSignedLdoge(tx.deltaSat, hidden)}</span>
        <span className="tx-amount-unit">LDOGE</span>
      </span>
    </button>
  );
}
