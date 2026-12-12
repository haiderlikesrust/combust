// Every tunable lives here. Values come from .env; nothing secret is ever sent to the browser.
//
// Scorch watches one pump.fun coin. Every callout on it is a strike: 5% of the creator fee pool buys the coin back
// and burns it. The caller then cools down for two minutes before a callout of theirs can strike again.
const env = process.env;

const num = (k: string, d: number): number => {
  const raw = env[k]?.trim();
  if (!raw) return d;
  const n = Number(raw);
  return Number.isFinite(n) ? n : d;
};
const str = (k: string, d = ''): string => env[k]?.trim() || d;
const list = (k: string): string[] => str(k).split(',').map((s) => s.trim()).filter(Boolean);

export const LAMPORTS = 1_000_000_000;
export const SOL_MINT = 'So11111111111111111111111111111111111111112';
export const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

export const rules = {
  /** Share of the pool one strike spends, in percent. 5 = $50 of a $1,000 pool. */
  burnPct: num('BURN_PCT', 5),
  /** The cooldown: seconds before the same wallet or pump.fun account can strike again. */
  callerCooldownSeconds: num('CALLER_COOLDOWN_SECONDS', 120),
  /** Seconds nobody at all can strike after a strike. 0 = off: only the caller who struck waits. */
  cooldownSeconds: num('COOLDOWN_SECONDS', 0),
  /** A callout first seen this long after it was posted is too old to count (a restart, or a wallet that bought after posting). */
  maxAgeSeconds: num('MAX_CALLOUT_AGE_SECONDS', 300),
  /** Smallest buyback worth its network fee, in SOL. While 5% of the pool is under this, callouts do not strike. */
  minBuySol: num('MIN_BUY_SOL', 0.005),
  /** Fewest pump.fun followers a caller needs. 0 = anyone. */
  minFollowers: num('MIN_FOLLOWERS', 0),
  /** Callouts pump.fun itself flags as low quality do not count. */
  rejectLowQuality: str('REJECT_LOW_QUALITY', 'true') !== 'false',
  /** Wallets whose callouts never count. */
  excludeWallets: new Set(list('EXCLUDE_WALLETS')),
};
export type Rules = typeof rules;
/** The cooldown in words, for the logs. */
export const cooldownLine = [
  rules.callerCooldownSeconds > 0 ? `${rules.callerCooldownSeconds}s cooldown per caller` : '',
  rules.cooldownSeconds > 0 ? `${rules.cooldownSeconds}s between strikes for everyone` : '',
].filter(Boolean).join(', ') || 'no cooldown';

const dataDir = str('DATA_DIR', 'data').replace(/[\\/]+$/, '') || '.';

export const config = {
  siteName: str('SITE_NAME', 'Scorch'),
  /** The site's own X account; empty hides the link. */
  xUrl: str('X_URL'),
  port: num('PORT', 8790),
  host: str('HOST', '127.0.0.1'),
  dataDir,

  /** The pump.fun coin. */
  mint: str('MINT'),
  /** The wallet that receives the coin's creator fees. It claims them, buys the coin back and burns it. */
  secret: str('CREATOR_SECRET_KEY'),
  /** That wallet's address, for a dry run without the key. */
  wallet: str('CREATOR_WALLET'),
  /** Nothing is ever sent until this is exactly "true". */
  live: str('LIVE') === 'true',

  rpcUrl: str('RPC_URL', 'https://api.mainnet-beta.solana.com'),
  pumpFrontendBase: str('PUMP_FRONTEND_BASE', 'https://frontend-api-v3.pump.fun'),
  /** The backup for callouts while pump.fun's own feed refuses us. */
  gmgnBase: str('GMGN_BASE', 'https://gmgn.ai'),
  /**
   * pump.fun's feed and gmgn refuse many datacenter addresses. With a proxy set (http://user:password@host:port,
   * https:// or socks5://), those two reads go through it and nothing else does. It holds a password: never log it.
   */
  proxyUrl: str('PROXY_URL'),
  jupiterBase: str('JUPITER_BASE', 'https://api.jup.ag/swap/v1'),
  /** The coin's name, ticker and picture come from here. */
  jupiterTokensBase: str('JUPITER_TOKENS_BASE', 'https://api.jup.ag/tokens/v2'),
  jupiterKey: str('JUPITER_API_KEY'),

  /** How often the callout feed is read. pump.fun lists a new callout within seconds. */
  pollMs: num('POLL_SECONDS', 10) * 1000,
  /** Fees are claimed from pump.fun once at least this much SOL is waiting. */
  minClaimSol: num('MIN_CLAIM_SOL', 0.01),
  /** SOL the wallet always keeps for network fees. Never spent on a buyback. */
  reserveSol: num('SOL_RESERVE', 0.02),
  /** Slippage allowed on a buyback, in basis points. 500 = 5%. */
  slippageBps: num('SLIPPAGE_BPS', 500),
  priorityMicroLamports: num('PRIORITY_MICROLAMPORTS', 50_000),
};

