// The behaviour, as tests: what strikes, what does not, how much a strike spends, and that a restart mid-strike
// never buys or burns twice. The parser is fed a trimmed real answer from pump.fun's feed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Chain, OnSigned, Outcome } from '../server/chain.ts';
import { LAMPORTS, rules as defaults, type Rules } from '../server/config.ts';
import { Engine } from '../server/engine.ts';
import { eventId, parsePosition, type Callout, type Source } from '../server/pumpApi.ts';
import { Store, hash } from '../server/store.ts';

const SOL = (n: number) => BigInt(Math.round(n * LAMPORTS));
const MINT = 'FsptCEtQKEefuPXt78Pe7L2xXLdeB2YuCeiJxWh3pump';
const T0 = 1_800_000_000_000;

class FakeSource implements Source {
  health = { ok: true, note: 'test' };
  posts: Callout[] = [];
  async read() { return this.posts; }
  async coin() { return { name: 'Test', symbol: 'TEST', image: null, marketCapUsd: 100_000, graduated: false }; }
  async solUsd() { return 100; }
}

/** A chain that does what it is told. Outcomes default to `confirmed`; queue others per step. */
class FakeChain implements Chain {
  canSign = true;
  wallet = 'FeeWa11et1111111111111111111111111111111111';
  waiting = 0n;
  sol = SOL(0.02);
  supplyNow = 1_000_000_000_000_000n;
  /** Coins one lamport buys. */
  rate = 250n;
  calls: string[] = [];
  next: Record<'claim' | 'buy' | 'burn', Outcome[]> = { claim: [], buy: [], burn: [] };
  /** What `resolve` answers for a signature left pending. */
  verdict = new Map<string, Outcome>();
  private n = 0;
  private readonly landed = new Map<string, () => void>();
  private readonly tokens = new Map<string, bigint>();

  private run(kind: 'claim' | 'buy' | 'burn', onSigned: OnSigned, apply: (sig: string) => void): Outcome {
    const sig = `${kind}-${++this.n}`;
    this.calls.push(sig);
    onSigned(sig, 1000);
    const out = this.next[kind].shift() ?? 'confirmed';
    if (out === 'confirmed') apply(sig);
    else if (out === 'pending') this.landed.set(sig, () => apply(sig));
    return out;
  }
  async unclaimed() { return this.waiting; }
  async balance() { return this.sol; }
  async supply() { return { amount: this.supplyNow, decimals: 6 }; }
  /** Wallets that hold the coin, for callouts the backup lists. A wallet in `down` makes the read fail. */
  holders = new Set<string>();
  down = new Set<string>();
  async holds(w: string) { if (this.down.has(w)) throw new Error('rpc down'); this.calls.push(`holds-${w.slice(0, 10)}`); return this.holders.has(w); }
  async claim(onSigned: OnSigned) {
    if (this.waiting === 0n) return null;
    return this.run('claim', onSigned, () => { this.sol += this.waiting; this.waiting = 0n; });
  }
  async claimed() { return 0n; }
  async buy(lamports: bigint, onSigned: OnSigned) {
    return this.run('buy', onSigned, (sig) => { this.sol -= lamports; this.tokens.set(sig, lamports * this.rate); });
  }
  async bought(sig: string) { return this.tokens.get(sig) ?? 0n; }
  async burn(amount: bigint, onSigned: OnSigned) {
    return this.run('burn', onSigned, () => { this.supplyNow -= amount; });
  }
  async resolve(sig: string): Promise<Outcome> {
    const out = this.verdict.get(sig) ?? 'pending';
    if (out === 'confirmed') { this.landed.get(sig)?.(); this.landed.delete(sig); }
    return out;
  }
  async quote(lamports: bigint) { return lamports * this.rate; }
  count(kind: string) { return this.calls.filter((c) => c.startsWith(kind)).length; }
}

