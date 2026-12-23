import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowDownLeft, ArrowUpRight, Compass, ExternalLink, RefreshCw, Search, WifiOff } from 'lucide-react';
import {
  checkExplorerUrl,
  fetchExplorerOverview,
  lookupExplorer,
  testExplorer,
  type ExplorerCheckResult,
  type ExplorerLookupResult,
  type ExplorerOverview,
  type ExplorerTxDetail,
} from '../lib/explorer';
import { DEFAULT_EXPLORER_URL } from '../lib/wallet';
import { compactDecimal, compactNumber, formatDateTime } from '../lib/format';
import { formatLdoge, shortAddress } from '../lib/litedoge';
import { openExternalUrl } from '../lib/native';
import { Notice, Spinner, cx } from './ui';
import { ExplorerCheckButton, ExplorerCheckNotice } from './ExplorerCheck';

const AUTO_REFRESH_MS = 30_000;

function fmtAmount(sat: bigint | null): string {
  if (sat === null) return '—';
  return formatLdoge(sat, { minDecimals: 2, maxDecimals: 8 });
}

function formatClock(ms: number | null): string {
  if (!ms) return '—';
  return new Date(ms).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit', second: '2-digit' });
}

function txRowSub(tx: ExplorerTxDetail): string {
  const parts: string[] = [];
  if (tx.height !== null) parts.push(`Block ${compactNumber(tx.height)}`);
  if (tx.time) parts.push(formatDateTime(tx.time));
  return parts.join(' · ') || 'Transaction';
}

function TxDetailCard({ tx }: { tx: ExplorerTxDetail }) {
  const more = (total: number, shown: number) => (total > shown ? <p className="field-hint">+ {total - shown} more</p> : null);
  return (
    <div className="lookup-card">
      <div className="lookup-head">
        <span className="tag">Transaction</span>
        <span className="tag tag-gold">
          {tx.confirmations !== null ? `${compactNumber(tx.confirmations)} confirmation${tx.confirmations === 1 ? '' : 's'}` : 'Confirmations unknown'}
        </span>
      </div>
      <p className="lookup-address mono wrap">{tx.txid}</p>
      <dl className="about-list lookup-kv">
        <div>
          <dt>Block height</dt>
          <dd>{compactNumber(tx.height)}</dd>
        </div>
        <div>
          <dt>Time</dt>
          <dd>{tx.time ? formatDateTime(tx.time) : '—'}</dd>
        </div>
        <div>
          <dt>Total moved</dt>
          <dd>{fmtAmount(tx.totalSat)} LDOGE</dd>
        </div>
      </dl>
      <div className="io-block">
        <h4><ArrowUpRight size={15} /> Outputs ({tx.vout.length})</h4>
        {tx.vout.length ? (
          <ul className="io-list">
            {tx.vout.slice(0, 6).map((out, index) => (
              <li key={`out-${index}`}>
                <span className="mono">{out.address === 'coinbase' ? 'coinbase (new coins)' : shortAddress(out.address, 14, 8)}</span>
                <strong>{fmtAmount(out.amountSat)} LDOGE</strong>
              </li>
            ))}
          </ul>
        ) : (
          <p className="field-hint">No outputs listed for this transaction.</p>
        )}
        {more(tx.vout.length, 6)}
      </div>
      <div className="io-block">
        <h4><ArrowDownLeft size={15} /> Inputs ({tx.vin.length})</h4>
        {tx.vin.length ? (
          <ul className="io-list">
            {tx.vin.slice(0, 6).map((input, index) => (
              <li key={`in-${index}`}>
                <span className="mono">{input.address === 'coinbase' ? 'coinbase (new coins)' : shortAddress(input.address, 14, 8)}</span>
                <strong>{fmtAmount(input.amountSat)} LDOGE</strong>
              </li>
            ))}
          </ul>
        ) : (
          <p className="field-hint">No inputs listed for this transaction.</p>
        )}
        {more(tx.vin.length, 6)}
      </div>
    </div>
  );
}

