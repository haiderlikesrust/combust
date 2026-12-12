// The whole mechanism.
//
//   poll():  reads the coin's callouts and judges each new one. Every one that qualifies is a strike. Its caller
//            then cools down: no callout of theirs strikes for CALLER_COOLDOWN_SECONDS, counted from when the
//            striking callout was posted. COOLDOWN_SECONDS, off by default, makes everyone wait instead.
//   work():  carries the oldest open strike one step forward: claim the creator fees, buy the coin with a slice of
//            the pool, burn what the buy brought in. Every signature is on disk before it is sent, so a restart
//            picks up exactly where it stopped and nothing is ever bought or burned twice.
//
// The pool is the creator fees still waiting on pump.fun plus the fee wallet's SOL above its reserve. Each strike
// spends BURN_PCT of whatever the pool holds at that moment.
import type { Chain, Outcome } from './chain.ts';
import { LAMPORTS, type Mode, type Rules } from './config.ts';
import { eventId, type Callout, type CoinInfo, type Source } from './pumpApi.ts';
import { hash, type Miss, type Store, type Strike } from './store.ts';

export interface EngineOpts {
  store: Store; source: Source; chain: Chain; rules: Rules; mode: Mode;
  mint: string;
  /** SOL the wallet keeps for network fees; never part of the pool. */
  reserveSol: number;
  /** Fees are claimed once this much SOL is waiting. */
  minClaimSol: number;
  site: { name: string; x: string };
  now?: () => number;
}

/** A buy is given up on after this many tries. Nothing has been spent at that point. */
const MAX_BUY_TRIES = 5;
/** A burn is retried far longer: the coins are already bought and must not be left in the wallet. */
const MAX_BURN_TRIES = 30;
const DAY = 86_400_000;
const lamports = (sol: number): bigint => BigInt(Math.round(sol * LAMPORTS));
const sol = (l: bigint | string | null): number => (l === null ? 0 : Number(l) / LAMPORTS);
const message = (e: unknown): string => (e instanceof Error ? e.message : String(e)).split(/\r?\n/)[0]!.slice(0, 200);

export class Engine {
  /** Callouts posted before the first ever start never count: switching Scorch on does not strike on old posts. */
  readonly startedAt: number;
  private readonly o: EngineOpts;
  private readonly reserve: bigint;
  private readonly minBuy: bigint;
  private poolRead: { unclaimed: bigint; wallet: bigint; at: number } | null = null;
  private chainNote = 'starting';
  private chainOk = true;
  private coin: CoinInfo | null = null;
  private solUsd: number | null = null;
  private supply: { amount: bigint; decimals: number } | null = null;
  private lastPurge = 0;

  constructor(o: EngineOpts) {
    this.o = o;
    this.reserve = lamports(o.reserveSol);
    this.minBuy = lamports(o.rules.minBuySol);
    const saved = o.store.get('started_at');
    if (!saved) o.store.set('started_at', String(this.now()));
    this.startedAt = Number(saved ?? o.store.get('started_at'));
  }
  private now(): number { return (this.o.now ?? Date.now)(); }

  /**
   * The pool, from one read of the chain: fees waiting on pump.fun plus the wallet's SOL, less the reserve the
   * wallet keeps for network fees. A wallet holding less than its reserve is topped up from the fees first, so
   * that part of them is not pool.
   */
  poolOf(r: { unclaimed: bigint; wallet: bigint }): bigint {
    const total = r.unclaimed + r.wallet;
    return total > this.reserve ? total - this.reserve : 0n;
  }
  /** What one strike spends from a pool of this size. */
  slice(pool: bigint): bigint {
    return (pool * BigInt(Math.round(this.o.rules.burnPct * 100))) / 10_000n;
  }
  /** When the cooldown that holds everyone (COOLDOWN_SECONDS) ends: 0 when there is none running. */
  hotUntil(): number {
    const from = Number(this.o.store.get('hot_from') ?? 0);
    const until = from + this.o.rules.cooldownSeconds * 1000;
    return from > 0 && until > this.now() ? until : 0;
  }