let seq = 0;
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const wallet = (n: number) => `Ca11er${String(n).padStart(4, '1')}1111111111111111111111111111111111`.slice(0, 44);
function callout(o: Partial<Callout> & { at: number; who?: number }): Callout {
  const who = o.who ?? 1;
  const id = uuid(++seq);
  return {
    key: id, calloutId: id, kind: 'callout', wallet: wallet(who), userId: uuid(900_000 + who), username: `caller${who}`, avatar: null,
    text: 'calling it', likes: 0, followers: 50, createdAt: o.at, isDev: false, isGroup: false, lowQuality: false, holder: true, ...o,
  };
}

function setup(over: Partial<Rules> = {}, mode: 'live' | 'dry-run' = 'live') {
  const clock = { now: T0 };
  const store = new Store(':memory:');
  const source = new FakeSource();
  const chain = new FakeChain();
  chain.canSign = mode === 'live';
  const rules: Rules = { ...defaults, burnPct: 5, cooldownSeconds: 0, callerCooldownSeconds: 120, maxAgeSeconds: 300, minBuySol: 0.005, minFollowers: 0, rejectLowQuality: true, excludeWallets: new Set(), ...over };
  const make = () => new Engine({ store, source, chain, rules, mode, mint: MINT, reserveSol: 0.02, minClaimSol: 0.01, site: { name: 'Scorch', x: '' }, now: () => clock.now });
  const engine = make();
  /** Posts a callout and reads the feed, a few seconds after it was posted. */
  const post = async (c: Callout, e = engine) => {
    source.posts.push(c);
    clock.now = Math.max(clock.now, c.createdAt + 5_000);
    return e.poll();
  };
  /** Works the open strike until it settles or stops moving. */
  const settle = async (e = engine) => {
    for (let i = 0; i < 40 && store.openStrike(); i++) { await e.work(); clock.now += 10_000; }
  };
  const reason = (c: Callout) => store.reasonOf(hash(eventId(c.key)));
  return { clock, store, source, chain, engine, make, post, settle, reason, rules };
}

// ------------------------------------------------------------------ the feed
test('a feed position becomes its callout and one event per update', () => {
  const position = {
    coinMint: MINT, walletAddress: 'CAsJeUjgQohPYC4t5UWCELhfSjvMVrKo4itZ7DA74rTQ', userId: uuid(7), userName: 'someone', profileImage: 'https://example.com/a.png',
    accountKind: 'person', amountHeld: 31713231.3, lowQuality: false,
    callout: {
      calloutId: uuid(1), thesis: 'first', calloutTimestamp: '2026-11-27T16:07:37.019Z', likes: 6, authorIsDev: false, updateCount: 3,
      updates: [
        { id: uuid(2), content: 'again', createdAt: '2026-11-27T17:19:49.223Z', likeCount: 1, parentMessageId: null },
        { id: uuid(3), content: 'a reply', createdAt: '2026-11-27T17:20:00.000Z', likeCount: 0, parentMessageId: uuid(2) },
        { id: 'not-a-uuid', content: 'junk', createdAt: '2026-11-27T17:21:00.000Z' },
      ],
    },
    profile: { userId: uuid(7), username: 'someone', followerCount: 2895, createdAt: '2026-07-10T18:21:00.752Z', kind: 'PERSON', isPumpUser: true },
  };
  const events = parsePosition(position, MINT);
  assert.equal(events.length, 2, 'the callout and its one real update; the reply and the junk are skipped');
  assert.deepEqual(events.map((e) => [e.kind, e.key, e.text]), [['callout', uuid(1), 'first'], ['update', `${uuid(1)}/${uuid(2)}`, 'again']]);
  assert.equal(events[0]!.createdAt, Date.parse('2026-11-27T16:07:37.019Z'));
  assert.equal(events[1]!.createdAt, Date.parse('2026-11-27T17:19:49.223Z'));
  assert.equal(events[1]!.followers, 2895);
  assert.equal(events[1]!.userId, uuid(7));

  assert.deepEqual(parsePosition({ ...position, coinMint: 'So11111111111111111111111111111111111111112' }, MINT), [], 'another coin is dropped');
  assert.equal(parsePosition({ ...position, profile: null }, MINT)[0]!.followers, null, 'no profile: followers unknown, not zero');
  assert.equal(parsePosition({ ...position, accountKind: 'group' }, MINT)[0]!.isGroup, true);
  assert.equal(parsePosition({ ...position, profile: { ...position.profile, kind: 'GROUP' } }, MINT)[0]!.isGroup, true);
});

