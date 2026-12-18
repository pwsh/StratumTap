// Boot: theme, header wiring, hash router, the poll loop.
//
// Views export mount(root, ctx) → unmount(). Exactly one view is mounted at a
// time and its unmount() is always called before the next mount, so timers,
// observers and store subscriptions never leak between routes.

import Api from './api.js';
import ClockSync from './clock.js';
import Store from './store.js';
import Scheduler from './refresh.js';
import Recorder from './recorder.js';
import { el, clear } from './components/tiles.js';
import { assess } from './health.js';
import * as F from './format.js';

const ROUTES = {
  '#/': () => import('./views/dashboard.js'),
  '#/detail': () => import('./views/detail.js'),
};

const store = new Store();
const clock = new ClockSync();
const api = new Api(clock);
const recorder = new Recorder(store.settings.recordCap);
const ctx = { api, store, clock, recorder, config: null, health: null };

// The header controls exist twice: inline on wide screens and, with suffixed ids,
// in the settings popover on narrow ones.
const COPIES = ['', '-narrow'];
const copiesOf = (id) => COPIES.map((s) => document.getElementById(id + s)).filter(Boolean);

let currentUnmount = null;
let currentRoute = null;
let scheduler = null;

// --------------------------------------------------------------------- theme

function applyTheme() {
  const t = store.settings.theme;
  if (t === 'auto') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.setAttribute('data-theme', t);
  for (const btn of copiesOf('theme-btn')) {
    const icon = t === 'auto' ? '◐' : t === 'dark' ? '☾' : '☀';
    btn.textContent = btn.id.endsWith('-narrow') ? `${icon} Theme: ${t}` : icon;
    btn.title = `Theme: ${t} (click to change)`;
    btn.setAttribute('aria-label', `Theme: ${t}. Click to change.`);
  }
}

function cycleTheme() {
  const order = ['auto', 'light', 'dark'];
  const next = order[(order.indexOf(store.settings.theme) + 1) % order.length];
  store.set({ theme: next });
  applyTheme();
}

// -------------------------------------------------------------------- header

function buildHeader() {
  const header = document.getElementById('app-header');
  clear(header);

  const bar = el('header.header-bar');

  bar.append(el('div.brand',
    el('h1', { text: 'StratumTap' }),
    el('span.host', { id: 'hostname', text: '' })));

  const nav = el('nav.nav', { 'aria-label': 'Views' },
    el('a', { href: '#/', id: 'nav-dash' }, 'Dashboard'),
    el('a', { href: '#/detail', id: 'nav-detail' }, 'Detail'));
  bar.append(nav);

  bar.append(el('span.header-spacer'));

  // --- polling controls: inline from 701 px up, in the popover below that
  const refreshSel = () => el('select.ctl', {
    id: 'refresh-select', 'aria-label': 'Refresh interval',
    onchange: (e) => {
      store.userSetRefresh = true;
      store.set({ refreshS: Number(e.target.value) });
      if (scheduler) scheduler.reschedule();
    },
  });

  const pauseBtn = () => el('button.btn.btn-icon', {
    type: 'button', id: 'pause-btn',
    onclick: () => {
      store.set({ paused: !store.settings.paused });
      updatePause();
      if (scheduler) scheduler.reschedule();
    },
  });

  const refreshBtn = (label) => el('button.btn.btn-icon', {
    type: 'button', id: 'refresh-btn', title: 'Refresh now', 'aria-label': 'Refresh now',
    onclick: () => scheduler && scheduler.refreshNow(),
  }, label);

  const meta = () => el('span.refresh-meta', { id: 'refresh-meta', text: '—' });

  const conn = el('div.conn', {
    id: 'conn', dataset: { state: 'init' },
    role: 'status', 'aria-live': 'polite',
  }, el('span.dot', { 'aria-hidden': 'true' }), el('span.txt', { text: 'connecting…' }));

  bar.append(el('div.controls.primary', refreshSel(), pauseBtn(), refreshBtn('↻')),
    conn, el('div.controls.primary', meta()));

  // --- secondary controls: inline on wide screens, in a popover on narrow ones
  const secondary = () => [
    el('label.switch', { title: 'Show server time corrected for measured network delay' },
      el('input', {
        type: 'checkbox', id: 'correction-cb', checked: store.settings.correction,
        onchange: (e) => store.set({ correction: e.target.checked }),
      }),
      'Correct for network delay'),
    el('span.field',
      el('label', { for: 'units-select', text: 'Units' }),
      el('select.ctl', {
        id: 'units-select',
        onchange: (e) => store.set({ units: e.target.value }),
      },
      ...['metric', 'imperial', 'nautical'].map((u) => el('option', {
        value: u, selected: store.settings.units === u,
      }, u)))),
    el('label.switch', { title: 'Stop polling while this tab is in the background' },
      el('input', {
        type: 'checkbox', id: 'hidden-cb', checked: store.settings.pauseWhenHidden,
        onchange: (e) => store.set({ pauseWhenHidden: e.target.checked }),
      }),
      'Pause when hidden'),
    el('button.btn.btn-icon', {
      type: 'button', id: 'theme-btn', onclick: cycleTheme,
    }, '◐'),
  ];

  const wide = el('div.controls.only-wide', ...secondary());
  const popover = el('details.settings.only-narrow',
    el('summary', { 'aria-label': 'Settings' }, '⚙'),
    el('div.popover',
      el('div.popover-polling',
        el('span.field', el('label', { for: 'refresh-select', text: 'Refresh every' }), refreshSel()),
        pauseBtn(), refreshBtn('↻ Refresh now'), meta()),
      ...secondary()));
  // Two DOM copies of the same controls would fight over ids; the narrow copy
  // gets suffixed ids and both write to the same store, which re-renders both.
  for (const node of popover.querySelectorAll('[id]')) node.id += '-narrow';
  document.addEventListener('click', (e) => { if (!popover.contains(e.target)) popover.open = false; });
  popover.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !popover.open) return;
    popover.open = false;
    popover.querySelector('summary').focus();
  });
  for (const node of popover.querySelectorAll('label[for]')) node.setAttribute('for', node.getAttribute('for') + '-narrow');

  bar.append(wide, popover);
  header.append(bar);

  populateRefreshChoices();
  updatePause();
  applyTheme();
}