  // ------------------------------------------------------------------ reading the chain for the site
  /** Refreshes what the site shows: the pool, the coin's name and picture, the SOL price, the supply. */
  async refresh(): Promise<void> {
    const { chain, source } = this.o;
    try {
      const [unclaimed, wallet] = await Promise.all([chain.unclaimed(), chain.balance()]);
      this.poolRead = { unclaimed, wallet, at: this.now() };
      this.supply = await chain.supply();
      this.chainOk = true;
      this.chainNote = 'live';
    } catch (e) {
      this.chainOk = false;
      this.chainNote = message(e);
    }
    this.coin = (await source.coin().catch(() => null)) ?? this.coin;
    this.solUsd = (await source.solUsd().catch(() => null)) ?? this.solUsd;
    if (this.now() - this.lastPurge > 600_000) {
      this.lastPurge = this.now();
      // pump.fun asks that API data is not kept past 24 hours.
      this.o.store.purge(this.now() - 23.5 * 3_600_000);
    }
  }

  // ------------------------------------------------------------------ callouts
  /** Reads the feed and judges every callout not seen before, oldest first. Returns how many struck. */
  async poll(): Promise<number> {
    const { store, source } = this.o;
    const all = await source.read();
    const fresh = all.filter((c) => !store.known(hash(eventId(c.key)))).sort((a, b) => a.createdAt - b.createdAt);
    let struck = 0;
    for (const c of fresh) {
      // pump.fun's feed lists holders only. gmgn, the backup, lists everyone, so for its callouts the balance is read
      // from the chain, and only for ones recent enough to count at all. If that read fails, the callout is left
      // for the next round rather than recorded on a guess.
      let holds = c.holder;
      if (!holds && this.recent(c)) {
        try { holds = await this.o.chain.holds(c.wallet); } catch { continue; }
      }
      if (this.judge(c, holds)) struck++;
    }
    return struck;
  }

  /** Posted after Scorch was switched on, and seen soon enough: the two checks that need nothing looked up. */
  private recent(c: Callout): boolean {
    return c.createdAt >= this.startedAt && this.now() - c.createdAt <= this.o.rules.maxAgeSeconds * 1000;
  }

  /** Records one new callout. True when it struck. `holds`: the caller holds the coin. */
  judge(c: Callout, holds = true): boolean {
    const { store, rules } = this.o;
    const now = this.now();
    const id = hash(eventId(c.key));
    const userHash = hash(c.userId);
    // A timestamp ahead of this server's clock must not hold a cooldown open past its two minutes.
    const posted = Math.min(c.createdAt, now);
    const hotFrom = Number(store.get('hot_from') ?? 0);

    let reason: Miss | null = null;
    if (c.createdAt < this.startedAt) reason = 'before-start';
    else if (now - c.createdAt > rules.maxAgeSeconds * 1000) reason = 'too-late';
    else if (rules.excludeWallets.has(c.wallet)) reason = 'excluded';
    else if (rules.rejectLowQuality && c.lowQuality) reason = 'low-quality';
    else if (rules.minFollowers > 0 && (c.followers ?? 0) < rules.minFollowers) reason = 'low-followers';
    else if (!holds) reason = 'not-holder';
    else if (rules.cooldownSeconds > 0 && hotFrom > 0 && posted < hotFrom + rules.cooldownSeconds * 1000) reason = 'cooldown';
    else if (rules.callerCooldownSeconds > 0 && posted < store.lastStrikeBy(c.wallet, userHash) + rules.callerCooldownSeconds * 1000) reason = 'caller-cooldown';
    else if (this.poolRead && now - this.poolRead.at < 120_000 && this.slice(this.poolOf(this.poolRead)) < this.minBuy) reason = 'pool-low';

    return store.tx(() => {
      if (store.known(id)) return false;
      store.addCallout({
        id, kind: c.kind, wallet: c.wallet, user_hash: userHash, created_at: posted, seen_at: now,
        status: reason ? 'missed' : 'struck', reason,
        username: c.username || null, avatar: c.avatar, text: c.text || null, likes: c.likes, followers: c.followers, api_at: now,
      });
      if (!reason) {
        store.addStrike(id, c.wallet, now);
        store.set('hot_from', String(posted));
        console.log(`[strike] ${c.username || c.wallet.slice(0, 6)} called it out`);
      }
      return !reason;
    });
  }