// ------------------------------------------------------------------ a strike
test('a callout claims the fees, spends 5% of the pool on the coin and burns what it bought', async () => {
  const { chain, store, post, settle, engine } = setup();
  chain.waiting = SOL(10); // a $1,000 pool at $100 a SOL
  assert.equal(await post(callout({ at: T0 })), 1);
  await settle();

  const s = store.recentStrikes(1)[0]!;
  assert.equal(s.status, 'done');
  assert.equal(s.pool, String(SOL(10)));
  assert.equal(s.sol_in, String(SOL(0.5)), '5% of the pool: $50 of $1,000');
  assert.equal(s.tokens, String(SOL(0.5) * chain.rate));
  assert.deepEqual(chain.calls, ['claim-1', 'buy-2', 'burn-3']);
  assert.equal(chain.supplyNow, 1_000_000_000_000_000n - SOL(0.5) * chain.rate, 'exactly what was bought left the supply');
  assert.equal(chain.sol, SOL(0.02) + SOL(9.5), 'the other 95% stays in the pool');
  assert.equal(engine.poolOf({ unclaimed: chain.waiting, wallet: chain.sol }), SOL(9.5));
});

test('each strike takes 5% of what the pool holds then', async () => {
  const { chain, store, post, settle } = setup();
  chain.waiting = SOL(10);
  await post(callout({ at: T0, who: 1 }));
  await settle();
  await post(callout({ at: T0 + 121_000, who: 2 }));
  await settle();
  const [second, first] = store.recentStrikes(2);
  assert.equal(first!.sol_in, String(SOL(0.5)));
  assert.equal(second!.sol_in, String(SOL(0.475)), '5% of the 9.5 SOL left');
  assert.equal(store.totals('done').strikes, 2);
});

// ------------------------------------------------------------------ the cooldown
test('the caller who struck waits two minutes; everyone else can strike right away', async () => {
  const { chain, post, reason, settle, store } = setup();
  chain.waiting = SOL(10);
  assert.equal(await post(callout({ at: T0, who: 1 })), 1);
  const sameWallet = callout({ at: T0 + 30_000, who: 1 });
  const sameAccount = callout({ at: T0 + 40_000, who: 2, userId: uuid(900_001) });
  const other = callout({ at: T0 + 50_000, who: 3 });
  const tooSoon = callout({ at: T0 + 119_000, who: 1 });
  const later = callout({ at: T0 + 120_000, who: 1 });
  assert.equal(await post(sameWallet), 0);
  assert.equal(reason(sameWallet), 'caller-cooldown');
  assert.equal(await post(sameAccount), 0, 'another wallet of the same account');
  assert.equal(reason(sameAccount), 'caller-cooldown');
  assert.equal(await post(other), 1, 'someone else is not held back');
  assert.equal(await post(tooSoon), 0);
  assert.equal(reason(tooSoon), 'caller-cooldown');
  assert.equal(await post(later), 1, 'two minutes after their last strike, to the second');
  await settle();
  assert.equal(store.totals('done').strikes, 3);
});

