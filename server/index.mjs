import express from 'express';
import { existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CoreRpc } from './rpc.mjs';
import { LiteDogeIndexer } from './indexer.mjs';
import { DemoLedger } from './demo.mjs';
import { isValidLdogeAddress } from './tx.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '..');
const port = Number(process.env.PORT || 8787);
const host = process.env.HOST || '0.0.0.0';
const demoMode = process.env.DEMO_MODE === '1' || process.env.DEMO_MODE === 'true';
const rpcUrl = process.env.LITEDOGE_RPC_URL || '';
const rpcUser = process.env.LITEDOGE_RPC_USER || '';
const rpcPassword = process.env.LITEDOGE_RPC_PASSWORD || '';
const indexStartHeight = Number(process.env.LITEDOGE_INDEX_START_HEIGHT || 0);
const indexDbPath = resolve(rootDir, process.env.LITEDOGE_INDEX_DB || '.data/index.sqlite');
const demoDataFile = process.env.DEMO_PERSIST === '0' ? null : resolve(rootDir, process.env.DEMO_DATA_FILE || '.data/demo-ledger.json');

function envLimit(name, fallback) {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : fallback;
}
const apiRateLimit = envLimit('LITEDOGE_RATE_LIMIT', 120);
const broadcastRateLimit = envLimit('LITEDOGE_BROADCAST_RATE_LIMIT', 12);
const corsOrigin = process.env.LITEDOGE_CORS_ORIGIN || '*';
const RATE_WINDOW_MS = 60_000;
const rateBuckets = new Map();

/** Small in-memory per-IP request limit for the public API. */
function rateLimit(max, bucket) {
  return (req, res, next) => {
    const now = Date.now();
    const ip = req.ip || req.socket?.remoteAddress || 'unknown';
    const key = `${bucket}:${ip}`;
    let entry = rateBuckets.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + RATE_WINDOW_MS };
      rateBuckets.set(key, entry);
    }
    entry.count += 1;
    if (entry.count > max) {
      const retryAfter = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfter));
      res.setHeader('Cache-Control', 'no-store');
      return res.status(429).json({ ok: false, error: 'Too many requests. Wait a minute and try again.' });
    }
    if (rateBuckets.size > 5000) {
      for (const [k, v] of rateBuckets) {
        if (v.resetAt <= now) rateBuckets.delete(k);
      }
    }
    return next();
  };
}

let ledger = null;
let rpc = null;
let indexer = null;
let offlineReason = '';

if (demoMode) {
  ledger = new DemoLedger({ dataFile: demoDataFile });
} else if (rpcUrl) {
  rpc = new CoreRpc(rpcUrl, rpcUser, rpcPassword);
  indexer = new LiteDogeIndexer({ rpc, dbPath: indexDbPath, startHeight: Number.isFinite(indexStartHeight) ? indexStartHeight : 0 });
  indexer.open();
  indexer.start();
} else {
  offlineReason = 'The chain service is not connected to a LiteDoge node. Set LITEDOGE_RPC_URL, or start with DEMO_MODE=1 to try simulated coins.';
}

function currentStatus() {
  if (ledger) {
    return {
      ok: true,
      network: 'litedoge-main',
      mode: 'demo',
      demo: true,
      backend: 'demo-accounting',
      message: 'Demo network. Coins here have no value and cannot be spent on LiteDoge Chain.',
      ...ledger.getStatus(),
    };
  }
  if (indexer) {
    const status = indexer.getStatus();
    return {
      ok: true,
      network: 'litedoge-main',
      mode: 'live',
      demo: false,
      backend: 'core-indexer',
      ...status,
      available: status.chainHeight !== null,
      message: !status.nodeConnected && status.chainHeight === null ? 'Connecting to the LiteDoge node…' : status.error || undefined,
    };
  }
  return {
    ok: true,
    network: 'litedoge-main',
    mode: 'offline',
    demo: false,
    backend: 'none',
    available: false,
    syncing: false,
    synced: false,
    nodeConnected: false,
    chainHeight: null,
    scannedHeight: null,
    indexStartHeight: 0,
    progress: 0,
    message: offlineReason,
    updatedAt: Date.now(),
  };
}

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '200kb' }));

app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', corsOrigin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Max-Age', '600');
  // Let the Android app (a private https origin) reach a chain service on a local network.
  if (req.headers['access-control-request-private-network'] === 'true') {
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
  }
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (req.method === 'OPTIONS') return res.status(204).end();
  next();
});

app.use('/api', rateLimit(apiRateLimit, 'api'));
app.use('/api/broadcast', rateLimit(broadcastRateLimit, 'broadcast'));

app.get('/api/health', (req, res) => res.json({ ok: true, time: Date.now() }));

app.get('/api/status', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(currentStatus());
});