  // ------------------------------------------------------------------ strikes
  /** Carries the oldest open strike one step forward. */
  async work(): Promise<void> {
    const { store, chain } = this.o;
    const s = store.openStrike();
    if (!s || s.next_try > this.now()) return;
    try {
      if (!chain.canSign) return await this.simulate(s);
      switch (s.status) {
        case 'queued': return await this.begin(s);
        case 'claiming': return await this.settleClaim(s, await chain.resolve(s.claim_sig!, s.last_valid));
        case 'buying': return await this.settleBuy(s, await chain.resolve(s.buy_sig!, s.last_valid));
        case 'bought': return await this.startBurn(s);
        case 'burning': return await this.settleBurn(s, await chain.resolve(s.burn_sig!, s.last_valid));
      }
    } catch (e) {
      this.stumble(s.id, e);
    }
  }

  /**
   * Something threw. A strike with a signature in flight just waits and asks again: only the chain can say what
   * happened to it. One with nothing in flight counts the try, and is given up on after enough of them.
   */
  private stumble(id: number, e: unknown): void {
    const { store } = this.o;
    const s = store.strike(id);
    if (!s) return;
    const why = message(e);
    console.error(`[strike ${id}] ${s.status}: ${why}`);
    const waiting = s.status === 'claiming' || s.status === 'buying' || s.status === 'burning';
    const attempts = waiting ? s.attempts : s.attempts + 1;
    const max = s.status === 'bought' ? MAX_BURN_TRIES : MAX_BUY_TRIES;
    if (!waiting && attempts >= max) {
      const left = s.status === 'bought' ? `the burn kept failing; ${s.tokens} coins (base units) are still in the wallet: ${why}` : why;
      store.setStrike(id, { status: 'failed', attempts, error: left, done_at: this.now() });
      return;
    }
    store.setStrike(id, { attempts, error: why, next_try: this.now() + Math.min(60_000, 5_000 * Math.max(1, attempts)) });
  }
  private fail(id: number, why: string): void {
    console.error(`[strike ${id}] failed: ${why}`);
    this.o.store.setStrike(id, { status: 'failed', error: why, done_at: this.now() });
  }

  /** A dry run: works the strike out against the real pool and a real quote, and sends nothing. */
  private async simulate(s: Strike): Promise<void> {
    const { store, chain, source } = this.o;
    const [unclaimed, wallet] = await Promise.all([chain.unclaimed(), chain.balance()]);
    const pool = this.poolOf({ unclaimed, wallet });
    const spend = this.slice(pool);
    if (spend < this.minBuy) return this.fail(s.id, 'the pool is too small for a buyback');
    const tokens = await chain.quote(spend);
    const usd = (await source.solUsd().catch(() => null)) ?? this.solUsd;
    store.setStrike(s.id, { status: 'simulated', pool: String(pool), sol_in: String(spend), tokens: tokens === null ? null : String(tokens), sol_usd: usd, done_at: this.now() });
  }

  /** Step 1: bring the waiting fees into the wallet, once per strike. Then size the buy and send it. */
  private async begin(s: Strike): Promise<void> {
    const { store, chain } = this.o;
    if (!s.claimed) {
      try {
        const waiting = await chain.unclaimed();
        if (waiting >= lamports(this.o.minClaimSol)) {
          const out = await chain.claim((sig, lv) => store.setStrike(s.id, { status: 'claiming', claim_sig: sig, last_valid: lv, claimed: 1 }));
          if (out === 'pending') return; // the next round settles it
          if (out !== null) return await this.settleClaim(store.strike(s.id)!, out);
        }
      } catch (e) {
        // A claim that cannot be built is tried twice more, then the strike goes on with what the wallet holds.
        if (store.strike(s.id)?.status === 'claiming' || s.attempts < 2) throw e;
        console.error(`[strike ${s.id}] going on without a claim: ${message(e)}`);
      }
      store.setStrike(s.id, { claimed: 1 });
    }
    await this.startBuy(s.id);
  }
  /** Confirmed or not, the strike goes on with whatever is in the wallet now. */
  private async settleClaim(s: Strike, out: Outcome): Promise<void> {
    if (out === 'pending') return;
    if (out !== 'confirmed') console.error(`[strike ${s.id}] claim ${out}`);
    this.o.store.setStrike(s.id, { status: 'queued', claimed: 1 });
    await this.startBuy(s.id);
  }

