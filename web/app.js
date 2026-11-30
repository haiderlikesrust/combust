// The page: asks the server for its state every few seconds and draws it. Names and callout text come from
// pump.fun, so everything is written with textContent, never as HTML.
const NS = 'http://www.w3.org/2000/svg';
const $ = (id) => document.getElementById(id);
const h = (tag, attrs = {}, ...kids) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid);
  return el;
};
const icon = (name, cls = 'ico') => {
  const s = document.createElementNS(NS, 'svg');
  s.setAttribute('class', cls);
  s.setAttribute('aria-hidden', 'true');
  const u = document.createElementNS(NS, 'use');
  u.setAttribute('href', `#i-${name}`);
  s.append(u);
  return s;
};

// ------------------------------------------------------------------ words and numbers
const usdFmt = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 2 });
const whole = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
const usd = (n) => (n == null ? null : usdFmt.format(n));
const sol = (n) => `${n.toFixed(n >= 100 ? 2 : n >= 1 ? 3 : 4)} SOL`;
const coins = (n) => (n >= 100_000 ? compact.format(n) : whole.format(n));
const short = (a) => (a && a.length > 10 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a ?? '');
const clock = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const span = (s) => (s >= 3600 ? `${+(s / 3600).toFixed(1)} hours` : s >= 60 ? `${+(s / 60).toFixed(1)} minute${s === 60 ? '' : 's'}` : `${s} seconds`);
const ago = (t, now) => {
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 5) return 'just now';
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86_400)}d ago`;
};
const MISSED = {
  cooldown: ['Cooldown running', 'hot'],
  'caller-cooldown': ['Cooling down', 'hot'],
  'too-late': ['Seen too late', ''],
  'low-quality': ['Flagged by pump.fun', ''],
  'low-followers': ['Too few followers', ''],
  excluded: ['Excluded wallet', ''],
  'pool-low': ['Pool too small', ''],
};
const STEP = { queued: 'Striking', claiming: 'Claiming fees', buying: 'Buying back', bought: 'Burning', burning: 'Burning' };

// ------------------------------------------------------------------ state
let state = null;
let skew = 0;
let firstDraw = true;
let lastStrikeId = 0;
const seen = { strikes: new Set(), callouts: new Set() };
const drawn = { strikes: '', callouts: '' };
const serverNow = () => Date.now() + skew;

// The dial's ticks: sixty of them, all lit when the next callout strikes.
const ticks = [];
{
  const g = $('ticks');
  for (let i = 0; i < 60; i++) {
    const a = (i / 60) * Math.PI * 2 - Math.PI / 2;
    const l = document.createElementNS(NS, 'line');
    const r1 = i % 5 === 0 ? 146 : 149;
    l.setAttribute('x1', (160 + Math.cos(a) * r1).toFixed(2));
    l.setAttribute('y1', (160 + Math.sin(a) * r1).toFixed(2));
    l.setAttribute('x2', (160 + Math.cos(a) * 156).toFixed(2));
    l.setAttribute('y2', (160 + Math.sin(a) * 156).toFixed(2));
    g.append(l);
    ticks.push(l);
  }
}
const ARC = 2 * Math.PI * 130;

// ------------------------------------------------------------------ drawing
let poolShown = 0;
let poolAnim = 0;
function setPool(value) {
  const [int, cents] = usdFmt.format(value).replace('$', '').split('.');
  $('pool-int').textContent = int;
  $('pool-cents').textContent = `.${cents ?? '00'}`;
}
/** Counts the big number from where it is to where it should be. */
function animatePool(to) {
  cancelAnimationFrame(poolAnim);
  const from = poolShown;
  if (matchMedia('(prefers-reduced-motion: reduce)').matches || Math.abs(to - from) < 0.005) { poolShown = to; return setPool(to); }
  const t0 = performance.now();
  const step = (t) => {
    const k = Math.min(1, (t - t0) / 700);
    poolShown = from + (to - from) * (1 - (1 - k) ** 3);
    setPool(poolShown);
    if (k < 1) poolAnim = requestAnimationFrame(step);
  };
  poolAnim = requestAnimationFrame(step);
}

function avatar(c) {
  const el = h('span', { class: 'avatar' });
  const name = c.username || c.wallet || '?';
  let hue = 0;
  for (const ch of c.wallet || name) hue = (hue * 31 + ch.charCodeAt(0)) % 360;
  el.style.background = `hsl(${hue} 38% 20%)`;
  el.style.color = `hsl(${hue} 75% 80%)`;
  el.textContent = name.replace(/[^a-z0-9]/gi, '').slice(0, 1).toUpperCase() || '?';
  if (c.avatar) {
    const img = h('img', { src: c.avatar, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' });
    img.addEventListener('load', () => el.replaceChildren(img));
  }
  return el;
}
const tx = (label, sig) => {
  if (!sig) return null;
  if (state.mode === 'demo') return h('span', { class: 'link', title: 'Demo: not a real transaction' }, label);
  return h('a', { class: 'link', href: `https://solscan.io/tx/${sig}`, target: '_blank', rel: 'noopener noreferrer' }, label, icon('arrow'));
};
const who = (x) => x.username || short(x.wallet);

