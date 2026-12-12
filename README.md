# Scorch

**The Infinite Callout Flywheel. Every callout burns 5% of the pool.**

In the code, the ledger and this page, one callout's buyback and burn is called a *strike*; the site calls it a burn.

Scorch watches one pump.fun coin. When a holder calls the coin out on pump.fun, Scorch takes 5% of whatever is in
the coin's creator fee pool, buys the coin with it and burns what it bought. With $1,000 in the pool, a callout buys
back and burns $50. That caller then cools down for two minutes before a callout of theirs can strike again;
everyone else can strike right away.

It is one Node process: a worker that reads callouts and makes strikes, and a site that shows the pool, the
cooldown and every buy and burn.

## Look at it

Needs Node 24 or newer.

```
npm install
npm start
```

Open http://127.0.0.1:8790. With no `.env` it runs as a **demo**: invented callers and a pretend $1,000 pool, so
you can see the page work. Nothing is read from or sent to the network.

On start it may print `bigint: Failed to load bindings, pure JS will be used`. That is harmless.

## Run it on your coin

1. **Dry run.** Copy `.env.example` to `.env` and set `MINT` (the coin) and `CREATOR_WALLET` (the wallet that
   receives its creator fees). `npm start` now shows the real callouts and the real pool; every strike is worked
   out and shown, and nothing is sent.
2. **Check.** `npm run doctor` reads the chain and pump.fun, builds a claim and a buyback, simulates both and
   prints what a strike would do right now. It signs nothing and sends nothing. Fix whatever it marks `FIX`.
3. **Go live.** Set `CREATOR_SECRET_KEY` and `LIVE=true`, and use a paid `RPC_URL`. From here strikes claim, buy
   and burn for real.

The secret key stays in `.env`, which git ignores. Anyone who has it can spend the wallet.

## Deploy it

[docs/DOKPLOY.md](docs/DOKPLOY.md) sets it up on Dokploy from the [Dockerfile](Dockerfile), with updates that do not
take the site down: the new version starts and serves before the old one stops, and only one of them ever strikes.

## The rules

| | |
|---|---|
| **What strikes** | A callout on the coin's pump.fun page, or an update on one (pump.fun gives a wallet one callout per coin; calling it out again is an update). pump.fun's feed lists current holders, so the caller must hold the coin. |
| **How much** | `BURN_PCT` (5) percent of the pool as it stands at that moment. The pool shrinks by that much, so the next strike is 5% of what is left plus whatever fees came in since. |
| **Cooldown** | Per caller: `CALLER_COOLDOWN_SECONDS` (120) for the same wallet or pump.fun account, counted from when their striking callout was posted. A callout of theirs posted inside it is recorded as missed and is not queued for later. Other callers are not held back. |
| **Back to back** | Strikes from different callers are worked one after another, each taking 5% of what the pool holds when its turn comes. A person with several pump.fun accounts that each hold the coin can strike once per account; `MIN_FOLLOWERS` narrows who counts. |
| **Everyone waits** | Off by default. `COOLDOWN_SECONDS` (0) set to, say, 120 allows one strike every two minutes no matter who calls; callouts posted inside it do not count. |
| **Never counts** | Callouts from wallets that do not hold the coin; callouts posted before Scorch was first started; callouts first seen more than `MAX_CALLOUT_AGE_SECONDS` (5 minutes) after they were posted; callouts pump.fun flags as low quality; wallets in `EXCLUDE_WALLETS`; callers under `MIN_FOLLOWERS` (0, off). |
| **Too small** | While 5% of the pool is under `MIN_BUY_SOL` (0.005), callouts do not strike and the caller's cooldown does not start. |

Every setting is in [.env.example](.env.example).

## The pool

The pool is **the creator fees still waiting on pump.fun, plus the SOL in the fee wallet above `SOL_RESERVE`**.
pump.fun pays out all waiting fees in one claim, so after the first strike the unspent 95% sits in the wallet;
counting the wallet is what keeps it in the pool. It also means anyone can check the pool on-chain, and anyone can
top it up by sending the wallet SOL.

Two things follow:

* **SOL already in the fee wallet is pool.** If the wallet holds SOL of your own, raise `SOL_RESERVE` to the amount
  you want left alone. `npm run doctor` prints exactly how much of the wallet counts.