test('several callers in one read all strike, oldest first, each taking 5% of what is left', async () => {
  const { chain, source, engine, clock, store, settle } = setup();
  chain.waiting = SOL(10);
  source.posts.push(callout({ at: T0 + 9_000, who: 3 }), callout({ at: T0 + 2_000, who: 1 }), callout({ at: T0 + 5_000, who: 2 }));
  clock.now = T0 + 12_000;
  assert.equal(await engine.poll(), 3);
  await settle();
  const strikes = store.recentStrikes(3).reverse();
  assert.deepEqual(strikes.map((s) => s.wallet), [wallet(1), wallet(2), wallet(3)]);
  assert.deepEqual(strikes.map((s) => s.sol_in), [String(SOL(0.5)), String(SOL(0.475)), String(SOL(0.45125))]);
  assert.equal(chain.count('claim'), 1, 'the fees were claimed once; after that the pool is in the wallet');
});

test('a callout older than the last strike, read later, still strikes', async () => {
  // An update on an old callout can sit deep in the feed and be read a few polls after newer ones.
  const { chain, post, source, engine, clock } = setup();
  chain.waiting = SOL(10);
  assert.equal(await post(callout({ at: T0 + 60_000, who: 1 })), 1);
  source.posts.push(callout({ at: T0 + 20_000, who: 2 }));
  clock.now = T0 + 70_000;
  assert.equal(await engine.poll(), 1);
});

test('with COOLDOWN_SECONDS set, nobody strikes until it has run out', async () => {
  const { chain, post, settle, reason, engine, clock } = setup({ cooldownSeconds: 120 });
  chain.waiting = SOL(10);
  const a = callout({ at: T0, who: 1 });
  const b = callout({ at: T0 + 60_000, who: 2 });
  const c = callout({ at: T0 + 119_000, who: 3 });
  const d = callout({ at: T0 + 120_000, who: 4 });
  assert.equal(await post(a), 1);
  assert.equal(engine.hotUntil(), T0 + 120_000);
  assert.equal(engine.view().hotUntil, T0 + 120_000);
  assert.equal(await post(b), 0);
  assert.equal(await post(c), 0);
  assert.equal(reason(b), 'cooldown');
  assert.equal(reason(c), 'cooldown');
  assert.equal(await post(d), 1, 'two minutes after the last strike, to the second');
  await settle();
  assert.equal(chain.count('buy'), 2);
  clock.now = T0 + 120_000 + 121_000;
  assert.equal(engine.hotUntil(), 0);
});

test('with COOLDOWN_SECONDS set, several callouts in one read: the oldest strikes, the rest are inside the cooldown', async () => {
  const { chain, source, engine, clock, store } = setup({ cooldownSeconds: 120 });
  chain.waiting = SOL(10);
  source.posts.push(callout({ at: T0 + 9_000, who: 3 }), callout({ at: T0 + 2_000, who: 1 }), callout({ at: T0 + 5_000, who: 2 }));
  clock.now = T0 + 12_000;
  assert.equal(await engine.poll(), 1);
  const rows = store.recentCallouts(10);
  assert.deepEqual(rows.map((r) => [r.wallet, r.status]), [[wallet(3), 'missed'], [wallet(2), 'missed'], [wallet(1), 'struck']]);
});

test('calling it out again, as an update, is its own event and can strike once its caller has cooled down', async () => {
  const { chain, post, settle, store } = setup();
  chain.waiting = SOL(10);
  const first = callout({ at: T0, who: 1 });
  await post(first);
  await settle();
  const again: Callout = { ...first, key: `${first.calloutId}/${uuid(555)}`, kind: 'update', createdAt: T0 + 200_000, text: 'calling it again' };
  assert.equal(await post(again), 1);
  await settle();
  assert.equal(store.totals('done').strikes, 2);
});

test('a callout already recorded is never counted twice', async () => {
  const { chain, post, source, engine, clock, store } = setup();
  chain.waiting = SOL(10);
  const c = callout({ at: T0 });
  await post(c);
  clock.now += 300_000;
  assert.equal(await engine.poll(), 0);
  assert.equal(await engine.poll(), 0);
  assert.equal(source.posts.length, 1);
  assert.equal(store.counts().callouts, 1);
  assert.equal(store.counts().struck, 1);
});