function strikeRow(s, sym) {
  const busy = STEP[s.status];
  const failed = s.status === 'failed';
  const amount = usd(s.usd) ?? sol(s.sol);
  let title;
  if (failed) title = [h('span', { text: 'Strike failed' })];
  else if (!s.sol) title = [h('span', { text: 'Sizing the buyback…' })];
  else title = [amount, h('span', { text: s.status === 'simulated' ? ' would burn' : busy ? ' buying back' : ' burned' }), s.usd != null ? h('span', { class: 'wide', text: ` · ${sol(s.sol)}` }) : null];
  const sub = failed
    ? s.error || 'Nothing was burned.'
    : `${s.tokens ? `${coins(s.tokens)} ${sym} · ` : ''}struck by ${who(s)}`;
  return h('li', { class: 'row', 'data-id': `s${s.id}` },
    h('span', { class: `badge${failed ? ' bad' : busy ? ' wait' : ''}` }, icon('flame', '')),
    h('div', { class: 'row-main' },
      h('div', { class: 'row-title' }, title),
      h('div', { class: 'row-sub', title: failed ? sub : null, text: sub })),
    h('div', { class: 'row-side' },
      busy ? h('span', { class: 'chip busy', text: busy }) : failed ? h('span', { class: 'chip bad', text: 'Failed' })
        : s.status === 'simulated' ? h('span', { class: 'chip', text: 'Dry run' })
          : h('span', { class: 'links' }, tx('buy', s.buySig), tx('burn', s.burnSig)),
      h('span', { class: 'when', 'data-at': s.at })));
}
function calloutRow(c) {
  const [label, tone] = c.status === 'struck' ? ['Struck', 'struck'] : MISSED[c.reason] ?? ['Missed', ''];
  return h('li', { class: 'row', 'data-id': `c${c.id}` },
    avatar(c),
    h('div', { class: 'row-main' },
      h('div', { class: 'row-title' }, who(c), c.followers != null ? h('span', { class: 'wide', text: ` · ${compact.format(c.followers)} followers` }) : null),
      c.text ? h('div', { class: 'row-text', text: c.text }) : h('div', { class: 'row-sub', text: c.kind === 'update' ? 'Called it out again' : 'Called it out' })),
    h('div', { class: 'row-side' },
      h('span', { class: `chip ${tone}`, text: label }),
      h('span', { class: 'when', 'data-at': c.at })));
}
/** Redraws a list only when something in it changed, and marks the rows that are new since the last draw. */
function drawList(name, el, items, sig, build, empty) {
  if (drawn[name] === sig) return;
  drawn[name] = sig;
  if (items.length === 0) return el.replaceChildren(h('li', { class: 'empty', text: empty }));
  const rows = items.map((it) => {
    const row = build(it);
    if (!firstDraw && !seen[name].has(it.id)) row.classList.add('new');
    seen[name].add(it.id);
    return row;
  });
  const top = el.scrollTop;
  el.replaceChildren(...rows);
  el.scrollTop = top;
}
function stamp() {
  const now = serverNow();
  for (const el of document.querySelectorAll('.when[data-at]')) el.textContent = ago(Number(el.dataset.at), now);
}

