// The site, the API and the strike worker, in one process.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { SolanaChain, keypair, type Chain } from './chain.ts';
import { LAMPORTS, checkSettings, config, cooldownLine, mode, rules } from './config.ts';
import { DEMO_MINT, DemoChain, DemoSource, seedDemo } from './demo.ts';
import { Engine } from './engine.ts';
import { LeaderLock } from './leader.ts';
import { LiveSource, type Source } from './pumpApi.ts';
import { Store } from './store.ts';

const problems = checkSettings();
if (problems.length) {
  console.error('[settings] The server cannot start. Fix these settings (.env, or the Environment tab when deployed):');
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}

const demo = mode === 'demo';
const mint = demo ? DEMO_MINT : config.mint;
const store = new Store(demo ? ':memory:' : join(config.dataDir, `${mint}.db`));

let source: Source;
let chain: Chain;
if (demo) {
  const seeded = seedDemo(store, Date.now(), rules);
  source = new DemoSource();
  chain = new DemoChain(seeded.waitingSol, seeded.burned);
} else {
  const signer = config.secret ? keypair(config.secret) : null;
  source = new LiveSource(mint, { needFollowers: rules.minFollowers > 0, horizonMs: Math.max(900_000, rules.maxAgeSeconds * 3000) });
  // The proxy holds a password, so only whether it is set is ever said.
  console.log(`[read] pump.fun's feed and gmgn are read ${config.proxyUrl ? 'through PROXY_URL' : 'directly (no PROXY_URL set)'}`);
  chain = new SolanaChain({ mint, signer, watch: config.wallet || null });
  if (!chain.wallet) console.warn('[setup] no wallet set: add CREATOR_WALLET (or CREATOR_SECRET_KEY) so the pool can be read');
}

const engine = new Engine({
  store, source, chain, rules, mode, mint,
  reserveSol: config.reserveSol, minClaimSol: config.minClaimSol,
  site: { name: config.siteName, x: config.xUrl },
});

// ------------------------------------------------------------------ worker
type State = 'standby' | 'active' | 'stopping' | 'failed';
let state: State = 'standby';
let stopping = false;
/** True once this copy has read the pool, so its first answer is a whole page. */
let ready = false;
const inFlight = new Set<Promise<unknown>>();
/** Runs `fn` again and again. Worker loops are the ones a shutdown waits for. */
const loop = (name: string, ms: number, fn: () => Promise<unknown>, worker = true) => {
  let lastError = '';
  const tick = async () => {
    if (stopping) return;
    const run = fn().then(() => { lastError = ''; }, (e) => {
      // A site that is down says so once, not every few seconds.
      const why = e instanceof Error ? e.message : String(e);
      if (why !== lastError) console.error(`[${name}]`, why);
      lastError = why;
    });
    if (worker) inFlight.add(run);
    await run;
    inFlight.delete(run);
    if (!stopping) setTimeout(tick, ms);
  };
  void tick();
};

// One server owns the worker. During an update the new one stands by, already serving the site from the shared
// ledger, and takes over the moment the old one lets go (or dies). Two copies started by mistake behave the same.
const lock = demo ? null : new LeaderLock(join(config.dataDir, `${mint}.lock`));
function takeOver(): void {
  if (stopping || state !== 'standby') return;
  try {
    if (lock && !lock.tryAcquire()) { setTimeout(takeOver, 250); return; }
  } catch (e) {
    state = 'failed';
    console.error('[leader]', e);
    return;
  }
  state = 'active';
  console.log('[leader] active');
  loop('callouts', demo ? 3_000 : config.pollMs, () => engine.poll());
  loop('strike', 2_000, () => engine.work());
}

// ------------------------------------------------------------------ http
const WEB = resolve('web');
/** Changes when the site's files do, so a page left open across an update loads the new version. */
const build = createHash('sha256').update(['index.html', 'app.js', 'styles.css'].map((f) => readFileSync(join(WEB, f), 'utf8')).join('\n')).digest('hex').slice(0, 10);
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
};
const send = (res: ServerResponse, code: number, body: unknown) => {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
};
function file(path: string, res: ServerResponse): void {
  let f = normalize(join(WEB, path === '/' ? 'index.html' : path));
  if (f !== WEB && !f.startsWith(WEB + sep)) return send(res, 404, { error: 'not found' });
  if (!existsSync(f) || !statSync(f).isFile()) {
    // Never answer a script request with the page.
    if (extname(path) || path.includes('/.')) return send(res, 404, { error: 'not found' });
    f = join(WEB, 'index.html');
  }
  res.writeHead(200, {
    'content-type': TYPES[extname(f)] ?? 'application/octet-stream',
    'cache-control': path.startsWith('/fonts/') ? 'public, max-age=31536000, immutable' : 'no-cache',
    'x-content-type-options': 'nosniff', 'referrer-policy': 'strict-origin-when-cross-origin', 'x-frame-options': 'DENY',
    'content-security-policy': "default-src 'self'; img-src 'self' https: data:; style-src 'self' 'unsafe-inline'; font-src 'self'; frame-ancestors 'none'",
  });
  createReadStream(f).pipe(res);
}