// ------------------------------------------------------------------ what does not count
test('old callouts never strike: before the first start, or first seen long after they were posted', async () => {
  const { chain, source, engine, clock, reason, store } = setup();
  chain.waiting = SOL(10);
  const before = callout({ at: T0 - 60_000, who: 1 });
  const late = callout({ at: T0 + 1_000, who: 2 });
  source.posts.push(before);
  clock.now = T0 + 2_000;
  assert.equal(await engine.poll(), 0);
  assert.equal(reason(before), 'before-start');
  // A wallet that posted first and bought after shows up in the holder feed long after its callout's time.
  source.posts.push(late);
  clock.now = T0 + 1_000 + 301_000;
  assert.equal(await engine.poll(), 0);
  assert.equal(reason(late), 'too-late');
  assert.equal(store.openStrike(), null);
  assert.deepEqual(engine.view().cooling, [], 'nothing struck, so nobody is cooling down');
});

test('flagged, excluded and low-follower callers do not strike', async () => {
  const { chain, post, reason } = setup({ minFollowers: 10, excludeWallets: new Set([wallet(2)]) });
  chain.waiting = SOL(10);
  const flagged = callout({ at: T0, who: 1, lowQuality: true });
  const excluded = callout({ at: T0 + 1_000, who: 2 });
  const small = callout({ at: T0 + 2_000, who: 3, followers: 9 });
  const unknown = callout({ at: T0 + 3_000, who: 4, followers: null });
  const fine = callout({ at: T0 + 4_000, who: 5, followers: 10 });
  assert.equal(await post(flagged), 0);
  assert.equal(await post(excluded), 0);
  assert.equal(await post(small), 0);
  assert.equal(await post(unknown), 0);
  assert.deepEqual([reason(flagged), reason(excluded), reason(small), reason(unknown)], ['low-quality', 'excluded', 'low-followers', 'low-followers']);
  assert.equal(await post(fine), 1);
});

test("a pool too small for a buyback does not strike and does not start the caller's cooldown", async () => {
  const { chain, post, reason, engine } = setup();
  chain.waiting = SOL(0.05); // 5% is 0.0025 SOL, under the 0.005 minimum
  await engine.refresh();
  const c = callout({ at: T0 });
  assert.equal(await post(c), 0);
  assert.equal(reason(c), 'pool-low');
  assert.equal(chain.calls.length, 0);
  // Fees come in, and the same caller calls again half a minute later.
  chain.waiting = SOL(10);
  await engine.refresh();
  assert.equal(await post(callout({ at: T0 + 30_000 })), 1);
});

test('the reserve is never spent', async () => {
  const { chain, store, post, settle } = setup();
  chain.sol = SOL(1.02); // 1 SOL of pool already claimed, plus the 0.02 reserve
  await post(callout({ at: T0 }));
  await settle();
  const s = store.recentStrikes(1)[0]!;
  assert.equal(s.pool, String(SOL(1)));
  assert.equal(s.sol_in, String(SOL(0.05)));
  assert.equal(chain.count('claim'), 0, 'nothing was waiting to claim');
});

// ------------------------------------------------------------------ crashes and failures
test('a restart mid-buy resolves the saved signature and never buys twice', async () => {
  const { chain, store, post, make, settle } = setup();
  chain.waiting = SOL(10);
  chain.next.buy.push('pending');
  await post(callout({ at: T0 }));
  const first = make();
  for (let i = 0; i < 3; i++) await first.work();
  let s = store.openStrike()!;
  assert.equal(s.status, 'buying');
  assert.equal(s.buy_sig, 'buy-2', 'the signature was on disk before the send returned');
  assert.equal(chain.count('buy'), 1);

  // The server dies here. A new one starts on the same ledger, and the chain now says the buy landed.
  const restarted = make();
  chain.verdict.set('buy-2', 'confirmed');
  await settle(restarted);
  s = store.recentStrikes(1)[0]!;
  assert.equal(s.status, 'done');
  assert.equal(chain.count('buy'), 1, 'one buy');
  assert.equal(chain.count('burn'), 1, 'one burn');
  assert.equal(s.tokens, String(SOL(0.5) * chain.rate));
});