let toastTimer = 0;
function toast(text) {
  const el = $('toast');
  el.replaceChildren(icon('flame', ''), h('span', { text }));
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 5200);
}

function draw() {
  const s = state;
  const sym = s.coin.symbol ? `$${s.coin.symbol}` : 'coins';
  const pct = `${+s.rules.burnPct.toFixed(2)}%`;
  document.title = `${s.site.name}: every callout burns ${pct}`;
  $('site-name').textContent = s.site.name;

  // The coin, top right.
  const coin = $('coin');
  coin.hidden = false;
  if (coin.dataset.mint !== s.coin.mint || coin.dataset.image !== (s.coin.image ?? '')) {
    coin.dataset.mint = s.coin.mint;
    coin.dataset.image = s.coin.image ?? '';
    const pic = $('coin-pic');
    pic.replaceChildren(icon('flame', ''));
    if (s.coin.image) {
      const img = h('img', { src: s.coin.image, alt: '', referrerpolicy: 'no-referrer' });
      img.addEventListener('load', () => pic.replaceChildren(img));
    }
    $('coin-mint').textContent = short(s.coin.mint);
  }
  $('coin-sym').textContent = s.coin.symbol ? `$${s.coin.symbol}` : s.coin.name ?? 'Coin';
  const x = $('x-link');
  x.hidden = !/^https:\/\//.test(s.site.x ?? '');
  if (!x.hidden) x.href = s.site.x;
  const mode = $('mode');
  mode.hidden = false;
  mode.dataset.mode = s.mode;
  mode.textContent = s.mode === 'dry-run' ? 'Dry run' : s.mode;

  // What is wrong, if anything, in one line under the bar.
  const banner = $('banner');
  let note = '', warn = false;
  if (!s.health.feed.ok) { note = 'pump.fun is not answering right now. Callouts posted in the meantime are picked up when it is back.'; warn = true; }
  else if (!s.health.chain.ok && s.mode !== 'demo') { note = `The pool cannot be read right now: ${s.health.chain.note}`; warn = true; }
  else if (s.mode === 'demo') note = 'Demo. The callers, the pool and the burns on this page are invented. Set MINT in .env to watch a real coin.';
  else if (s.mode === 'dry-run') note = 'Dry run. These are the real callouts and the real pool; every strike is worked out and shown, and nothing is bought or burned yet.';
  banner.hidden = !note;
  banner.textContent = note;
  banner.classList.toggle('warn', warn);

  // The pool.
  $('eyebrow').textContent = `Creator fee pool${s.coin.symbol ? ` · $${s.coin.symbol}` : ''}`;
  $('pct').textContent = pct;
  $('how-pct').textContent = pct;
  const sub = $('pool-sub');
  if (s.pool) {
    animatePool(s.pool.usd ?? s.pool.sol);
    document.querySelector('.pool .cur').textContent = s.pool.usd == null ? '◎' : '$';
    sub.replaceChildren(h('b', { text: sol(s.pool.sol) }), ` · ${sol(s.pool.waitingSol)} waiting on pump.fun · ${sol(s.pool.walletSol)} claimed`);
  } else sub.textContent = s.wallet ? 'Reading the pool…' : 'No fee wallet set yet.';
  $('next').textContent = s.next ? usd(s.next.usd) ?? sol(s.next.sol) : '—';
  $('next-note').textContent = s.next && s.next.usd != null ? `${sol(s.next.sol)}, bought back and burned` : 'bought back and burned';

  const cta = $('cta');
  if (s.coin.url) { cta.href = s.coin.url; cta.target = '_blank'; } else { cta.href = '#how'; cta.removeAttribute('target'); }

  // Totals.
  const dry = s.mode === 'dry-run';
  $('t-burned-label').textContent = dry ? 'Would have burned' : 'Burned so far';
  $('t-burned').textContent = coins(s.totals.tokens);
  $('t-burned-sub').textContent = `${s.totals.pctOfSupply < 0.01 && s.totals.pctOfSupply > 0 ? '<0.01' : s.totals.pctOfSupply.toFixed(2)}% of supply`;
  $('t-spent').textContent = usd(s.totals.usd) ?? sol(s.totals.sol);
  $('t-spent-sub').textContent = sol(s.totals.sol);
  $('t-strikes').textContent = whole.format(s.totals.strikes);
  $('t-strikes-sub').textContent = `from ${whole.format(s.totals.callouts)} callouts`;
  // The cooldown is per caller unless COOLDOWN_SECONDS makes everyone wait.
  const all = s.rules.cooldownSeconds, own = s.rules.callerCooldownSeconds;
  $('t-cool').textContent = all > 0 ? clock(all) : own > 0 ? clock(own) : 'None';
  $('t-cool-sub').textContent = all > 0 ? 'between strikes' : own > 0 ? 'per caller' : 'every callout strikes';
  $('rule').textContent = all > 0
    ? `Then nobody can strike for ${span(all)}. Callouts posted in that time do not count.${own > all ? ` The caller who struck waits ${span(own)}.` : ''}`
    : own > 0
      ? `Then that caller cools down for ${span(own)} before a callout of theirs can strike again. Everyone else can strike right away.`
      : 'There is no cooldown: every callout strikes.';

  // The two feeds.
  const done = s.strikes.filter((x) => x.status === 'done' || x.status === 'simulated').length;
  $('strikes-count').textContent = s.strikes.length ? `latest ${s.strikes.length}` : '';
  drawList('strikes', $('strikes'), s.strikes, s.strikes.map((x) => `${x.id}:${x.status}:${x.sol}:${x.tokens}`).join('|') + done,
    (x) => strikeRow(x, sym), 'No strikes yet. The first callout lights it.');
  $('callouts-count').textContent = s.callouts.length ? 'last 24 hours' : '';
  const day = s.callouts.filter((c) => c.fresh);
  drawList('callouts', $('callouts'), day, day.map((c) => `${c.id}:${c.status}`).join('|'),
    calloutRow, 'No callouts yet. Be the first to call it out.');
  stamp();

  // A new strike: one ring of light, one line of text.
  const newest = s.strikes[0];
  if (newest && newest.id > lastStrikeId) {
    if (!firstDraw) {
      const dial = $('dial');
      dial.classList.remove('struck');
      void dial.offsetWidth;
      dial.classList.add('struck');
      toast(`${who(newest)} called it out. Burning ${pct} of the pool.`);
    }
    lastStrikeId = newest.id;
  }

  const foot = $('foot-wallet');
  if (s.wallet && s.mode !== 'demo') {
    foot.replaceChildren('Every strike is paid from the fee wallet ',
      h('a', { class: 'mono', href: `https://solscan.io/account/${s.wallet}`, target: '_blank', rel: 'noopener noreferrer', text: short(s.wallet) }),
      '. The pool is the creator fees waiting on pump.fun plus the SOL that wallet has already claimed.');
  } else foot.textContent = 'The pool is the creator fees waiting on pump.fun plus the SOL the fee wallet has already claimed.';

  firstDraw = false;
  tick();
}