  /** Step 2: spend BURN_PCT of the pool on the coin. */
  private async startBuy(id: number): Promise<void> {
    const { store, chain, source } = this.o;
    const [unclaimed, wallet] = await Promise.all([chain.unclaimed(), chain.balance()]);
    const free = wallet > this.reserve ? wallet - this.reserve : 0n;
    const pool = unclaimed + free;
    // Only SOL already in the wallet can be spent; fees still on pump.fun count toward the pool but not the buy.
    let spend = this.slice(pool);
    if (spend > free) spend = free;
    if (spend < this.minBuy) return this.fail(id, 'the pool is too small for a buyback');
    const usd = (await source.solUsd().catch(() => null)) ?? this.solUsd;
    store.setStrike(id, { pool: String(pool), sol_in: String(spend), sol_usd: usd });
    const out = await chain.buy(spend, (sig, lv) => store.setStrike(id, { status: 'buying', buy_sig: sig, last_valid: lv }));
    if (out !== 'pending') await this.settleBuy(store.strike(id)!, out);
  }
  private async settleBuy(s: Strike, out: Outcome): Promise<void> {
    const { store, chain } = this.o;
    if (out === 'pending') return;
    if (out === 'confirmed') {
      const tokens = await chain.bought(s.buy_sig!); // throws until indexed; the strike stays `buying` until then
      if (tokens <= 0n) return this.fail(s.id, 'the buy confirmed but brought in no coins');
      store.setStrike(s.id, { status: 'bought', tokens: String(tokens), attempts: 0, next_try: 0, error: null });
      return this.startBurn(store.strike(s.id)!);
    }
    // Failed or expired: nothing was spent. Try the buy again, a few times.
    const attempts = s.attempts + 1;
    if (attempts >= MAX_BUY_TRIES) return this.fail(s.id, `the buy ${out} ${attempts} times`);
    store.setStrike(s.id, { status: 'queued', buy_sig: null, attempts, error: `buy ${out}`, next_try: this.now() + 3_000 });
  }

  /** Step 3: burn exactly what the buy brought in. */
  private async startBurn(s: Strike): Promise<void> {
    const { store, chain } = this.o;
    const out = await chain.burn(BigInt(s.tokens!), (sig, lv) => store.setStrike(s.id, { status: 'burning', burn_sig: sig, last_valid: lv }));
    if (out !== 'pending') await this.settleBurn(store.strike(s.id)!, out);
  }
  private async settleBurn(s: Strike, out: Outcome): Promise<void> {
    const { store } = this.o;
    if (out === 'pending') return;
    if (out === 'confirmed') {
      store.setStrike(s.id, { status: 'done', done_at: this.now(), error: null });
      console.log(`[strike ${s.id}] burned ${s.tokens} for ${sol(s.sol_in)} SOL`);
      return;
    }
    // The coins are still in the wallet. Go back to `bought` and burn them again.
    const attempts = s.attempts + 1;
    if (attempts >= MAX_BURN_TRIES) return this.fail(s.id, `the burn ${out} ${attempts} times; ${s.tokens} coins (base units) are still in the wallet`);
    store.setStrike(s.id, { status: 'bought', burn_sig: null, attempts, error: `burn ${out}`, next_try: this.now() + 3_000 });
  }

