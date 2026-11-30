// Where callouts come from: pump.fun's mint-positions feed, which lists every current holder's callout on the coin
// with its latest updates and the author's profile. pump.fun gives a wallet one callout per coin; calling the coin
// out again means posting an update on it, so every update is its own event here.
//
// The feed is what pump.fun's own site calls. It is not a documented public API and can change without notice.
// It only answers browser-like clients, so requests carry Chrome's TLS fingerprint (impit).
import { Impit } from 'impit';
import { config } from './config.ts';

/** One callout event: a callout, or an update on one. */
export interface Callout {
  /** `<calloutId>` for the callout itself, `<calloutId>/<updateId>` for an update. */
  key: string;
  calloutId: string;
  kind: 'callout' | 'update';
  wallet: string;
  /** The pump.fun account, shared by all of one person's wallets; the wallet when pump.fun gives none. */
  userId: string;
  username: string;
  avatar: string | null;
  text: string;
  likes: number;
  /** null when the feed carried no profile: unknown, not zero. */
  followers: number | null;
  createdAt: number;
  isDev: boolean;
  isGroup: boolean;
  lowQuality: boolean;
}
export interface CoinInfo { name: string; symbol: string; image: string | null; marketCapUsd: number | null; graduated: boolean }

export interface Source {
  /** Every current holder's callout and its updates. Throws when pump.fun does not answer. */
  read(): Promise<Callout[]>;
  /** The coin's name, ticker and picture; null when they are not known. */
  coin(): Promise<CoinInfo | null>;
  /** USD per SOL, as pump.fun shows it; null when unknown. */
  solUsd(): Promise<number | null>;
  readonly health: { ok: boolean; note: string };
}

export const when = (v: unknown): number => {
  if (typeof v === 'number') return v;
  if (typeof v !== 'string' || !v) return 0;
  const n = /^\d+$/.test(v) ? Number(v) : Date.parse(v);
  return Number.isFinite(n) ? n : 0;
};
export const text = (v: unknown, max: number): string => (typeof v === 'string' ? v.slice(0, max) : '');
export const https = (v: unknown): string | null => (typeof v === 'string' && v.startsWith('https://') ? v : null);
export const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const lower = (v: unknown): string => (typeof v === 'string' ? v.toLowerCase() : '');

/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * One position from the feed, as its callout and one event per update (newest first, at most updatesLimit).
 * Anything that fails a check is dropped rather than guessed at. Replies (updates with a parent) are skipped.
 */
export function parsePosition(p: any, coinMint: string): Callout[] {
  const c = p?.callout;
  const wallet = p?.walletAddress;
  if (!c || !UUID.test(c.calloutId ?? '') || p.coinMint !== coinMint || !BASE58.test(wallet ?? '')) return [];
  const createdAt = when(c.calloutTimestamp);
  if (!createdAt) return [];
  const pr = p.profile;
  const base: Callout = {
    key: c.calloutId, calloutId: c.calloutId, kind: 'callout', wallet,
    userId: UUID.test(p.userId ?? '') ? p.userId : wallet,
    username: text(p.userName, 40) || text(pr?.username, 40), avatar: https(p.profileImage),
    text: text(c.thesis, 280), likes: Number(c.likes) || 0,
    followers: pr ? Number(pr.followerCount) || 0 : null,
    createdAt,
    isDev: c.authorIsDev === true,
    isGroup: lower(p.accountKind) === 'group' || lower(pr?.kind) === 'group',
    lowQuality: p.lowQuality === true,
  };
  const out = [base];
  const updates: any[] = Array.isArray(c.updates) ? c.updates : [];
  for (const u of updates) {
    const at = when(u?.createdAt);
    if (!UUID.test(u?.id ?? '') || !at || u.parentMessageId) continue;
    out.push({ ...base, key: `${base.calloutId}/${u.id}`, kind: 'update', createdAt: at, text: text(u.content, 280), likes: Number(u.likeCount) || 0 });
  }
  return out;
}
/** The coin from Jupiter's token search (`/tokens/v2/search?query=<mint>`), which answers with a list. */
export function parseCoin(body: any, mint: string): CoinInfo | null {
  const t = Array.isArray(body) ? body.find((x) => x?.id === mint) : null;
  if (!t) return null;
  const cap = Number(t.mcap);
  return {
    name: text(t.name, 40).trim(), symbol: text(t.symbol, 16).trim(), image: https(t.icon),
    marketCapUsd: Number.isFinite(cap) && cap > 0 ? cap : null, graduated: typeof t.graduatedPool === 'string' && t.graduatedPool.length > 0,
  };
}

/** Spaces calls evenly under a per-minute allowance, and holds them all when the site says to wait. */
export class Lane {
  private next = 0;
  private readonly gap: number;
  constructor(perMinute: number) { this.gap = 60_000 / perMinute; }
  wait(): number { return Math.max(0, this.next - Date.now()); }
  async turn(): Promise<void> {
    const now = Date.now();
    const at = Math.max(now, this.next);
    this.next = at + this.gap;
    if (at > now) await new Promise((r) => setTimeout(r, at - now));
  }
  hold(ms: number): void { this.next = Math.max(this.next, Date.now() + ms); }
}