/** Under the dial: the callers who struck in the last cooldown, each with the time they have left. */
function drawCooling(s) {
  const box = $('cooling');
  // Only worth showing when the per-caller cooldown is the one that decides.
  const on = s.rules.callerCooldownSeconds > s.rules.cooldownSeconds;
  if (box.hidden === on) box.hidden = !on;
  if (!on) return;
  const now = serverNow();
  const live = (s.cooling ?? []).filter((c) => c.until > now);
  const shown = live.slice(0, 3);
  const more = live.length - shown.length;
  const list = $('cooling-list');
  const key = `${shown.map((c) => c.wallet).join('|')}+${more}`;
  if (list.dataset.key !== key) {
    list.dataset.key = key;
    list.replaceChildren(...(shown.length === 0
      ? [h('span', { class: 'cooling-none', text: 'no one. Any holder can strike.' })]
      : [...shown.map((c) => h('span', { class: 'cool', 'data-until': c.until, title: `${who(c)} can strike again when this runs out` }, h('b', { text: who(c) }), h('span'))),
        more > 0 ? h('span', { class: 'cool more', text: `+${more}` }) : null].filter(Boolean)));
  }
  for (const el of list.querySelectorAll('.cool[data-until]')) {
    const t = clock(Math.ceil((Number(el.dataset.until) - now) / 1000));
    if (el.lastElementChild.textContent !== t) el.lastElementChild.textContent = t;
  }
}