* **Use a wallet that created only this coin.** Without a fee-sharing setup, pump.fun keeps a creator's fees in one
  vault for every coin that wallet created, so another coin's fees would be burned here too. A coin with
  fee sharing set up on pump.fun has a vault of its own; Scorch then claims the share that belongs to this wallet.

## A strike, step by step

1. **Claim.** The waiting fees move from pump.fun into the wallet as SOL. The claim is simulated first and refused
   unless the SOL really arrives in the wallet.
2. **Buy.** 5% of the pool is swapped for the coin through Jupiter. The swap is built by Jupiter, so before it is
   signed it is simulated and checked: only this wallet signs, it spends no more SOL than the strike allows, it
   returns at least the quoted coins, and the coin's token account gains no delegate.
3. **Burn.** Exactly the coins that buy brought in are burned. A bag the wallet already held is never touched.

Every signature is written to the ledger before the transaction is sent, so a crash or restart mid-strike resolves
the signature it finds and carries on; it never buys or burns twice. A buy that fails is retried a few times and
then given up on with nothing spent. A burn that fails is retried until the coins are gone. Two copies started on
the same data folder by mistake cannot both strike: one holds a lock, the other only serves the site.

## What it does not do

* **SOL-paired coins only.** pump.fun also lists coins paired with USDC and with other coins; their fees are not in
  SOL and Scorch refuses them.
* **Callouts are read from pump.fun's own site API**, not a documented public one, and it can change without
  notice. It did on 2026-12-08: the holder feed began answering `403 Client not allowed`. Scorch then falls back to
  gmgn's list and reads from the chain whether the caller holds the coin. gmgn lists a wallet's callout on the
  coin once: calling it out again, as an update, is not seen there, so in that mode only a holder's first callout
  burns. The cooldown is per wallet (gmgn does not carry the pump.fun account), and pump.fun's low-quality and
  dev flags are not available. The site says so in a line under the header while it lasts.
* **Servers are refused more than home connections.** Both sites turn many datacenter addresses away. Set
  `PROXY_URL` to a residential proxy and those two reads go through it. `npm run check:callouts` shows what each
  source answers and which way the request went. When nothing answers, the site says callouts are not being
  counted, and callouts older than five minutes when reading resumes do not strike.
* **Live sending has not been run from this repo yet.** The claim and the buyback were built and simulated against
  real coins on mainnet, and the strike logic is covered by tests, but the first real strike will be yours. Start
  with a small pool.

## Files

| File | What it holds |
|---|---|
| [server/config.ts](server/config.ts) | Every setting, and the three modes (demo, dry-run, live) |
| [server/pumpApi.ts](server/pumpApi.ts) | Reading callouts: pump.fun's feed, the gmgn backup, the proxy, rate limits and every parser |
| [server/calloutCheck.ts](server/calloutCheck.ts) | `npm run check:callouts` |
| [server/engine.ts](server/engine.ts) | `judge()`: what strikes; `work()`: claim, buy, burn; `view()`: what the site shows |
| [server/chain.ts](server/chain.ts) | Solana: reading the fees, the claim, the Jupiter buy and its checks, the burn |
| [server/store.ts](server/store.ts) | The SQLite ledger of callouts and strikes |
| [server/doctor.ts](server/doctor.ts) | `npm run doctor` |
| [server/demo.ts](server/demo.ts) | The invented callers and pool of demo mode |
| [web/](web/) | The site: one page, no build step |
| [Dockerfile](Dockerfile), [deploy/](deploy/), [docs/DOKPLOY.md](docs/DOKPLOY.md) | The container image, the settings to paste into Dokploy, and the zero-downtime setup |
| [brand/](brand/) | The logo and banner as images, for the coin page and socials, and the flame as Higgsfield drew it. [web/logo.svg](web/logo.svg) is the logo for the header and [web/favicon.svg](web/favicon.svg) the one for the browser tab. `brand/combust` and `brand/loop` keep the earlier brands. |
| [test/engine.test.ts](test/engine.test.ts) | The behaviour, as tests: `npm test` |

Data read from pump.fun (names, pictures, callout text, follower counts) is blanked from the ledger after a day;
callout and account ids are stored hashed. Wallets, times and amounts stay.

Scorch is an independent tool. It is not affiliated with or endorsed by pump.fun.