test('a buy that expires is tried again; a burn that fails is retried until the coins are gone', async () => {
  const { chain, store, post, settle } = setup();
  chain.waiting = SOL(10);
  chain.next.buy.push('expired');
  chain.next.burn.push('failed', 'expired');
  await post(callout({ at: T0 }));
  await settle();
  const s = store.recentStrikes(1)[0]!;
  assert.equal(s.status, 'done');
  assert.equal(chain.count('claim'), 1, 'the claim is not repeated');
  assert.equal(chain.count('buy'), 2);
  assert.equal(chain.count('burn'), 3);
  assert.equal(chain.supplyNow, 1_000_000_000_000_000n - BigInt(s.tokens!), 'burned once');
});

test('a buy that keeps failing is given up on, with nothing spent', async () => {
  const { chain, store, post, settle } = setup();
  chain.waiting = SOL(10);
  chain.next.buy.push('failed', 'failed', 'failed', 'failed', 'failed', 'failed');
  await post(callout({ at: T0 }));
  await settle();
  const s = store.recentStrikes(1)[0]!;
  assert.equal(s.status, 'failed');
  assert.equal(chain.count('burn'), 0);
  assert.equal(chain.sol, SOL(10.02), 'the claimed fees are all still in the wallet');
  assert.equal(store.failedStrikes(), 1);
});

// ------------------------------------------------------------------ dry run
test('a dry run works the strike out and sends nothing', async () => {
  const { chain, store, post, settle, engine } = setup({}, 'dry-run');
  chain.waiting = SOL(10);
  await post(callout({ at: T0 }));
  await settle();
  const s = store.recentStrikes(1)[0]!;
  assert.equal(s.status, 'simulated');
  assert.equal(s.sol_in, String(SOL(0.5)));
  assert.equal(s.tokens, String(SOL(0.5) * chain.rate));
  assert.equal(chain.calls.length, 0, 'no claim, no buy, no burn');
  await engine.refresh();
  const v = engine.view();
  assert.equal(v.totals.strikes, 1);
  assert.equal(v.pool?.usd, 1000);
  assert.equal(v.next?.usd, 50);
});

test('the site is told the pool, the next strike and who is cooling down', async () => {
  const { chain, post, settle, engine, clock } = setup();
  chain.waiting = SOL(10);
  await engine.refresh();
  let v = engine.view();
  assert.equal(v.pool?.sol, 10);
  assert.equal(v.next?.usd, 50);
  assert.deepEqual(v.cooling, []);
  await post(callout({ at: T0 }));
  await settle();
  clock.now = T0 + 30_000;
  await engine.refresh();
  v = engine.view();
  assert.equal(v.hotUntil, 0, 'no cooldown holds everyone');
  assert.deepEqual(v.cooling, [{ wallet: wallet(1), username: 'caller1', until: T0 + 120_000 }]);
  assert.equal(v.pool?.sol, 9.5);
  assert.equal(v.totals.sol, 0.5);
  assert.equal(v.strikes[0]?.status, 'done');
  assert.equal(v.callouts[0]?.status, 'struck');
  clock.now = T0 + 120_000;
  assert.deepEqual(engine.view().cooling, [], 'two minutes on, that caller can strike again');
});