function AddressResultCard({ result, onPickTx }: { result: Extract<ExplorerLookupResult, { kind: 'address' }>; onPickTx: (txid: string) => void }) {
  return (
    <div className="lookup-card">
      <div className="lookup-head">
        <span className="tag">Address</span>
        <span className="tag tag-gold">Such history</span>
      </div>
      <p className="lookup-address mono wrap">{result.address}</p>
      <div className="lookup-balance">
        <span>Balance</span>
        <strong>
          {fmtAmount(result.balanceSat)} <small>LDOGE</small>
        </strong>
      </div>
      <div className="lookup-sub">
        <div>
          <span>Received</span>
          <strong>{fmtAmount(result.receivedSat)} LDOGE</strong>
        </div>
        <div>
          <span>Sent</span>
          <strong>{fmtAmount(result.sentSat)} LDOGE</strong>
        </div>
      </div>
      <h4 className="lookup-h4">Recent transactions</h4>
      {result.txs.length ? (
        <div className="list-card">
          {result.txs.map((tx) => (
            <button type="button" className="explorer-tx-row" key={tx.txid} onClick={() => onPickTx(tx.txid)}>
              <span className="tx-icon tx-icon-out"><Compass size={17} /></span>
              <span className="tx-main">
                <span className="tx-title mono">{shortAddress(tx.txid, 14, 8)}</span>
                <span className="tx-sub">{txRowSub(tx)}</span>
              </span>
              <span className="tx-amount">
                <span className="tx-amount-value">{fmtAmount(tx.totalSat)}</span>
                <span className="tx-amount-unit">LDOGE</span>
              </span>
            </button>
          ))}
        </div>
      ) : (
        <p className="field-hint">The explorer lists no transactions for this address.</p>
      )}
    </div>
  );
}