function populateRefreshChoices() {
  for (const sel of copiesOf('refresh-select')) {
    clear(sel);
    for (const s of store.refreshChoices()) {
      sel.append(el('option', { value: String(s), selected: store.settings.refreshS === s }, `${s} s`));
    }
    sel.append(el('option', { value: '0', selected: store.settings.refreshS === 0 }, 'Off'));
  }
}

function updatePause() {
  const p = store.settings.paused;
  for (const btn of copiesOf('pause-btn')) {
    const icon = p ? '▶' : '⏸';
    btn.title = p ? 'Resume polling' : 'Pause polling';
    btn.textContent = btn.id.endsWith('-narrow') ? `${icon} ${p ? 'Resume' : 'Pause'}` : icon;
    btn.classList.toggle('is-on', p);
    btn.setAttribute('aria-label', btn.title);
  }
}

function syncSecondaryControls() {
  for (const suffix of COPIES) {
    const c = document.getElementById('correction-cb' + suffix);
    if (c) c.checked = store.settings.correction;
    const u = document.getElementById('units-select' + suffix);
    if (u) u.value = store.settings.units;
    const h = document.getElementById('hidden-cb' + suffix);
    if (h) h.checked = store.settings.pauseWhenHidden;
  }
  for (const sel of copiesOf('refresh-select')) sel.value = String(store.settings.refreshS);
}

const CONN_TEXT = {
  init: 'connecting…', ok: 'connected', degraded: 'degraded', failing: 'no data',
};

function renderConnection() {
  const conn = document.getElementById('conn');
  if (!conn) return;
  const state = store.connection;
  if (conn.dataset.state !== state) conn.dataset.state = state;
  const txt = conn.querySelector('.txt');
  const label = state === 'degraded' && store.lastError ? 'degraded' : CONN_TEXT[state] || state;
  if (txt.textContent !== label) txt.textContent = label;
}

// -------------------------------------------------------------------- health

const ICON_COLOR = { good: '#0ca30c', warning: '#fab219', critical: '#d03b3b', neutral: '#898781' };

function buildVerdict() {
  // Only the headline is a live region: the detail carries numbers that change
  // on every poll and would be read out constantly.
  document.getElementById('verdict').append(
    el('span.mark', { 'aria-hidden': 'true' }),
    el('p.text', el('strong.headline', { role: 'status' }), ' ', el('span.detail')),
    el('button.btn.btn-sm', {
      type: 'button', hidden: true, onclick: () => scheduler && scheduler.refreshNow(),
    }, 'Retry'));
}

function idleReason() {
  if (store.settings.paused) return 'Updates paused';
  if (store.settings.refreshS === 0) return 'Auto-refresh is off';
  if (store.settings.pauseWhenHidden && document.hidden) return 'Updates paused while hidden';
  return null;
}