// The page asks every few seconds; one snapshot a second serves every visitor.
let snapshot = { at: 0, body: '' };
const page = (): string => {
  if (Date.now() - snapshot.at > 1000) snapshot = { at: Date.now(), body: JSON.stringify({ ...engine.view(), build }) };
  return snapshot.body;
};

const server = createServer((req: IncomingMessage, res: ServerResponse) => {
  let path: string;
  try { path = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname); } catch { return send(res, 400, { error: 'bad request' }); }
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'method not allowed' });
  if (path === '/api/state') return send(res, 200, page());
  if (path === '/api/health') {
    // Docker's health check. Standby counts as healthy: that is what lets Swarm retire the old server. A copy that
    // has not read the pool yet is still starting.
    let ok = state !== 'failed' && ready;
    try { store.get('started_at'); } catch { ok = false; }
    return send(res, ok ? 200 : 503, { ok, state: ready || state === 'failed' ? state : 'starting', mode, build });
  }
  if (path.startsWith('/api/')) return send(res, 404, { error: 'not found' });
  file(path, res);
});
server.listen(config.port, config.host, () => {
  console.log(`[${mode}] ${config.siteName} on http://${config.host}:${config.port}`);
  if (mode === 'dry-run') console.log('[dry-run] real callouts and the real pool; strikes are worked out and shown, nothing is sent');
  if (mode === 'live') console.log(`[live] strikes claim, buy and burn from ${chain.wallet}. ${rules.burnPct}% of the pool per strike, ${cooldownLine}, ${config.reserveSol} SOL kept back`);
  // Every copy reads the pool, so a standby shows the same page as the server it is about to replace.
  loop('pool', 15_000, () => engine.refresh().finally(() => { ready = true; }), false);
  // A slow RPC must not hold an update back: after 20 seconds this copy answers with what it has.
  setTimeout(() => { ready = true; }, 20_000).unref();
  takeOver();
  if (state === 'standby') console.log('[leader] standby: waiting for the running server to hand over');
  if (mode === 'live') {
    void Promise.all([chain.unclaimed(), chain.balance()]).then(([u, w]) => {
      console.log(`[live] pool now: ${(Number(engine.poolOf({ unclaimed: u, wallet: w })) / LAMPORTS).toFixed(4)} SOL (${(Number(u) / LAMPORTS).toFixed(4)} waiting on pump.fun, ${(Number(w) / LAMPORTS).toFixed(4)} in the wallet)`);
    }).catch(() => {});
  }
});

// ------------------------------------------------------------------ shutdown
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
let closing = false;
async function shutdown(why: string): Promise<void> {
  if (closing) return;
  closing = true;
  stopping = true;
  const wasActive = state === 'active';
  state = 'stopping';
  console.log(`[shutdown] ${why}`);
  // Finish the current step, at most 7s so it fits Docker's default 10s grace. Being cut off is safe too: every
  // signature is on disk before it is sent, and the next server resolves it first. The lock is only let go once
  // nothing is in flight; a cut-off worker keeps it until the process is gone.
  const idleNow = Promise.allSettled([...inFlight]).then(() => true);
  const clean = await Promise.race([idleNow, wait(7000).then(() => false)]);
  if (clean) lock?.release();
  console.log(`[shutdown] worker ${!wasActive ? 'was standby' : clean ? 'handed over' : 'cut off, the next server will resolve it'}`);
  // Keep answering while the proxy moves traffic.
  if (clean) await wait(1500);
  server.close();
  server.closeIdleConnections();
  await wait(400);
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
// Windows has no SIGTERM to catch; a parent process can ask for the same hand-over with a message.
process.on('message', (m) => { if (m === 'shutdown') void shutdown('message'); });