/** The dial, four times a second: ready, burning a strike, counting a cooldown down, or too low to strike. */
function tick() {
  if (!state) return;
  const s = state;
  drawCooling(s);
  const dial = $('dial');
  const left = Math.max(0, (s.hotUntil - serverNow()) / 1000);
  const total = Math.max(1, s.rules.cooldownSeconds);
  const working = s.strikes.find((x) => STEP[x.status]);
  let mode = 'ready', big = 'Ready', small = 'The next callout strikes', frac = 1;
  if (left > 0) {
    mode = 'hot';
    big = clock(Math.ceil(left));
    small = 'Cooling down. Callouts posted now do not strike.';
    frac = Math.min(1, left / total);
  } else if (working) {
    mode = 'hot';
    big = 'Strike';
    small = `${who(working)} called it out`;
  } else if (s.next && !s.next.enough) {
    mode = 'low';
    big = 'Low';
    small = 'The pool is under the smallest buyback. Trading fees refill it.';
    frac = 0;
  }
  if (dial.dataset.state !== mode) dial.dataset.state = mode;
  if ($('dial-big').textContent !== big) $('dial-big').textContent = big;
  if ($('dial-small').textContent !== small) $('dial-small').textContent = small;
  $('arc').style.strokeDashoffset = String(ARC * (1 - frac));
  const lit = mode === 'low' ? 0 : Math.round(frac * 60);
  for (let i = 0; i < 60; i++) ticks[i].classList.toggle('lit', i < lit);
  const step = $('dial-step');
  step.hidden = !working;
  if (working) step.textContent = `${STEP[working.status]}…`;
}

// ------------------------------------------------------------------ loop
let build = null;
function freshen() {
  try {
    if (Date.now() - Number(sessionStorage.getItem('reloaded') ?? 0) < 60_000) return;
    sessionStorage.setItem('reloaded', String(Date.now()));
  } catch { /* no storage here: reload anyway */ }
  location.reload();
}
async function load() {
  try {
    const res = await fetch('/api/state', { cache: 'no-store' });
    if (!res.ok) throw new Error(String(res.status));
    const next = await res.json();
    // The server was updated while this page was open: load the new page, at most once a minute.
    build ??= next.build ?? null;
    if (build && next.build && next.build !== build) freshen();
    skew = next.now - Date.now();
    state = next;
    draw();
  } catch {
    // The server is restarting or the connection dropped: keep what is on screen and ask again.
  }
}
$('coin').addEventListener('click', async () => {
  if (!state) return;
  try {
    await navigator.clipboard.writeText(state.coin.mint);
    const el = $('coin');
    el.classList.add('copied');
    $('coin-ico').firstElementChild.setAttribute('href', '#i-check');
    setTimeout(() => { el.classList.remove('copied'); $('coin-ico').firstElementChild.setAttribute('href', '#i-copy'); }, 1400);
  } catch { /* the clipboard is not available here */ }
});
$('dial').addEventListener('animationend', (e) => { if (e.animationName === 'burst') $('dial').classList.remove('struck'); });

load();
setInterval(load, 3000);
setInterval(tick, 250);
setInterval(stamp, 10_000);
