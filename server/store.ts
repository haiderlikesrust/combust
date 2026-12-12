// SQLite ledger: every callout seen and every strike made. Ids from pump.fun's API are stored hashed, so the ledger
// survives the daily purge of API data (pump.fun asks that it is not kept past 24 hours) without keeping the data.
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

/** Why a callout did not strike. */
export type Miss = 'cooldown' | 'caller-cooldown' | 'too-late' | 'before-start' | 'low-quality' | 'low-followers' | 'excluded' | 'not-holder' | 'pool-low';
export interface CalloutRow {
  id: string; kind: 'callout' | 'update'; wallet: string; user_hash: string;
  created_at: number; seen_at: number;
  /** `struck`: it set off a strike. `missed`: it did not, and `reason` says why. */
  status: 'struck' | 'missed'; reason: Miss | null; strike_id: number | null;
  username: string | null; avatar: string | null; text: string | null; likes: number | null; followers: number | null;
  api_at: number | null;
}
/**
 * queued -> claiming -> buying -> bought -> burning -> done. `simulated`: a dry run worked it out and sent nothing.
 * `failed`: given up on; `error` says why.
 */
export type StrikeStatus = 'queued' | 'claiming' | 'buying' | 'bought' | 'burning' | 'done' | 'failed' | 'simulated';
export interface Strike {
  id: number; callout: string; wallet: string; at: number; status: StrikeStatus;
  /** Lamports in the pool when the strike was sized, and the slice of it this strike spends. */
  pool: string | null; sol_in: string | null;
  /** Coins bought, in base units. They are what is burned. */
  tokens: string | null;
  sol_usd: number | null;
  claim_sig: string | null; buy_sig: string | null; burn_sig: string | null; last_valid: number;
  /** 1 once this strike's claim has been tried, so it is not tried again. */
  claimed: number; attempts: number; next_try: number; error: string | null; done_at: number | null;
}

export const hash = (s: string): string => createHash('sha256').update(s).digest('hex').slice(0, 32);