  // ------------------------------------------------------------------ the site
  /** Everything the site shows. Nothing here is secret. */
  view() {
    const { store, rules, mode, mint, site, chain, source } = this.o;
    const now = this.now();
    const decimals = this.supply?.decimals ?? 6;
    const ui = (t: bigint | string | null): number => (t === null ? 0 : Number(t) / 10 ** decimals);
    const usd = (l: bigint | string | null, price = this.solUsd): number | null => (price === null ? null : sol(l) * price);
    const pool = this.poolRead ? this.poolOf(this.poolRead) : null;
    const next = pool === null ? null : this.slice(pool);
    const t = store.totals(mode === 'dry-run' ? 'simulated' : 'done');
    // Real burns have already left the supply; a dry run's have not.
    const supplyBefore = (this.supply?.amount ?? 0n) + (mode === 'dry-run' ? 0n : t.tokens);
    const names = new Map<string, { username: string | null; avatar: string | null }>();
    const callouts = store.recentCallouts(60);
    for (const c of callouts) names.set(c.id, { username: c.username, avatar: c.avatar });
    return {
      site, mode, now,
      coin: {
        mint, name: this.coin?.name ?? null, symbol: this.coin?.symbol ?? null, image: this.coin?.image ?? null,
        marketCapUsd: this.coin?.marketCapUsd ?? null, url: mode === 'demo' ? null : `https://pump.fun/coin/${mint}`,
      },
      wallet: chain.wallet,
      rules: { burnPct: rules.burnPct, cooldownSeconds: rules.cooldownSeconds, callerCooldownSeconds: rules.callerCooldownSeconds, minFollowers: rules.minFollowers, minBuySol: rules.minBuySol },
      pool: pool === null || !this.poolRead ? null : {
        sol: sol(pool), usd: usd(pool), waitingSol: sol(this.poolRead.unclaimed),
        walletSol: sol(this.poolRead.wallet > this.reserve ? this.poolRead.wallet - this.reserve : 0n), at: this.poolRead.at,
        // How much of the waiting fees goes to refill the wallet's reserve before anything can be spent.
        heldBackSol: sol(this.poolRead.wallet < this.reserve ? (this.reserve - this.poolRead.wallet < this.poolRead.unclaimed ? this.reserve - this.poolRead.wallet : this.poolRead.unclaimed) : 0n),
      },
      // 'feed': pump.fun's own feed, with repeat callouts. 'backup': gmgn, which lists each wallet's first callout only.
      reading: source.health.note.startsWith('live through gmgn') ? 'backup' as const : 'feed' as const,
      next: next === null ? null : { sol: sol(next), usd: usd(next), enough: next >= this.minBuy },
      hotUntil: this.hotUntil(),
      // Who struck in the last CALLER_COOLDOWN_SECONDS, and when a callout of theirs can strike again.
      cooling: rules.callerCooldownSeconds <= 0 ? [] : store.cooling(now - rules.callerCooldownSeconds * 1000, 12)
        .map((c) => ({ wallet: c.wallet, username: c.username, until: c.at + rules.callerCooldownSeconds * 1000 })),
      solUsd: this.solUsd,
      totals: {
        strikes: t.strikes, sol: sol(t.sol), usd: t.usd, tokens: ui(t.tokens),
        // Of the supply as it was before these burns.
        pctOfSupply: supplyBefore > 0n ? (Number(t.tokens) / Number(supplyBefore)) * 100 : 0,
        callouts: store.counts().callouts,
      },
      strikes: store.recentStrikes(40).map((s) => ({
        id: s.id, at: s.at, doneAt: s.done_at, status: s.status,
        sol: sol(s.sol_in), usd: usd(s.sol_in, s.sol_usd ?? this.solUsd), poolSol: sol(s.pool), tokens: ui(s.tokens),
        wallet: s.wallet, username: names.get(s.callout)?.username ?? null, avatar: names.get(s.callout)?.avatar ?? null,
        buySig: s.buy_sig, burnSig: s.burn_sig,
        error: s.status === 'failed' ? s.error : null,
      })),
      callouts: callouts.map((c) => ({
        id: c.id, at: c.created_at, kind: c.kind, wallet: c.wallet, username: c.username, avatar: c.avatar, text: c.text,
        likes: c.likes, followers: c.followers, status: c.status, reason: c.reason, strikeId: c.strike_id,
        // Kept for a day, like everything else read from pump.fun.
        fresh: now - c.created_at < DAY,
      })),
      health: {
        feed: source.health,
        chain: { ok: this.chainOk, note: this.chainNote },
        failedStrikes: store.failedStrikes(),
      },
    };
  }
}
export type View = ReturnType<Engine['view']>;
