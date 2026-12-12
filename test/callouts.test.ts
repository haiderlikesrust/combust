// Reading callouts when pump.fun's own feed refuses us: gmgn's list, one identity for an event from either
// source, and the proxy setting. Nothing here touches the network; the gmgn item is trimmed from a real answer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { proxyProblem } from '../server/config.ts';
import { eventId, parseListed, parseOverview, parsePosition } from '../server/pumpApi.ts';

const MINT = 'FsptCEtQKEefuPXt78Pe7L2xXLdeB2YuCeiJxWh3pump';
const WALLET = 'CAsJeUjgQohPYC4t5UWCELhfSjvMVrKo4itZ7DA74rTQ';
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const T0 = 1_800_000_000_000;

const gmgnItem = (n: number, at: number, over: Record<string, unknown> = {}) => ({
  platform: 'pump', callout_id: `pumpfun:${uuid(n)}`, created_at: at,
  author: { id: WALLET, name: 'someone', avatar: 'https://example.com/a.png', followers: 123, wallet: WALLET },
  token: { chain: 'sol', address: MINT, symbol: 'TEST' }, content: { text: 'calling it', translation: { en: 'calling it' } },
  holding: { usd_value: 44.4, pnl_usd: 18.4, pnl_pct: 0.71 }, stats: { likes: 2, replies: 0 }, ...over,
});

test('a gmgn item is a callout from a wallet whose holding is still to be checked', () => {
  const c = parseListed(gmgnItem(1, T0), MINT)!;
  assert.deepEqual(c, {
    key: uuid(1), calloutId: uuid(1), kind: 'callout', wallet: WALLET, userId: WALLET, username: 'someone', avatar: 'https://example.com/a.png',
    text: 'calling it', likes: 2, followers: 123, createdAt: T0, isDev: false, isGroup: false, lowQuality: false, holder: false,
  });
  assert.equal(c.userId, WALLET, 'gmgn carries no pump.fun account, so the cooldown is per wallet');
  assert.equal(c.holder, false, 'gmgn lists everyone, so the chain decides');
});

test('a gmgn item is dropped unless it is a pump.fun callout on this coin', () => {
  assert.equal(parseListed(gmgnItem(1, T0, { platform: 'fomo' }), MINT), null, 'another platform');
  assert.equal(parseListed(gmgnItem(1, T0, { token: { address: 'So11111111111111111111111111111111111111112' } }), MINT), null, 'another coin');
  assert.equal(parseListed(gmgnItem(1, T0, { callout_id: 'pumpfun:not-a-uuid' }), MINT), null);
  assert.equal(parseListed(gmgnItem(1, T0, { created_at: 'nonsense' }), MINT), null);
  assert.equal(parseListed(gmgnItem(1, T0, { author: { name: 'x', wallet: 'not a wallet' } }), MINT), null);
  assert.equal(parseListed(gmgnItem(1, new Date(T0).toISOString() as unknown as number), MINT)!.createdAt, T0, 'a date as text reads the same');
});

test('an event has one identity whether the feed or gmgn listed it', () => {
  // The feed names a repeat callout <calloutId>/<updateId>; gmgn lists it under its own id.
  const position = {
    coinMint: MINT, walletAddress: WALLET, userId: uuid(700), userName: 'someone',
    callout: { calloutId: uuid(1), thesis: 'first', calloutTimestamp: T0, updates: [{ id: uuid(2), content: 'again', createdAt: T0 + 60_000, likeCount: 0, parentMessageId: null }] },
    profile: { username: 'someone', followerCount: 5 },
  };
  const [first, again] = parsePosition(position, MINT);
  assert.equal(again!.key, `${uuid(1)}/${uuid(2)}`);
  assert.equal(eventId(first!.key), eventId(parseListed(gmgnItem(1, T0), MINT)!.key));
  assert.equal(eventId(again!.key), eventId(parseListed(gmgnItem(2, T0 + 60_000), MINT)!.key));
});

test("pump.fun's account lookup is only trusted for the wallet that was asked about", () => {
  assert.deepEqual(parseOverview({ counts: { followers: 172 }, banned: false, profile: { address: WALLET, is_banned: true } }, WALLET), { followers: 172, banned: true });
  assert.deepEqual(parseOverview({ profile: { address: WALLET, followers: 9 } }, WALLET), { followers: 9, banned: false });
  assert.equal(parseOverview({ profile: { address: 'So11111111111111111111111111111111111111112' } }, WALLET), null);
});

test('a malformed PROXY_URL is named without repeating it', () => {
  assert.equal(proxyProblem('http://user:pass@1.2.3.4:8080'), null);
  assert.equal(proxyProblem('socks5://user:pass@proxy.example.com:1080'), null);
  assert.equal(proxyProblem('https://user:pass@proxy.example.com:443'), null, 'a default port still counts when it is written out');
  assert.match(proxyProblem('"http://user:pass@1.2.3.4:8080"')!, /quotes/);
  assert.match(proxyProblem('http://user:pass@proxy.example.com')!, /no port/);
  assert.match(proxyProblem('user:pass@1.2.3.4:8080')!, /http:\/\//);
  assert.match(proxyProblem('ftp://user:pass@1.2.3.4:21')!, /must start with/);
  for (const bad of ['"http://user:secret@1.2.3.4:8080"', 'http://user:secret@host']) assert.ok(!proxyProblem(bad)!.includes('secret'));
});