app.get('/api/addresses', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const raw = typeof req.query.addresses === 'string' ? req.query.addresses : '';
  const addresses = Array.from(new Set(raw.split(',').map((a) => a.trim()).filter(Boolean)));
  if (addresses.length === 0) return res.status(400).json({ ok: false, error: 'Add at least one address.' });
  if (addresses.length > 80) return res.status(400).json({ ok: false, error: 'Too many addresses. The limit is 80.' });
  const invalid = addresses.find((a) => !isValidLdogeAddress(a));
  if (invalid) return res.status(400).json({ ok: false, error: `Invalid LiteDoge address: ${invalid}` });
  const rawLimit = Number(req.query.limit || 80);
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.floor(rawLimit))) : 80;

  if (ledger) {
    const data = ledger.getAddressesData(addresses, limit);
    const status = ledger.getStatus();
    return res.json({ ok: true, mode: 'demo', demo: true, synced: true, chainHeight: status.chainHeight, scannedHeight: status.scannedHeight, addresses, ...data });
  }
  if (!indexer) {
    return res.status(503).json({ ok: false, error: offlineReason, ...currentStatus() });
  }
  const status = currentStatus();
  if (!status.synced) {
    return res.json({
      ok: true,
      mode: 'live',
      demo: false,
      synced: false,
      addresses,
      chainHeight: status.chainHeight,
      scannedHeight: status.scannedHeight,
      progress: status.progress,
      balanceSat: '0',
      spendableSat: '0',
      immatureSat: '0',
      utxos: [],
      txs: [],
    });
  }
  const data = indexer.getAddressesData(addresses, limit);
  res.json({ ok: true, mode: 'live', demo: false, synced: true, chainHeight: status.chainHeight, scannedHeight: status.scannedHeight, addresses, ...data });
});

app.post('/api/broadcast', async (req, res) => {
  const rawTx = req.body?.rawTx;
  if (typeof rawTx !== 'string' || rawTx.length < 60 || rawTx.length > 200_000 || rawTx.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(rawTx)) {
    return res.status(400).json({ ok: false, error: 'Send a valid raw transaction in hex.' });
  }
  try {
    if (ledger) {
      const result = ledger.broadcast(rawTx.toLowerCase());
      return res.json({ ok: true, demo: true, ...result });
    }
    if (!indexer || !rpc) {
      return res.status(503).json({ ok: false, error: offlineReason });
    }
    if (!indexer.getStatus().nodeConnected) {
      return res.status(503).json({ ok: false, error: 'The LiteDoge node is offline. Your transaction was not sent.' });
    }
    const txid = await rpc.call('sendrawtransaction', [rawTx]);
    indexer.addBroadcast(rawTx, String(txid));
    res.json({ ok: true, txid: String(txid) });
  } catch (error) {
    const message = error?.message || 'The transaction was rejected.';
    res.status(400).json({ ok: false, error: cleanRpcError(message) });
  }
});

function cleanRpcError(message) {
  return String(message)
    .replace(/^TX rejected\s*/i, 'The network rejected the transaction. ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}

// Serve the built wallet UI (single-page app). API routes are registered above.
const distDir = resolve(rootDir, 'dist');
const indexHtml = resolve(distDir, 'index.html');
if (existsSync(distDir)) {
  app.use(express.static(distDir, { index: false, maxAge: '1h', setHeaders(res, path) {
    if (path.endsWith('sw.js') || path.endsWith('manifest.webmanifest')) res.setHeader('Cache-Control', 'no-cache');
  } }));
  app.use((req, res, next) => {
    if (req.method === 'GET' && !req.path.startsWith('/api/') && existsSync(indexHtml)) {
      res.setHeader('Cache-Control', 'no-cache');
      return res.sendFile(indexHtml);
    }
    return next();
  });
}

app.use('/api', (req, res) => res.status(404).json({ ok: false, error: 'API route not found.' }));

app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  if (error?.type === 'entity.too.large') return res.status(413).json({ ok: false, error: 'Request body is too large.' });
  if (error?.type === 'entity.parse.failed') return res.status(400).json({ ok: false, error: 'Request body must be valid JSON.' });
  console.error('[server]', error);
  res.status(500).json({ ok: false, error: 'Internal server error.' });
});

const server = app.listen(port, host, () => {
  const mode = ledger ? 'DEMO MODE (simulated balances, no real LDOGE)' : indexer ? `LIVE chain service; index starts at block ${indexer.startHeight}` : 'OFFLINE (no chain source configured)';
  console.log(`LiteDoge-Chain Mobile Wallet service on http://${host}:${port} — ${mode}`);
  if (ledger) console.log('Demo data file:', demoDataFile || '(memory only)');
  if (indexer) console.log('Index database:', indexDbPath);
});

async function shutdown() {
  server.close();
  if (indexer) await indexer.stop();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