/** Verdict strip, tab title, tab icon and the "last known values" state. */
function renderHealth() {
  const prev = ctx.health;
  const h = assess({
    status: store.status,
    connection: store.connection,
    ageS: store.statusAt == null ? null : (Date.now() - store.statusAt) / 1000,
    refreshS: store.settings.refreshS,
    idle: idleReason(),
  });
  ctx.health = h;

  const box = document.getElementById('verdict');
  const put = (sel, text) => {
    const node = box.querySelector(sel);
    if (node.textContent !== text) node.textContent = text;
  };
  put('.headline', h.headline);
  put('.detail', h.detail);
  box.querySelector('button').hidden = store.connection !== 'failing';

  const name = `${(store.config && store.config.hostname) || 'stratumtap'} · StratumTap`;
  const title = h.short ? `${h.short} · ${name}` : name;
  if (document.title !== title) document.title = title;

  if (!prev || prev.level !== h.level) {
    box.dataset.level = h.level;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><circle cx="16" cy="16" r="13" fill="${ICON_COLOR[h.level]}"/></svg>`;
    document.querySelector('link[rel="icon"]').href = `data:image/svg+xml,${encodeURIComponent(svg)}`;
  }
  if (!prev || prev.stale !== h.stale) {
    document.getElementById('view').classList.toggle('is-stale', h.stale);
    store.emit('health');
  }
}

function renderRefreshMeta(sched) {
  if (!sched) return;
  const age = sched.ageS();
  const cd = sched.countdownS();
  const parts = [];
  if (sched.inFlight) parts.push('updating…');
  else if (age != null) parts.push(`updated ${age < 0.15 ? 'just now' : F.duration(age) + ' ago'}`);
  else parts.push('no data yet');
  if (store.settings.paused) parts.push('paused');
  else if (store.settings.refreshS === 0) parts.push('auto-refresh off');
  else if (cd != null && !sched.inFlight) parts.push(`next in ${cd.toFixed(1)} s`);
  const text = parts.join(' · ');
  for (const meta of copiesOf('refresh-meta')) {
    if (meta.dataset.text === text) continue;
    meta.dataset.text = text;
    clear(meta);
    meta.append(el('span', { text: parts[0] }));
    if (parts.length > 1) meta.append(el('span.cd', { text: ` · ${parts.slice(1).join(' · ')}` }));
  }
}

// --------------------------------------------------------------------- router

async function route() {
  const hash = location.hash || '#/';
  const key = ROUTES[hash] ? hash : '#/';
  if (key !== hash) { location.replace(key); return; }
  if (key === currentRoute) return;

  if (currentUnmount) {
    try { currentUnmount(); } catch (err) { console.error('unmount', err); }
    currentUnmount = null;
  }
  currentRoute = key;

  for (const a of document.querySelectorAll('.nav a')) {
    if (a.getAttribute('href') === key) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }

  const main = document.getElementById('view');
  clear(main);
  main.setAttribute('aria-busy', 'true');
  try {
    const mod = await ROUTES[key]();
    currentUnmount = mod.mount(main, ctx);
  } catch (err) {
    console.error('view failed', err);
    main.append(el('div.banner', el('span.mark'), el('span.grow', { text: `View failed to load: ${err.message || err}` })));
  } finally {
    main.removeAttribute('aria-busy');
  }
}

// ----------------------------------------------------------------- poll loop

async function poll({ signal } = {}) {
  const data = await api.getStatus({ signal });
  store.setStatus(data, Date.now());
  recorder.add(data, Date.now());
}

async function boot() {
  buildHeader();
  buildVerdict();
  renderHealth();
  syncSecondaryControls();

  // Config first: it supplies the hostname, the tile URL and the refresh choices.
  try {
    const cfg = await api.getConfig();
    ctx.config = cfg;
    store.setConfig(cfg);
    populateRefreshChoices();
    const host = document.getElementById('hostname');
    if (host) {
      host.textContent = cfg.hostname || '';
      host.title = `${cfg.hostname || ''} · stratumtap ${cfg.version || ''}${cfg.demo ? ' · demo data' : ''}`;
    }
  } catch (err) {
    console.warn('config unavailable', err);
  }

  scheduler = new Scheduler(poll, {
    store,
    onTick: (s) => renderRefreshMeta(s),
  });
  ctx.scheduler = scheduler;

  store.subscribe((_s, reason) => {
    if (reason === 'health') return;
    renderConnection();
    renderHealth();
    if (reason === 'settings') syncSecondaryControls();
  });

  window.addEventListener('hashchange', route);
  await route();
  scheduler.start();
  setInterval(renderHealth, 1000);   // data goes stale without any store event
}

window.addEventListener('beforeunload', () => {
  if (scheduler) scheduler.stop();
  if (currentUnmount) { try { currentUnmount(); } catch { /* leaving anyway */ } }
});

boot().catch((err) => {
  console.error('boot failed', err);
  const main = document.getElementById('view');
  if (main) {
    main.append(el('div.banner', el('span.mark'),
      el('span.grow', { text: `Startup failed: ${err.message || err}` })));
  }
});
