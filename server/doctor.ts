// npm run doctor: a read-only preflight. It reads the chain and pump.fun, builds a claim and a buyback and
// simulates them, and prints what a strike would do right now. It signs nothing, sends nothing and prints no secrets.
import { Connection } from '@solana/web3.js';
import { SolanaChain, keypair } from './chain.ts';
import { LAMPORTS, checkSettings, config, cooldownLine, mode, rules } from './config.ts';
import { checkCallouts, verdict } from './calloutCheck.ts';
import { LiveSource } from './pumpApi.ts';

const problems = checkSettings();
if (mode === 'demo') problems.push('MINT is not set: the doctor checks a real coin');
if (problems.length) {
  console.error('Fix these settings in .env first:');
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}

let bad = 0;
const check = async (name: string, fn: () => Promise<string>) => {
  try { console.log(`  ok    ${name}: ${await fn()}`); } catch (e) { bad++; console.log(`  FIX   ${name}: ${e instanceof Error ? e.message.split(/\r?\n/)[0] : e}`); }
};
const fail = (m: string): never => { throw new Error(m); };
const sol = (l: bigint) => (Number(l) / LAMPORTS).toFixed(4);

console.log(`mode: ${mode}   coin: ${config.mint}`);
const conn = new Connection(config.rpcUrl, 'confirmed');
const signer = config.secret ? keypair(config.secret) : null;
const chain = new SolanaChain({ mint: config.mint, signer, watch: config.wallet || null, conn });
const source = new LiveSource(config.mint, { needFollowers: rules.minFollowers > 0 });

await check('RPC', async () => `slot ${await conn.getSlot()}${config.rpcUrl.includes('api.mainnet-beta') ? ' (public RPC: fine for a look, use a paid one live)' : ''}`);

await check('coin', async () => {
  const [c, s] = await Promise.all([source.coin(), chain.supply()]);
  return `${c ? `${c.name} (${c.symbol})` : 'name not found yet (the site will show the address)'}, supply ${(Number(s.amount) / 10 ** s.decimals).toLocaleString('en-US')}${c ? `, ${c.graduated ? 'graduated to PumpSwap' : 'on the bonding curve'}` : ''}`;
});

await check('fee wallet', async () => {
  if (!chain.wallet) fail('set CREATOR_SECRET_KEY, or CREATOR_WALLET for a dry run');
  if (config.secret && config.wallet && config.wallet !== chain.wallet) fail(`CREATOR_WALLET does not match the key, which is ${chain.wallet}`);
  const path = await chain.feePath();
  if (path.problem) fail(`${chain.wallet}: ${path.problem}`);
  const where = path.kind === 'sharing' ? `the coin's own fee-sharing vault, ${path.shareBps / 100}% of it` : 'the creator vault (shared by every coin this wallet created)';
  return `${chain.wallet} is paid from ${where}`;
});

let pool = 0n;
await check('pool', async () => {
  const [waiting, wallet] = await Promise.all([chain.unclaimed(), chain.balance()]);
  const reserve = BigInt(Math.round(config.reserveSol * LAMPORTS));
  const free = wallet > reserve ? wallet - reserve : 0n;
  pool = waiting + free;
  if (wallet < reserve) fail(`the wallet holds ${sol(wallet)} SOL, under the ${config.reserveSol} SOL it keeps for network fees. Send it some SOL`);
  const note = free > 0n ? `. NOTE: ${sol(free)} SOL already in the wallet counts as pool and will be spent on buybacks; raise SOL_RESERVE to keep any of it` : '';
  return `${sol(pool)} SOL = ${sol(waiting)} waiting on pump.fun + ${sol(free)} in the wallet above the ${config.reserveSol} SOL reserve${note}`;
});

await check('claim (simulated)', async () => {
  const out = await chain.simulateClaim();
  if (!out) return 'nothing waiting to claim right now';
  return `would bring ${sol(out.gained)} SOL into the wallet (${sol(out.expect)} waiting)`;
});

const spend = (pool * BigInt(Math.round(rules.burnPct * 100))) / 10_000n;
const minBuy = BigInt(Math.round(rules.minBuySol * LAMPORTS));
await check(`a strike now (${rules.burnPct}% of the pool)`, async () => {
  if (spend < minBuy) return `would spend ${sol(spend)} SOL, under MIN_BUY_SOL (${rules.minBuySol}): callouts will not strike until the pool grows`;
  const [coins, price, s] = await Promise.all([chain.quote(spend), source.solUsd(), chain.supply()]);
  if (coins === null) fail(`Jupiter has no route from SOL to this coin${config.jupiterKey ? '' : ' (if it answers 401, set JUPITER_API_KEY)'}`);
  return `buys and burns ${(Number(coins) / 10 ** s.decimals).toLocaleString('en-US')} coins for ${sol(spend)} SOL${price ? ` ($${((Number(spend) / LAMPORTS) * price).toFixed(2)})` : ''}`;
});

await check('buyback (simulated)', async () => {
  const amount = spend >= minBuy ? spend : minBuy;
  const wallet = await chain.balance();
  if (wallet < amount + BigInt(Math.round(0.01 * LAMPORTS))) return `skipped: the wallet holds ${sol(wallet)} SOL, not enough to simulate a ${sol(amount)} SOL buy before fees are claimed`;
  const out = await chain.simulateBuy(amount);
  const s = await chain.supply();
  return `a ${sol(amount)} SOL buy would bring in ${(Number(out.gained) / 10 ** s.decimals).toLocaleString('en-US')} coins and passes every safety check`;
});

// Where callouts are read from, one request each: what answered, and whether it went direct or through the proxy.
console.log(`callout reads (PROXY_URL ${config.proxyUrl ? 'is set' : 'is not set'}):`);
const reads = verdict(await checkCallouts(source, (l) => console.log(`  ${l}`)), rules.minFollowers > 0);
if (reads.ok) console.log(`  ok    callouts: ${reads.line}`); else { bad++; console.log(`  FIX   callouts: ${reads.line}`); }

console.log(`rules: ${rules.burnPct}% of the pool per strike, ${cooldownLine}${rules.minFollowers > 0 ? `, ${rules.minFollowers}+ followers` : ''}`);
console.log(bad ? `\n${bad} thing${bad === 1 ? '' : 's'} to fix before going live.` : `\nAll good.${mode === 'live' ? '' : ' Set LIVE=true (with CREATOR_SECRET_KEY) when you want strikes to be real.'}`);
process.exit(bad ? 1 : 0);