const IMPIT = { browser: 'chrome', timeout: 15_000 } as const;
const PUMP = {
  accept: 'application/json, text/plain, */*', 'accept-language': 'en-US,en;q=0.9',
  origin: 'https://pump.fun', referer: 'https://pump.fun/',
};
/**
 * The feed is read to the end, 50 holders a page. Most reads stop after the newest 200 holders; every ninth goes
 * as deep as 1,200, which is where an update on an old callout sits on a coin with many callers. That keeps a busy
 * coin under pump.fun's rate limit, and a deep update is still found well inside MAX_CALLOUT_AGE_SECONDS.
 */
const FAST_PAGES = 4;
const DEEP_PAGES = 24;
const DEEP_EVERY = 9;

export class LiveSource implements Source {
  health = { ok: true, note: 'starting' };
  readonly mint: string;
  /** pump.fun states no limit on the feed; 50 a minute is what its own limit on other endpoints allows. */
  private readonly feed = new Lane(50);
  private readonly info = new Lane(20);
  /** One reused connection: a steady browser-like client, not a new handshake per call. */
  private http = new Impit(IMPIT);
  private refused = 0;
  private reads = 0;
  private coinCache: { at: number; v: CoinInfo | null } | null = null;
  private priceCache: { at: number; v: number | null } | null = null;

  constructor(mint: string) { this.mint = mint; }

  private async get(lane: Lane, name: string, url: string): Promise<{ status: number; body: any }> {
    await lane.turn();
    const res = await this.http.fetch(url, { headers: PUMP });
    if (res.headers.get('x-ratelimit-remaining') === '0') lane.hold((Number(res.headers.get('x-ratelimit-reset')) || 60) * 1000);
    if (res.status === 429 || res.status === 503) {
      const s = Number(res.headers.get('retry-after')) || Number(res.headers.get('x-ratelimit-reset')) || 5;
      lane.hold(s * 1000);
      throw new Error(`pump.fun ${name}: asked to wait ${s}s`);
    }
    const body = await res.json().catch(() => null);
    if (!res.ok && res.status !== 404) {
      // "Client not allowed" comes now and then. Start a new connection after a pause that grows while it keeps
      // happening (5s, 10s, ... up to a minute).
      if (res.status === 403) {
        this.refused = Math.min(this.refused + 1, 12);
        this.http = new Impit(IMPIT);
        lane.hold(this.refused * 5_000);
      }
      throw new Error(`pump.fun ${name} ${res.status} ${body?.message ?? ''}`.trim());
    }
    this.refused = 0;
    return { status: res.status, body };
  }

  /**
   * The feed is ordered by when each callout was first posted, so a new update on an old callout can sit on any
   * page: stopping at the first known callout would miss every repeat callout. So it is read by depth, never
   * "until a known callout". The first read is a deep one.
   */
  async read(): Promise<Callout[]> {
    try {
      const out: Callout[] = [];
      const pages = this.reads++ % DEEP_EVERY === 0 ? DEEP_PAGES : FAST_PAGES;
      for (let page = 0; page < pages; page++) {
        const q = new URLSearchParams({ sortBy: 'LATEST', withThesis: 'true', includeProfile: 'true', updatesLimit: '20', pageSize: '50', page: String(page) });
        const { body } = await this.get(this.feed, 'feed', `${config.pumpFrontendBase}/mint-positions/${this.mint}?${q}`);
        if (!Array.isArray(body?.positions)) throw new Error('pump.fun feed: unexpected answer');
        for (const p of body.positions) out.push(...parsePosition(p, this.mint));
        if (body.hasMore !== true || body.positions.length === 0) break;
      }
      this.health = { ok: true, note: 'live' };
      return out;
    } catch (e) {
      this.health = { ok: false, note: (e instanceof Error ? e.message : String(e)).slice(0, 160) };
      throw e;
    }
  }

  async coin(): Promise<CoinInfo | null> {
    if (this.coinCache && Date.now() - this.coinCache.at < 60_000) return this.coinCache.v;
    try {
      // pump.fun's site API has no single-coin lookup any more; Jupiter's token search has the same details.
      const res = await fetch(`${config.jupiterTokensBase}/search?query=${this.mint}`, {
        headers: config.jupiterKey ? { 'x-api-key': config.jupiterKey } : {}, signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new Error(`Jupiter tokens ${res.status}`);
      this.coinCache = { at: Date.now(), v: parseCoin(await res.json(), this.mint) ?? this.coinCache?.v ?? null };
    } catch {
      // The picture and ticker are for show; keep the last ones while Jupiter is not answering.
      this.coinCache = { at: Date.now() - 45_000, v: this.coinCache?.v ?? null };
    }
    return this.coinCache.v;
  }

  async solUsd(): Promise<number | null> {
    if (this.priceCache && Date.now() - this.priceCache.at < 60_000) return this.priceCache.v;
    try {
      const { body } = await this.get(this.info, 'sol-price', `${config.pumpFrontendBase}/sol-price`);
      const p = Number(body?.solPrice);
      this.priceCache = { at: Date.now(), v: Number.isFinite(p) && p > 0 ? p : this.priceCache?.v ?? null };
    } catch {
      this.priceCache = { at: Date.now() - 45_000, v: this.priceCache?.v ?? null };
    }
    return this.priceCache.v;
  }
}
