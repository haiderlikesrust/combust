// Demo mode: invented callers and a pretend pool, so the site can be looked at without a coin, a key or the
// network. Nothing here reads or sends anything. The pool starts at 10 SOL at $100 a SOL: a $1,000 pool, so the
// first strike is the $50 of the pitch.
import { randomBytes } from 'node:crypto';
import bs58 from 'bs58';
import type { Chain, OnSigned, Outcome } from './chain.ts';
import { LAMPORTS, type Rules } from './config.ts';
import type { Callout, CoinInfo, Source } from './pumpApi.ts';
import { hash, type Store } from './store.ts';

const rand = (a: number, b: number) => a + Math.random() * (b - a);
const pick = <T>(l: readonly T[]): T => l[Math.floor(Math.random() * l.length)]!;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const fakeKey = () => bs58.encode(randomBytes(32));
const fakeSig = () => bs58.encode(randomBytes(64));
const uuid = () => {
  const h = randomBytes(16).toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
};

export const DEMO_MINT = 'ScorchDemoCoin11111111111111111111111111pump';
const SOL_USD = 100;
const DECIMALS = 6;
/** Coins one SOL buys in the demo: a $420k coin at $100 a SOL. */
const COINS_PER_SOL = 238_000;

const NAMES = ['mossy', 'kairo', 'bagwatcher', 'ninetails', 'solgrandma', 'devon.sol', 'tinyfloor', 'okapi', 'quietwhale', 'halfdan', 'pepita', 'rooftop', 'umbra', 'lowcap_lou', 'vesper', 'jun'];
const LINES = [
  'creator fees burning supply every time someone calls it. calling it.',
  'the pool only goes one way: into the fire',
  'struck it. watch the supply drop',
  'still early. every callout here is a buyback',
  'chart looks like a staircase and the burns keep stacking',
  'not selling a coin that eats its own supply',
  'calling it again. two minutes are up',
  'fee pool is fat today, somebody strike it',
  'holders do the marketing and the fees do the burning',
  'burn tracker says 1.9% of supply gone already',
  'added on the dip, calling it out',
  'this is the callout. light it',
];

interface Persona { wallet: string; userId: string; username: string; followers: number; calloutId: string | null }
const personas: Persona[] = NAMES.map((username) => ({ wallet: fakeKey(), userId: uuid(), username, followers: Math.round(rand(3, 4200)), calloutId: null }));

/** A caller posts a callout the first time and an update on it after that, as on pump.fun. */
function post(p: Persona, createdAt: number): Callout {
  const first = p.calloutId === null;
  p.calloutId ??= uuid();
  return {
    key: first ? p.calloutId : `${p.calloutId}/${uuid()}`, calloutId: p.calloutId, kind: first ? 'callout' : 'update',
    wallet: p.wallet, userId: p.userId, username: p.username, avatar: null, text: pick(LINES), likes: Math.round(rand(0, 40)),
    followers: p.followers, createdAt, isDev: false, isGroup: false, lowQuality: false, holder: true,
  };
}

export class DemoSource implements Source {
  health = { ok: true, note: 'demo' };
  private readonly posts: Callout[] = [];
  private nextAt = Date.now() + rand(6_000, 12_000);

  async read(): Promise<Callout[]> {
    const now = Date.now();
    if (now >= this.nextAt) {
      this.posts.push(post(pick(personas), now - rand(500, 4_000)));
      // Mostly spaced out, now and then a burst. Sixteen callers take turns at random, so now and then one calls
      // again inside their own two minutes and is shown cooling down.
      this.nextAt = now + (Math.random() < 0.3 ? rand(10_000, 25_000) : rand(45_000, 100_000));
      if (this.posts.length > 200) this.posts.splice(0, 100);
    }
    return this.posts;
  }
  async coin(): Promise<CoinInfo> {
    return { name: 'Scorch', symbol: 'SCORCH', image: null, marketCapUsd: 420_000 + Math.sin(Date.now() / 60_000) * 9_000, graduated: false };
  }
  async solUsd() { return SOL_USD; }
}

export class DemoChain implements Chain {
  readonly canSign = true;
  readonly wallet = fakeKey();
  private waiting: bigint;
  private sol = BigInt(Math.round(0.05 * LAMPORTS));
  private supplyNow: bigint;
  private last = Date.now();
  private readonly buys = new Map<string, bigint>();

