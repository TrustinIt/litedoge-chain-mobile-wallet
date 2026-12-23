import { useRef, useState } from 'react';
import { Activity } from 'lucide-react';
import { testExplorer, type ExplorerCheckResult } from '../lib/explorer';
import { Notice, Spinner } from './ui';

/** Plain result of a "Test explorer" check, with the real cause and the next step. */
export function ExplorerCheckNotice({ result }: { result: ExplorerCheckResult | null }) {
  if (!result) return null;
  return (
    <Notice tone={result.ok ? 'success' : 'error'}>
      <strong>{result.title}.</strong> {result.message}
    </Notice>
  );
}

/** Button that tests read-only access to an eIquidus explorer and reports the result. */
export function ExplorerCheckButton({
  url,
  onResult,
  className = 'btn btn-secondary btn-sm',
}: {
  url: string;
  onResult: (result: ExplorerCheckResult) => void;
  className?: string;
}) {
  const [busy, setBusy] = useState(false);
  // Ignore a late answer when the address field changed while the check was running.
  const urlRef = useRef(url);
  urlRef.current = url;

  async function run() {
    if (busy) return;
    setBusy(true);
    const testedUrl = url;
    try {
      const result = await testExplorer(testedUrl);
      if (urlRef.current === testedUrl) onResult(result);
    } finally {
      setBusy(false);
    }
  }

  return (
    <button type="button" className={className} onClick={() => void run()} disabled={busy}>
      {busy ? <Spinner size={15} /> : <Activity size={15} />} {busy ? 'Testing explorer…' : 'Test explorer'}
    </button>
  );
}
