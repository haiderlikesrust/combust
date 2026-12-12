// Where callouts come from.
//
// 1. pump.fun's mint-positions feed is the main source: every current holder's callout on the coin with its latest
//    updates and the author's profile. pump.fun gives a wallet one callout per coin; calling the coin out again
//    means posting an update on it, so every update is its own event here.
// 2. gmgn's callout list is the backup, read only while the feed refuses us. It lists each callout on the coin
//    once, from holders or not, without its updates and without the author's pump.fun account. So while it is
//    the source, only a wallet's first callout is seen, the engine reads from the chain whether the wallet holds
//    the coin, and the cooldown is per wallet.
//
// None of this is a documented public API: it is what pump.fun's and gmgn's own sites call, and it can change
// without notice. Both sites only answer browser-like clients, so requests carry Chrome's TLS fingerprint (impit),
// and both refuse many datacenter addresses: with PROXY_URL set, the feed and gmgn are read through that proxy.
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
  /** null when no profile came with it: unknown, not zero. */
  followers: number | null;
  createdAt: number;
  isDev: boolean;
  isGroup: boolean;
  lowQuality: boolean;
  /**
   * True when pump.fun's feed listed it: the feed lists current holders only. False when it came from gmgn, which
   * lists everyone, so the engine reads the wallet's balance from the chain before it counts.
   */
  holder: boolean;
}
/**
 * What an event is recorded under: the update's own id for an update, the callout's id for a callout. The feed
 * names an update `<calloutId>/<updateId>` and gmgn lists it under its own id, so this is the same from both.
 */
export const eventId = (key: string): string => key.slice(key.lastIndexOf('/') + 1);
export interface CoinInfo { name: string; symbol: string; image: string | null; marketCapUsd: number | null; graduated: boolean }

