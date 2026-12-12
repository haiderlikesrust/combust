// npm run check:callouts: asks each place callouts are read from, once, and says what came back: OK, or the exact
// status and the start of the answer, and whether the request went direct or through PROXY_URL. It only reads, and
// it never prints the proxy address.
import { checkSettings, config, mode } from './config.ts';
import { LiveSource, ReadError, type Callout } from './pumpApi.ts';

const how = (via: 'direct' | 'proxied'): string => (via === 'proxied' ? 'through PROXY_URL' : 'direct');
const told = (e: unknown): string => (e instanceof ReadError ? `${e.status} ${e.head || '(empty answer)'}` : e instanceof Error ? e.message.split(/\r?\n/)[0]! : String(e));
const mins = (ms: number): string => `${Math.max(1, Math.round(ms / 60_000))} min`;

/** One request to pump.fun's feed, one to gmgn's list, one to pump.fun's account lookup. */
export async function checkCallouts(source: LiveSource, say: (line: string) => void): Promise<{ feed: boolean; gmgn: boolean; lookup: boolean | null }> {
  const out = { feed: false, gmgn: false, lookup: null as boolean | null };
  let listed: Callout[] = [];
  try {
    const { events } = await source.feedPage(0);
    out.feed = true;
    say(`  ok    pump.fun feed (${how(source.via)}): OK, ${events.length} callouts and updates on the first page`);
  } catch (e) {
    say(`  FAIL  pump.fun feed (${how(source.via)}): ${told(e)}`);
  }
  try {
    listed = await source.gmgnList(86_400_000, 1);
    out.gmgn = true;
    const span = listed.length ? `, the newest ${mins(Date.now() - listed[0]!.createdAt)} old, from ${new Set(listed.map((c) => c.wallet)).size} wallets` : '';
    say(`  ok    gmgn list (${how(source.via)}): OK, ${listed.length} callouts on the first page${span}`);
  } catch (e) {
    say(`  FAIL  gmgn list (${how(source.via)}): ${told(e)}`);
  }
  // Only used with MIN_FOLLOWERS on, to read a caller's follower count from pump.fun itself.
  const wallet = listed[0]?.wallet ?? config.wallet;
  if (!wallet) {
    say('  --    pump.fun account lookup (direct): not tried, no wallet to look up');
  } else {
    try {
      const o = await source.overview(wallet);
      out.lookup = true;
      say(`  ok    pump.fun account lookup (direct): OK, ${o ? `${o.followers} followers on the newest caller` : 'no pump.fun account for that wallet'}`);
    } catch (e) {
      out.lookup = false;
      say(`  FAIL  pump.fun account lookup (direct): ${told(e)}`);
    }
  }
  return out;
}

/** What the three answers add up to, in one line. */
export function verdict(r: { feed: boolean; gmgn: boolean; lookup: boolean | null }, needFollowers: boolean): { ok: boolean; line: string } {
  if (r.feed) return { ok: true, line: "Callouts can be read from pump.fun's own feed." };
  if (r.gmgn) {
    if (needFollowers && r.lookup === false) return { ok: false, line: "gmgn lists the callouts, but MIN_FOLLOWERS is on and pump.fun's account lookup is refused, so no callout can be judged. Set MIN_FOLLOWERS=0 or fix the lookup." };
    return { ok: true, line: "Callouts can be read through gmgn while pump.fun's own feed is refused. Holders are checked on-chain, and the cooldown is per wallet." };
  }
  return {
    ok: false,
    line: config.proxyUrl
      ? 'Callouts cannot be read, even through PROXY_URL. Check that the proxy is a residential one and that its address and password are right.'
      : 'Callouts cannot be read from here. Set PROXY_URL to a residential proxy (http://user:password@host:port) and run this again.',
  };
}

if (import.meta.main) {
  const problems = checkSettings();
  if (mode === 'demo') problems.push('MINT is not set: there is no coin to read callouts for');
  if (problems.length) {
    console.error('Fix these settings first:');
    for (const p of problems) console.error(`  - ${p}`);
    process.exit(1);
  }
  const { rules } = await import('./config.ts');
  console.log(`callout reads for ${config.mint} (PROXY_URL ${config.proxyUrl ? 'is set' : 'is not set'}):`);
  const v = verdict(await checkCallouts(new LiveSource(config.mint), (l) => console.log(l)), rules.minFollowers > 0);
  console.log(`\n${v.line}`);
  process.exit(v.ok ? 0 : 1);
}