export class Store {
  readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path, { timeout: 5000 });
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS callouts (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, wallet TEXT NOT NULL, user_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL, seen_at INTEGER NOT NULL, status TEXT NOT NULL, reason TEXT, strike_id INTEGER,
        username TEXT, avatar TEXT, text TEXT, likes INTEGER, followers INTEGER, api_at INTEGER);
      CREATE INDEX IF NOT EXISTS ix_created ON callouts(created_at);
      CREATE INDEX IF NOT EXISTS ix_wallet ON callouts(wallet, status, created_at);
      CREATE INDEX IF NOT EXISTS ix_user ON callouts(user_hash, status, created_at);
      CREATE TABLE IF NOT EXISTS strikes (
        id INTEGER PRIMARY KEY AUTOINCREMENT, callout TEXT NOT NULL, wallet TEXT NOT NULL, at INTEGER NOT NULL,
        status TEXT NOT NULL, pool TEXT, sol_in TEXT, tokens TEXT, sol_usd REAL,
        claim_sig TEXT, buy_sig TEXT, burn_sig TEXT, last_valid INTEGER NOT NULL DEFAULT 0,
        claimed INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0, next_try INTEGER NOT NULL DEFAULT 0,
        error TEXT, done_at INTEGER);
      CREATE INDEX IF NOT EXISTS ix_strike_status ON strikes(status, id);
    `);
  }
  close(): void { this.db.close(); }

  get(k: string): string | null {
    return (this.db.prepare('SELECT v FROM meta WHERE k = ?').get(k) as { v: string } | undefined)?.v ?? null;
  }
  set(k: string, v: string): void {
    this.db.prepare('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, v);
  }
  /** Runs `fn` as one write: all of it lands, or none. */
  tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  // ------------------------------------------------------------------ callouts
  known(id: string): boolean {
    return this.db.prepare('SELECT 1 FROM callouts WHERE id = ?').get(id) !== undefined;
  }
  addCallout(c: Omit<CalloutRow, 'strike_id'>): void {
    this.db.prepare(`INSERT OR IGNORE INTO callouts (id, kind, wallet, user_hash, created_at, seen_at, status, reason, username, avatar, text, likes, followers, api_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(c.id, c.kind, c.wallet, c.user_hash, c.created_at, c.seen_at, c.status, c.reason, c.username, c.avatar, c.text, c.likes, c.followers, c.api_at);
  }
  /** When this wallet or account last struck (the time its callout was posted); 0 if never. */
  lastStrikeBy(wallet: string, userHash: string): number {
    const r = this.db.prepare("SELECT MAX(created_at) AS t FROM callouts WHERE status = 'struck' AND (wallet = ? OR user_hash = ?)").get(wallet, userHash) as { t: number | null };
    return r.t ?? 0;
  }
  /** Callers whose latest strike was posted after `since`, newest first: the ones still cooling down. */
  cooling(since: number, limit: number): { wallet: string; username: string | null; at: number }[] {
    return this.db.prepare("SELECT wallet, username, MAX(created_at) AS at FROM callouts WHERE status = 'struck' AND created_at > ? GROUP BY wallet ORDER BY at DESC LIMIT ?")
      .all(since, limit) as unknown as { wallet: string; username: string | null; at: number }[];
  }
  /** The latest callouts. Those posted before Scorch was first switched on are the baseline, not news, and are left out. */
  recentCallouts(limit: number): CalloutRow[] {
    return this.db.prepare("SELECT * FROM callouts WHERE reason IS NULL OR reason != 'before-start' ORDER BY created_at DESC LIMIT ?").all(limit) as unknown as CalloutRow[];
  }
  /** Callouts seen since Scorch was switched on, and how many of them struck. */
  counts(): { callouts: number; struck: number } {
    const r = this.db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(status = 'struck'), 0) AS s FROM callouts WHERE reason IS NULL OR reason != 'before-start'").get() as { n: number; s: number };
    return { callouts: r.n, struck: r.s };
  }
  /** Why one callout did not strike; null when it did, or was never seen. */
  reasonOf(id: string): Miss | null {
    return (this.db.prepare('SELECT reason FROM callouts WHERE id = ?').get(id) as { reason: Miss | null } | undefined)?.reason ?? null;
  }
  /** Blanks what came from pump.fun's API once it is older than `before`. Wallets, times and amounts stay: that is the ledger. */
  purge(before: number): number {
    return Number(this.db.prepare(`UPDATE callouts SET username = NULL, avatar = NULL, text = NULL, likes = NULL, followers = NULL, api_at = NULL
      WHERE api_at IS NOT NULL AND api_at < ?`).run(before).changes);
  }

  // ------------------------------------------------------------------ strikes
  addStrike(calloutId: string, wallet: string, at: number): number {
    const id = Number(this.db.prepare("INSERT INTO strikes (callout, wallet, at, status) VALUES (?, ?, ?, 'queued')").run(calloutId, wallet, at).lastInsertRowid);
    this.db.prepare('UPDATE callouts SET strike_id = ? WHERE id = ?').run(id, calloutId);
    return id;
  }
  /** The oldest strike still in progress. Strikes are worked one at a time, in order. */
  openStrike(): Strike | null {
    return (this.db.prepare("SELECT * FROM strikes WHERE status IN ('queued', 'claiming', 'buying', 'bought', 'burning') ORDER BY id LIMIT 1").get() as unknown as Strike | undefined) ?? null;
  }
  strike(id: number): Strike | null {
    return (this.db.prepare('SELECT * FROM strikes WHERE id = ?').get(id) as unknown as Strike | undefined) ?? null;
  }
  setStrike(id: number, f: Partial<Omit<Strike, 'id'>>): void {
    const keys = Object.keys(f) as (keyof typeof f)[];
    if (keys.length === 0) return;
    this.db.prepare(`UPDATE strikes SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => f[k] ?? null), id);
  }
  recentStrikes(limit: number): Strike[] {
    return this.db.prepare('SELECT * FROM strikes ORDER BY id DESC LIMIT ?').all(limit) as unknown as Strike[];
  }
  /** Everything burned so far. `status` is `done` for real burns, `simulated` for a dry run's. */
  totals(status: 'done' | 'simulated'): { strikes: number; sol: bigint; tokens: bigint; usd: number } {
    let sol = 0n, tokens = 0n, usd = 0, strikes = 0;
    for (const s of this.db.prepare('SELECT sol_in, tokens, sol_usd FROM strikes WHERE status = ?').all(status) as { sol_in: string | null; tokens: string | null; sol_usd: number | null }[]) {
      strikes++;
      sol += BigInt(s.sol_in ?? '0');
      tokens += BigInt(s.tokens ?? '0');
      usd += (Number(s.sol_in ?? '0') / 1e9) * (s.sol_usd ?? 0);
    }
    return { strikes, sol, tokens, usd };
  }
  failedStrikes(): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM strikes WHERE status = 'failed'").get() as { n: number }).n;
  }
}