export interface Source {
  /** The coin's callouts and their updates. Throws when neither pump.fun nor the backup answers. */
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
const DAY = 86_400_000;

/* eslint-disable @typescript-eslint/no-explicit-any */
/** One update on a callout, as the feed carries it. Replies (a parent message) are skipped. */
interface Update { id: string; createdAt: number; text: string; likes: number }
function parseUpdates(callout: any): Update[] {
  const updates: any[] = Array.isArray(callout?.updates) ? callout.updates : [];
  const out: Update[] = [];
  for (const u of updates) {
    const at = when(u?.createdAt);
    if (!UUID.test(u?.id ?? '') || !at || u.parentMessageId) continue;
    out.push({ id: u.id, createdAt: at, text: text(u.content, 280), likes: Number(u.likeCount) || 0 });
  }
  return out;
}
const withUpdates = (base: Callout, updates: Update[]): Callout[] => [
  base,
  ...updates.map((u): Callout => ({ ...base, key: `${base.calloutId}/${u.id}`, kind: 'update', createdAt: u.createdAt, text: u.text, likes: u.likes })),
];

/**
 * One position from the feed, as its callout and one event per update (newest first, at most updatesLimit).
 * Anything that fails a check is dropped rather than guessed at.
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
    holder: true,
  };
  return withUpdates(base, parseUpdates(c));
}

/**
 * One item from gmgn's list, as an event. gmgn lists a callout once and never its updates; a wallet shows up
 * again only with a new callout of its own (after selling out and buying back). It carries no pump.fun account, so
 * `userId` is the wallet, and `holder` is false: the engine reads the balance from the chain.
 */
export function parseListed(it: any, coinMint: string): Callout | null {
  const id = typeof it?.callout_id === 'string' ? it.callout_id.replace(/^pumpfun:/, '') : '';
  const wallet = it?.author?.wallet;
  if (!UUID.test(id) || it.platform !== 'pump' || it.token?.address !== coinMint || !BASE58.test(wallet ?? '')) return null;
  const createdAt = when(it.created_at);
  if (!createdAt) return null;
  return {
    key: id, calloutId: id, kind: 'callout', wallet, userId: wallet,
    username: text(it.author.name, 40), avatar: https(it.author.avatar), text: text(it.content?.text, 280), likes: Number(it.stats?.likes) || 0,
    // gmgn's follower counts lag: shown, but with MIN_FOLLOWERS on the count is read from pump.fun instead.
    followers: Number.isFinite(Number(it.author.followers)) ? Number(it.author.followers) : null,
    createdAt, isDev: false, isGroup: false, lowQuality: false, holder: false,
  };
}
/** pump.fun's `/users/{wallet}/overview`: followers, and whether the account is banned. */
export function parseOverview(body: any, wallet: string): { followers: number; banned: boolean } | null {
  const p = body?.profile;
  if (!p || p.address !== wallet) return null;
  return { followers: Number(body.counts?.followers ?? p.followers) || 0, banned: body.banned === true || p.is_banned === true };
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

/** A read that was answered with something other than what was asked for. Carries what the site said. */
export class ReadError extends Error {
  readonly status: number;
  /** The first 200 characters of the answer: a JSON error, or the start of a Cloudflare page. */
  readonly head: string;
  readonly via: Via;
  constructor(name: string, status: number, head: string, via: Via, why: string) {
    super(`${name} ${status} ${why}`.trim());
    this.status = status;
    this.head = head;
    this.via = via;
  }
}

const IMPIT = { browser: 'chrome', timeout: 15_000 } as const;
type Via = 'direct' | 'proxied';
type LaneName = 'feed' | 'gmgn' | 'overview' | 'info';
/** The reads pump.fun and gmgn refuse from datacenter addresses. They go through PROXY_URL when it is set. */
const PROXIED: ReadonlySet<LaneName> = new Set(['feed', 'gmgn']);
/** The proxy URL holds a password: it is handed to impit here and never logged. */
const client = (via: Via) => new Impit(via === 'proxied' && config.proxyUrl ? { ...IMPIT, proxyUrl: config.proxyUrl } : IMPIT);
const BROWSER = { accept: 'application/json, text/plain, */*', 'accept-language': 'en-US,en;q=0.9' };
const PUMP = { ...BROWSER, origin: 'https://pump.fun', referer: 'https://pump.fun/' };
const GMGN = { ...BROWSER, referer: 'https://gmgn.ai/' };
/**
 * The feed is read to the end, 50 holders a page. Most reads stop after the newest 200 holders; every ninth goes
 * as deep as 1,200, which is where an update on an old callout sits on a coin with many callers. That keeps a busy
 * coin under pump.fun's rate limit, and a deep update is still found well inside MAX_CALLOUT_AGE_SECONDS.
 */
const FAST_PAGES = 4;
const DEEP_PAGES = 24;
const DEEP_EVERY = 9;
const why = (e: unknown): string => (e instanceof Error ? e.message : String(e)).split(/\r?\n/)[0]!.slice(0, 120);

export interface SourceOpts {
  /** Look each backup callout's author up on pump.fun for a fresh follower count. Only worth its requests when MIN_FOLLOWERS is on. */
  needFollowers?: boolean;
  /** How far back the backup reads gmgn's list. Anything older than MAX_CALLOUT_AGE_SECONDS is too late to count anyway. */
  horizonMs?: number;
}

export class LiveSource implements Source {
  health = { ok: true, note: 'starting' };
  readonly mint: string;
  /** Which way the feed and gmgn are read. */
  readonly via: Via = config.proxyUrl ? 'proxied' : 'direct';
  /** None of these states a limit. Each endpoint gets its own lane, so a pause one asks for never holds up the rest. */
  private readonly lanes: Record<LaneName, Lane> = { feed: new Lane(50), gmgn: new Lane(40), overview: new Lane(30), info: new Lane(20) };
  /** Reused connections: a steady browser-like client, not a new handshake per call. One direct, one through the proxy. */
  private readonly http: Record<Via, Impit> = { direct: client('direct'), proxied: client('proxied') };
  private readonly refused: Record<Via, number> = { direct: 0, proxied: 0 };
  /** The last failure logged per endpoint, so a refusal is logged in full once, not every round. */
  private readonly logged = new Map<string, string>();
  private readonly needFollowers: boolean;
  private readonly horizonMs: number;
  private readonly overviews = new Map<string, { at: number; v: { followers: number; banned: boolean } }>();
  /** Why the feed last failed; null while it answers. */
  private feedWhy: string | null = null;
  private reads = 0;
  private coinCache: { at: number; v: CoinInfo | null } | null = null;
  private priceCache: { at: number; v: number | null } | null = null;

  constructor(mint: string, o: SourceOpts = {}) {
    this.mint = mint;
    this.needFollowers = o.needFollowers ?? false;
    this.horizonMs = o.horizonMs ?? 900_000;
  }

  /**
   * One GET. Account lookups never queue behind a pause pump.fun asked for: they fail at once and are asked again
   * next round, so one slow endpoint cannot stall the reading. The feed and gmgn wait their turn.
   */
  async get(lane: LaneName, name: string, url: string, headers: Record<string, string>): Promise<{ status: number; body: any; via: Via }> {
    const l = this.lanes[lane];
    if (lane === 'overview' && l.wait() > 2_000) throw new Error(`${name}: pausing ${Math.ceil(l.wait() / 1000)}s`);
    await l.turn();
    const via: Via = PROXIED.has(lane) ? this.via : 'direct';
    const res = await this.http[via].fetch(url, { headers });
    if (res.headers.get('x-ratelimit-remaining') === '0') l.hold((Number(res.headers.get('x-ratelimit-reset')) || 60) * 1000);
    const raw = await res.text().catch(() => '');
    let body: any = null;
    try { body = JSON.parse(raw); } catch { /* not JSON: a Cloudflare page, or nothing */ }
    const head = raw.slice(0, 200).replace(/\s+/g, ' ');
    const fail = (reason: string): never => {
      // Said in full once per kind of failure: the status and the start of the answer tell a 403 from a rate
      // limit, a Cloudflare page or bad JSON.
      const sig = `${res.status} ${reason}`;
      if (this.logged.get(name) !== sig) {
        this.logged.set(name, sig);
        console.error(`[read] ${name} failed (${via === 'proxied' ? 'through PROXY_URL' : 'direct'}): ${res.status} ${head || '(empty answer)'}`);
      }
      throw new ReadError(name, res.status, head, via, reason);
    };
    // A page where JSON should be is a bot check ("Just a moment..."), whatever status it carries: this address
    // is being turned away. gmgn sends it as a 429, which must not be read as "wait five seconds and ask again".
    const challenged = !res.ok && res.status !== 404 && body === null;
    if ((res.status === 429 || res.status === 503) && !challenged) {
      const s = Number(res.headers.get('retry-after')) || Number(res.headers.get('x-ratelimit-reset')) || 5;
      l.hold(s * 1000);
      fail(`asked to wait ${s}s`);
    }
    if (!res.ok && res.status !== 404) {
      // "Client not allowed", or a challenge page: start a new connection after a pause that grows while it keeps
      // happening (5s, 10s, ... up to a minute), and go back to normal after any success.
      if (res.status === 403 || challenged) {
        this.refused[via] = Math.min(this.refused[via] + 1, 12);
        this.http[via] = client(via);
        l.hold(this.refused[via] * 5_000);
      }
      fail(challenged ? 'a bot-check page: this address is being turned away' : text(body?.message, 80) || 'refused');
    }
    if (res.ok && body === null) fail('not JSON (a challenge page?)');
    this.refused[via] = 0;
    if (this.logged.delete(name)) console.log(`[read] ${name} is answering again`);
    return { status: res.status, body, via };
  }

  /**
   * The feed is ordered by when each callout was first posted, so a new update on an old callout can sit on any
   * page: stopping at the first known callout would miss every repeat callout. So it is read by depth, never
   * "until a known callout". The first read is a deep one.
   */
  async feedPage(page: number): Promise<{ events: Callout[]; more: boolean }> {
    const q = new URLSearchParams({ sortBy: 'LATEST', withThesis: 'true', includeProfile: 'true', updatesLimit: '20', pageSize: '50', page: String(page) });
    const { body } = await this.get('feed', "pump.fun's feed", `${config.pumpFrontendBase}/mint-positions/${this.mint}?${q}`, PUMP);
    if (!Array.isArray(body?.positions)) throw new Error("pump.fun's feed: unexpected answer");
    return { events: body.positions.flatMap((p: any) => parsePosition(p, this.mint)), more: body.hasMore === true && body.positions.length > 0 };
  }
  private async readFeed(): Promise<Callout[]> {
    const out: Callout[] = [];
    const pages = this.reads++ % DEEP_EVERY === 0 ? DEEP_PAGES : FAST_PAGES;
    for (let page = 0; page < pages; page++) {
      const { events, more } = await this.feedPage(page);
      out.push(...events);
      if (!more) break;
    }
    return out;
  }

  /** gmgn: the coin's callouts back to `horizonMs` ago, newest first, a hundred a page. */
  async gmgnList(horizonMs = this.horizonMs, maxPages = 10): Promise<Callout[]> {
    const out: Callout[] = [];
    let cursor = '';
    let oldest = Date.now();
    for (let page = 0; page < maxPages; page++) {
      const q = new URLSearchParams({ from_app: 'gmgn', os: 'web', app_lang: 'en-US', chain: 'sol', token: this.mint, platforms: 'pump', limit: '100' });
      if (cursor) q.set('cursor', cursor);
      const { body } = await this.get('gmgn', 'gmgn', `${config.gmgnBase}/vas/api/v1/callout/token?${q}`, GMGN);
      if (body?.code !== 0 || !Array.isArray(body.data?.list)) throw new Error(`gmgn: ${text(body?.message, 80) || 'unexpected answer'}`);
      for (const it of body.data.list) {
        const c = parseListed(it, this.mint);
        if (c) { out.push(c); oldest = Math.min(oldest, c.createdAt); }
      }
      cursor = typeof body.data.next_cursor === 'string' ? body.data.next_cursor : '';
      if (!cursor || body.data.list.length === 0 || Date.now() - oldest > horizonMs) break;
    }
    return out;
  }
  /** pump.fun's own word on one account: followers, and whether it is banned. null: no such account. */
  async overview(wallet: string): Promise<{ followers: number; banned: boolean } | null> {
    const hit = this.overviews.get(wallet);
    if (hit && Date.now() - hit.at < 60_000) return hit.v;
    const { status, body } = await this.get('overview', "pump.fun's account lookup", `${config.pumpFrontendBase}/users/${wallet}/overview`, PUMP);
    const v = status === 404 ? null : parseOverview(body, wallet);
    if (v) {
      if (this.overviews.size > 5000) this.overviews.clear();
      this.overviews.set(wallet, { at: Date.now(), v });
    }
    return v;
  }
  /** The backup read: gmgn's recent items, each one an event. */
  private async readBackup(): Promise<Callout[]> {
    const listed = await this.gmgnList();
    if (!this.needFollowers) return listed;
    // With MIN_FOLLOWERS on, the count must be pump.fun's own. One whose lookup did not work is left out this
    // round and asked about again on the next, rather than judged on gmgn's stale number.
    const out: Callout[] = [];
    for (const c of listed) {
      try {
        const o = await this.overview(c.wallet);
        out.push(o ? { ...c, followers: o.followers, lowQuality: o.banned } : { ...c, followers: 0 });
      } catch { /* paused or refused: next round */ }
    }
    return out;
  }

  async read(): Promise<Callout[]> {
    // The feed is asked again only once its pause has run out, so a refusal never holds the backup up.
    if (this.feedWhy === null || this.lanes.feed.wait() <= 2_000) {
      try {
        const out = await this.readFeed();
        if (this.feedWhy !== null) console.log("[read] pump.fun's feed is back: reading it directly again");
        this.feedWhy = null;
        this.health = { ok: true, note: 'live' };
        return out;
      } catch (e) {
        if (this.feedWhy === null) console.error(`[read] pump.fun's feed is not answering (${why(e)}): reading callouts through gmgn until it does`);
        this.feedWhy = why(e);
      }
    }
    try {
      const out = await this.readBackup();
      this.health = { ok: true, note: `live through gmgn (${this.feedWhy})`.slice(0, 200) };
      return out;
    } catch (e) {
      this.health = { ok: false, note: `${this.feedWhy}; ${why(e)}`.slice(0, 200) };
      throw new Error(this.health.note);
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
      const { body } = await this.get('info', "pump.fun's SOL price", `${config.pumpFrontendBase}/sol-price`, PUMP);
      const p = Number(body?.solPrice);
      this.priceCache = { at: Date.now(), v: Number.isFinite(p) && p > 0 ? p : this.priceCache?.v ?? null };
    } catch {
      this.priceCache = { at: Date.now() - 45_000, v: this.priceCache?.v ?? null };
    }
    return this.priceCache.v;
  }
}