test('what came from pump.fun is blanked after a day; the ledger stays', async () => {
  const { chain, post, settle, store, clock } = setup();
  chain.waiting = SOL(10);
  await post(callout({ at: T0 }));
  await settle();
  assert.equal(store.purge(clock.now + 1), 1);
  const row = store.recentCallouts(1)[0]!;
  assert.deepEqual([row.username, row.text, row.followers], [null, null, null]);
  assert.equal(row.status, 'struck');
  assert.equal(store.totals('done').strikes, 1);
});

// ------------------------------------------------------------------ callouts from the backup
test('a callout the backup lists only counts when its wallet holds the coin', async () => {
  const { chain, post, reason, settle, store } = setup();
  chain.waiting = SOL(10);
  chain.holders.add(wallet(2));
  const sold = callout({ at: T0, who: 1, holder: false });
  const holds = callout({ at: T0 + 1_000, who: 2, holder: false });
  assert.equal(await post(sold), 0);
  assert.equal(reason(sold), 'not-holder');
  assert.equal(await post(holds), 1);
  await settle();
  assert.equal(store.totals('done').strikes, 1);
});

test('when the chain cannot say whether a backup caller holds, the callout waits for the next round', async () => {
  const { chain, post, engine, store } = setup();
  chain.waiting = SOL(10);
  chain.down.add(wallet(1));
  const c = callout({ at: T0, who: 1, holder: false });
  assert.equal(await post(c), 0);
  assert.equal(store.known(hash(eventId(c.key))), false, 'not recorded on a guess');
  chain.down.clear();
  chain.holders.add(wallet(1));
  assert.equal(await engine.poll(), 1);
});

test('an old callout from the backup is turned away without a chain read', async () => {
  const { chain, post, reason } = setup();
  const old = callout({ at: T0 - 60_000, who: 1, holder: false });
  assert.equal(await post(old), 0);
  assert.equal(reason(old), 'before-start');
  assert.equal(chain.count('holds'), 0);
});

test('a repeat callout the feed listed is not counted again when the backup lists it', async () => {
  const { chain, post, engine, source, clock, store } = setup();
  chain.waiting = SOL(10);
  chain.holders.add(wallet(1));
  const first = callout({ at: T0 - 3_600_000, who: 1 });
  const again: Callout = { ...first, key: `${first.calloutId}/${uuid(777)}`, kind: 'update', createdAt: T0 };
  assert.equal(await post(again), 1);
  // pump.fun's feed stops answering; gmgn lists the same repeat callout under its own id.
  source.posts = [{ ...again, key: uuid(777), calloutId: uuid(777), kind: 'callout', userId: wallet(1), holder: false }];
  clock.now += 10_000;
  assert.equal(await engine.poll(), 0);
  assert.equal(store.counts().callouts, 1);
});

test('a wallet under its fee reserve is topped up from the fees first, and that part is not pool', async () => {
  const { chain, engine, post, settle, store, reason } = setup();
  chain.sol = SOL(0.0007); // nearly empty, far under the 0.02 reserve
  chain.waiting = SOL(0.0259);
  assert.equal(engine.poolOf({ unclaimed: chain.waiting, wallet: chain.sol }), SOL(0.0066), 'what is left once the reserve is refilled');
  await engine.refresh();
  const v = engine.view();
  assert.equal(v.pool?.sol, 0.0066);
  assert.equal(v.pool?.heldBackSol, 0.0193);
  assert.equal(v.next?.enough, false, '5% of 0.0066 SOL is under the smallest buyback');
  const c = callout({ at: T0 });
  assert.equal(await post(c), 0);
  assert.equal(reason(c), 'pool-low');
  // With enough waiting, the strike spends 5% of what is left after the reserve, and the reserve stays whole.
  chain.waiting = SOL(1.0193);
  await engine.refresh();
  assert.equal(await post(callout({ at: T0 + 30_000 })), 1);
  await settle();
  assert.equal(store.recentStrikes(1)[0]!.sol_in, String(SOL(0.05)));
  assert.equal(chain.sol, SOL(0.02) + SOL(0.95));
});