export function ExplorerPage({
  explorerUrl,
  onSaveExplorerUrl,
  onOpenSettings,
}: {
  explorerUrl: string;
  onSaveExplorerUrl: (url: string) => void;
  onOpenSettings: () => void;
}) {
  const [overview, setOverview] = useState<ExplorerOverview | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const [editingUrl, setEditingUrl] = useState(!explorerUrl);
  const [urlDraft, setUrlDraft] = useState(explorerUrl);
  const [urlError, setUrlError] = useState<string | null>(null);
  const [diagnosis, setDiagnosis] = useState<ExplorerCheckResult | null>(null);
  const [setupCheck, setSetupCheck] = useState<ExplorerCheckResult | null>(null);
  const [query, setQuery] = useState('');
  const [lookupBusy, setLookupBusy] = useState(false);
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [lookup, setLookup] = useState<ExplorerLookupResult | null>(null);
  const searchRef = useRef<HTMLDivElement | null>(null);
  const urlRef = useRef(explorerUrl);
  urlRef.current = explorerUrl;
  // The address that already has a check result, so retries do not run the check again.
  const checkedUrlRef = useRef<string | null>(null);

  const refresh = useCallback(async () => {
    if (!explorerUrl) return;
    setLoading(true);
    setError(null);
    try {
      const next = await fetchExplorerOverview(explorerUrl);
      setOverview(next);
      setUpdatedAt(Date.now());
      setDiagnosis(null);
      checkedUrlRef.current = null;
    } catch (refreshError) {
      setError(refreshError instanceof Error ? refreshError.message : 'Cannot reach the explorer.');
      // Name the real cause of the failed read. This only sends read-only GET requests.
      if (checkedUrlRef.current !== explorerUrl) {
        checkedUrlRef.current = explorerUrl;
        void testExplorer(explorerUrl).then((result) => {
          if (urlRef.current === explorerUrl) setDiagnosis(result);
        });
      }
    } finally {
      setLoading(false);
    }
  }, [explorerUrl]);

  function applyDiagnosis(result: ExplorerCheckResult) {
    checkedUrlRef.current = explorerUrl;
    setDiagnosis(result);
  }

  useEffect(() => {
    setUrlDraft(explorerUrl);
    setEditingUrl(!explorerUrl);
    setOverview(null);
    setError(null);
    setUpdatedAt(null);
    setLookup(null);
    setLookupError(null);
    setDiagnosis(null);
    setSetupCheck(null);
    if (!explorerUrl) return;
    void refresh();
    const timer = window.setInterval(() => void refresh(), AUTO_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [explorerUrl, refresh]);

  function saveUrl(event?: FormEvent) {
    event?.preventDefault();
    try {
      const url = checkExplorerUrl(urlDraft);
      setUrlError(null);
      setEditingUrl(false);
      if (url === explorerUrl) {
        void refresh();
      } else {
        onSaveExplorerUrl(url);
      }
    } catch (saveError) {
      setUrlError(saveError instanceof Error ? saveError.message : 'Enter a valid explorer address.');
    }
  }

  const runLookup = useCallback(
    async (text: string) => {
      if (!explorerUrl || !text.trim()) return;
      setLookupBusy(true);
      setLookupError(null);
      try {
        const result = await lookupExplorer(explorerUrl, text);
        setLookup(result);
      } catch (lookupFailure) {
        setLookup(null);
        setLookupError(lookupFailure instanceof Error ? lookupFailure.message : 'The lookup failed.');
      } finally {
        setLookupBusy(false);
      }
    },
    [explorerUrl],
  );

  function submitLookup(event: FormEvent) {
    event.preventDefault();
    void runLookup(query);
  }

  function pickTx(txid: string) {
    setQuery(txid);
    void runLookup(txid);
    searchRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  const lag = overview && overview.explorerHeight !== null && overview.nodeHeight !== null ? overview.nodeHeight - overview.explorerHeight : null;
  const failedCheck = diagnosis && !diagnosis.ok ? diagnosis : null;

  return (
    <div className="tab-page explorer-page">
      <div className="page-head">
        <div className="page-head-main">
          <p className="eyebrow">Such explorer · very chain</p>
          <h1>LiteDoge Explorer</h1>
          <p>Read-only view of the eIquidus LiteDoge block explorer.</p>
        </div>
        <img className="page-mascot" src="./img/litedoge-coin.png" alt="" aria-hidden="true" />
      </div>

      {editingUrl || !explorerUrl ? (
        <form className="explorer-setup" onSubmit={saveUrl}>
          <h2>{explorerUrl ? 'Change explorer address' : 'Connect an explorer'}</h2>
          <p>Enter the web address of your eIquidus LiteDoge explorer (default: {DEFAULT_EXPLORER_URL}). The app only reads its public API. No node or blockchain settings change.</p>
          <label className="field" htmlFor="explorer-page-url">
            <span className="field-label">Explorer address</span>
            <input
              id="explorer-page-url"
              className="input"
              value={urlDraft}
              onChange={(event) => {
                setUrlDraft(event.target.value);
                setSetupCheck(null);
                if (urlError) setUrlError(null);
              }}
              placeholder={DEFAULT_EXPLORER_URL}
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              inputMode="url"
            />
          </label>
          {urlError ? <Notice tone="error">{urlError}</Notice> : null}
          <div className="btn-row">
            <button type="submit" className="btn btn-primary">
              Save address
            </button>
            {explorerUrl ? (
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => {
                  setEditingUrl(false);
                  setUrlDraft(explorerUrl);
                  setUrlError(null);
                }}
              >
                Cancel
              </button>
            ) : null}
          </div>
          <p className="field-hint">
            The explorer must allow cross-origin reads (CORS) in its <span className="mono">settings.json</span> (<span className="mono">webserver.cors.enabled</span>). That is one explorer web setting, not a blockchain setting.
          </p>
          <ExplorerCheckButton url={urlDraft} onResult={setSetupCheck} />
          <ExplorerCheckNotice result={setupCheck} />
          <button type="button" className="link-btn" onClick={onOpenSettings}>
            Open chain source settings
          </button>
        </form>
      ) : (
        <>
          <div className="explorer-bar">
            <span className="explorer-bar-icon"><Compass size={18} /></span>
            <span className="explorer-bar-url mono wrap">{explorerUrl}</span>
            <div className="explorer-bar-actions">
              <button type="button" className="icon-btn icon-btn-boxed" onClick={() => void refresh()} disabled={loading} aria-label="Refresh explorer data" title="Refresh">
                {loading ? <Spinner size={16} /> : <RefreshCw size={16} />}
              </button>
              <button type="button" className="icon-btn icon-btn-boxed" onClick={() => openExternalUrl(explorerUrl)} aria-label="Open explorer website" title="Open explorer website">
                <ExternalLink size={16} />
              </button>
            </div>
          </div>
          <div className="btn-row btn-row-wrap explorer-links">
            <button type="button" className="link-btn" onClick={() => setEditingUrl(true)}>
              Change explorer address
            </button>
            <ExplorerCheckButton url={explorerUrl} onResult={applyDiagnosis} className="link-btn" />
          </div>

          {error ? (
            <Notice tone="error" icon={<WifiOff size={17} />}>
              <strong>{failedCheck ? `${failedCheck.title}.` : 'Cannot read the explorer.'}</strong>{' '}
              {failedCheck ? failedCheck.message : error}{' '}
              <button type="button" className="inline-link" onClick={() => void refresh()}>
                Retry
              </button>
            </Notice>
          ) : null}
          {diagnosis && (!error || diagnosis.ok) ? <ExplorerCheckNotice result={diagnosis} /> : null}
          {error ? (
            <p className="field-hint">
              If the explorer page opens in a browser but not here, turn on CORS (<span className="mono">webserver.cors.enabled</span>) in the explorer's <span className="mono">settings.json</span>, then run <span className="mono">pm2 restart litedoge-explorer</span>.
            </p>
          ) : null}

          {!overview && loading ? (
            <div className="explorer-loading">
              <Spinner size={26} />
              <span>Fetching explorer data… such wow</span>
            </div>
          ) : null}

          {overview ? (
            <>
              <section className="stat-grid" aria-label="Explorer statistics">
                <div className="stat-tile">
                  <span>Explorer height</span>
                  <strong>{compactNumber(overview.explorerHeight)}</strong>
                </div>
                <div className="stat-tile">
                  <span>Node height</span>
                  <strong>{compactNumber(overview.nodeHeight)}</strong>
                </div>
                <div className="stat-tile">
                  <span>Blocks behind</span>
                  <strong>{lag === null ? '—' : lag <= 0 ? 'Synced' : compactNumber(lag)}</strong>
                </div>
                <div className="stat-tile">
                  <span>Money supply</span>
                  <strong>{compactDecimal(overview.supply)}</strong>
                </div>
                <div className="stat-tile">
                  <span>Difficulty</span>
                  <strong>{compactDecimal(overview.difficulty)}</strong>
                </div>
                <div className="stat-tile">
                  <span>Hashrate</span>
                  <strong>{overview.hashrate === null ? '—' : `${compactDecimal(overview.hashrate)} H/s`}</strong>
                </div>
                <div className="stat-tile">
                  <span>Connections</span>
                  <strong>{compactNumber(overview.connections)}</strong>
                </div>
                <div className="stat-tile">
                  <span>Updated</span>
                  <strong>{formatClock(updatedAt)}</strong>
                </div>
              </section>
              {lag !== null && lag > 2 ? (
                <div className="inline-banner">
                  <span className="inline-banner-icon"><WifiOff size={16} /></span>
                  <div>
                    <strong>The explorer is behind the node</strong>
                    <span>
                      Its database is {compactNumber(lag)} block{lag === 1 ? '' : 's'} behind. It updates about once a minute.
                    </span>
                  </div>
                </div>
              ) : null}

              <section className="explorer-search" ref={searchRef}>
                <h2>Look up an address or transaction</h2>
                <form className="search-row" onSubmit={submitLookup}>
                  <input
                    className="input"
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    placeholder="d… address or 64-character txid"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    aria-label="Address or transaction ID"
                  />
                  <button type="submit" className="btn btn-primary" disabled={!query.trim() || lookupBusy}>
                    {lookupBusy ? <Spinner size={17} light /> : <Search size={17} />} Look up
                  </button>
                </form>
                <p className="field-hint">This only reads from the explorer. It never sends coins or changes anything.</p>
                {lookupError ? <Notice tone="error">{lookupError}</Notice> : null}
                {lookup?.kind === 'notfound' ? <Notice tone="info">{lookup.message}</Notice> : null}
                {lookup?.kind === 'tx' ? <TxDetailCard tx={lookup.tx} /> : null}
                {lookup?.kind === 'address' ? <AddressResultCard result={lookup} onPickTx={pickTx} /> : null}
              </section>

              <section className="section">
                <div className="section-head">
                  <h2>Latest transactions</h2>
                  <span className="wow-mini">much activity</span>
                </div>
                {overview.latestTxsError ? (
                  <Notice tone="info">{overview.latestTxsError}</Notice>
                ) : overview.latestTxs.length ? (
                  <div className="list-card">
                    {overview.latestTxs.map((tx) => (
                      <button type="button" className="explorer-tx-row" key={tx.txid} onClick={() => pickTx(tx.txid)}>
                        <span className="tx-icon tx-icon-in"><Compass size={17} /></span>
                        <span className="tx-main">
                          <span className="tx-title mono">{shortAddress(tx.txid, 14, 8)}</span>
                          <span className="tx-sub">
                            Block {compactNumber(tx.height)} · {tx.time ? formatDateTime(tx.time) : 'Unknown time'} · {tx.recipients} out
                          </span>
                        </span>
                        <span className="tx-amount">
                          <span className="tx-amount-value">{fmtAmount(tx.amountSat)}</span>
                          <span className="tx-amount-unit">LDOGE</span>
                        </span>
                      </button>
                    ))}
                  </div>
                ) : (
                  <div className="empty-state">
                    <span className="empty-icon"><Compass size={24} /></span>
                    <strong>No transactions yet</strong>
                    <p>The explorer has not listed any transactions. Its database may still be building.</p>
                  </div>
                )}
              </section>
            </>
          ) : null}

          <p className="privacy-line">
            <Compass size={15} /> Read-only explorer. No keys are sent. Such wow.
          </p>
        </>
      )}
    </div>
  );
}