  constructor(waitingSol: number, burned: bigint) {
    this.waiting = BigInt(Math.round(waitingSol * LAMPORTS));
    this.supplyNow = 1_000_000_000n * 10n ** BigInt(DECIMALS) - burned;
  }
  /** Trading never stops in the demo: fees come in about as fast as strikes spend them, so the pool stays near $1,000. */
  private accrue() {
    const now = Date.now();
    this.waiting += BigInt(Math.round(((now - this.last) / 1000) * rand(0.006, 0.01) * LAMPORTS));
    this.last = now;
  }
  async unclaimed() { this.accrue(); return this.waiting; }
  async balance() { return this.sol; }
  async supply() { return { amount: this.supplyNow, decimals: DECIMALS }; }
  async holds() { return true; }
  private async land(onSigned: OnSigned, then: (sig: string) => void): Promise<Outcome> {
    const sig = fakeSig();
    onSigned(sig, 0);
    await sleep(rand(900, 1_800));
    then(sig);
    return 'confirmed';
  }
  async claim(onSigned: OnSigned) {
    this.accrue();
    if (this.waiting === 0n) return null;
    return this.land(onSigned, () => { this.sol += this.waiting; this.waiting = 0n; });
  }
  async claimed() { return 0n; }
  async buy(lamports: bigint, onSigned: OnSigned) {
    return this.land(onSigned, (sig) => {
      this.sol -= lamports;
      this.buys.set(sig, (coinsFor(lamports) * BigInt(Math.round(rand(985, 1000)))) / 1000n);
    });
  }
  async bought(sig: string) { return this.buys.get(sig) ?? 0n; }
  async burn(amount: bigint, onSigned: OnSigned) {
    return this.land(onSigned, () => { this.supplyNow -= amount; });
  }
  async resolve(): Promise<Outcome> { return 'confirmed'; }
  async quote(lamports: bigint) { return coinsFor(lamports); }
}
const coinsFor = (lamports: bigint): bigint => (lamports * BigInt(COINS_PER_SOL) * 10n ** BigInt(DECIMALS)) / BigInt(LAMPORTS);

/**
 * A few hours of history, so the site opens on a ledger rather than an empty page. Returns the pool the demo
 * should start from and how much the invented strikes burned.
 */
export function seedDemo(store: Store, now: number, rules: Rules): { waitingSol: number; burned: bigint } {
  let pool = 14.6;
  let burned = 0n;
  let t = now - 3.2 * 3_600_000;
  const startedAt = t - 60_000;
  store.set('started_at', String(startedAt));
  const end = now - 150_000;
  const lastBy = new Map<string, number>();
  let prev: Persona | null = null;
  let hot = 0;
  while (t < end) {
    // After a short gap it is sometimes the same caller again, too soon.
    const p: Persona = prev && t - (lastBy.get(prev.wallet) ?? 0) < 90_000 && Math.random() < 0.4 ? prev : pick(personas);
    prev = p;
    const c = post(p, t);
    const id = hash(c.key);
    const row = { id, kind: c.kind, wallet: c.wallet, user_hash: hash(c.userId), created_at: t, seen_at: t + 4_000, username: c.username, avatar: null, text: c.text, likes: c.likes, followers: c.followers, api_at: now };
    if (rules.cooldownSeconds > 0 && hot > 0 && t < hot + rules.cooldownSeconds * 1000) {
      store.addCallout({ ...row, status: 'missed', reason: 'cooldown' });
    } else if (t < (lastBy.get(p.wallet) ?? 0) + rules.callerCooldownSeconds * 1000) {
      store.addCallout({ ...row, status: 'missed', reason: 'caller-cooldown' });
    } else {
      const spend = pool * 0.05;
      const lamports = BigInt(Math.round(spend * LAMPORTS));
      const tokens = (coinsFor(lamports) * BigInt(Math.round(rand(985, 1000)))) / 1000n;
      store.addCallout({ ...row, status: 'struck', reason: null });
      const sid = store.addStrike(id, c.wallet, t + 4_000);
      store.setStrike(sid, { status: 'done', pool: String(BigInt(Math.round(pool * LAMPORTS))), sol_in: String(lamports), tokens: String(tokens), sol_usd: SOL_USD, claim_sig: fakeSig(), buy_sig: fakeSig(), burn_sig: fakeSig(), claimed: 1, done_at: t + 9_000 });
      hot = t;
      lastBy.set(p.wallet, t);
      pool -= spend;
      burned += tokens;
    }
    const gap = Math.random() < 0.3 ? rand(20_000, 90_000) : rand(240_000, 1_100_000);
    pool += (gap / 60_000) * rand(0.02, 0.05);
    t += gap;
  }
  // Open on the $1,000 pool of the pitch.
  return { waitingSol: 10, burned };
}