/**
 * demo: invented callouts and a pretend pool, for a look at the site. The default until MINT is set.
 * dry-run: the real coin, its real callouts and its real fees; every strike is worked out and shown, nothing is sent.
 * live: LIVE=true plus the creator key. Strikes claim, buy and burn for real.
 */
export type Mode = 'demo' | 'dry-run' | 'live';
export const mode: Mode = str('DEMO') === 'true' || !config.mint
  ? 'demo'
  : config.secret && config.live ? 'live' : 'dry-run';

/** What is wrong with a PROXY_URL, in words that never repeat it (it holds a password); null when it is usable. */
export function proxyProblem(raw: string): string | null {
  if (/^["']|["']$/.test(raw)) return 'has quotes around it: remove them';
  if (/\s/.test(raw)) return 'has a space in it';
  let u: URL;
  try { u = new URL(raw); } catch { return 'is not a URL: use http://user:password@host:port'; }
  if (!['http:', 'https:', 'socks5:', 'socks5h:'].includes(u.protocol)) return 'must start with http://, https:// or socks5://';
  if (!u.hostname) return 'has no host: use http://user:password@host:port';
  // A port must be written out, even the default one: proxies rarely listen on 80 or 443.
  const host = raw.replace(/^[a-z0-9]+:\/\//i, '').split(/[/?#]/)[0]!.split('@').pop()!;
  if (!/:\d{1,5}$/.test(host)) return 'has no port: use http://user:password@host:port';
  return null;
}

/** Problems that must stop the server before it starts, each naming the setting. */
export function checkSettings(): string[] {
  const bad: string[] = [];
  const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
  if (mode !== 'demo' && !BASE58.test(config.mint)) bad.push('MINT is not a Solana address');
  if (config.wallet && !BASE58.test(config.wallet)) bad.push('CREATOR_WALLET is not a Solana address');
  if (config.live && !config.secret) bad.push('LIVE=true needs CREATOR_SECRET_KEY');
  if (!(rules.burnPct > 0 && rules.burnPct <= 50)) bad.push('BURN_PCT must be above 0 and at most 50');
  if (!(rules.cooldownSeconds >= 0)) bad.push('COOLDOWN_SECONDS cannot be negative');
  if (!(rules.callerCooldownSeconds >= 0)) bad.push('CALLER_COOLDOWN_SECONDS cannot be negative');
  if (!(rules.maxAgeSeconds >= 30)) bad.push('MAX_CALLOUT_AGE_SECONDS must be at least 30');
  if (!(rules.minBuySol > 0)) bad.push('MIN_BUY_SOL must be above 0');
  if (!(config.slippageBps >= 10 && config.slippageBps <= 3000)) bad.push('SLIPPAGE_BPS must be between 10 and 3000');
  if (!(config.pollMs >= 3000)) bad.push('POLL_SECONDS must be at least 3');
  if (!(config.reserveSol >= 0.005)) bad.push('SOL_RESERVE must be at least 0.005');
  const proxy = config.proxyUrl ? proxyProblem(config.proxyUrl) : null;
  if (proxy) bad.push(`PROXY_URL ${proxy}`);
  return bad;
}
