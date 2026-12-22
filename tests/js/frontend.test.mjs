// Frontend logic that needs no browser. Run with `npm test` (Node's own runner).

import test from 'node:test';
import assert from 'node:assert/strict';

globalThis.location = { origin: 'http://stratum1.local' };

const JS = new URL('../../stratumtap/static/js/', import.meta.url);
const { Api } = await import(new URL('api.js', JS));
const F = await import(new URL('format.js', JS));
const { HistoryPanels } = await import(new URL('components/history.js', JS));

/** A promise that only settles when *signal* aborts, like a stalled socket. */
const stalled = (signal) => new Promise((_, reject) => {
  const fail = () => reject(signal.reason);
  if (signal.aborted) fail();
  else signal.addEventListener('abort', fail, { once: true });
});

function makeApi(fetchImpl, clock) {
  globalThis.fetch = fetchImpl;
  const api = new Api(clock);
  api.timeoutMs = 20;
  return api;
}

// Without this a hang would end the run with "pending promise" and no test name.
const within = (p, ms = 1000) => {
  let timer;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('request never settled')), ms);
  });
  return Promise.race([p, limit]).finally(() => clearTimeout(timer));
};

test('a server that never answers is reported as a timeout', async () => {
  const api = makeApi((_, { signal }) => stalled(signal));
  await assert.rejects(within(api.getStatus()), { name: 'ApiError', message: 'request timed out' });
});

test('a response that stalls in the body also times out', async () => {
  for (const ok of [true, false]) {
    const api = makeApi(async (_, { signal }) => ({
      ok, status: ok ? 200 : 503, json: () => stalled(signal), text: () => stalled(signal),
    }));
    await assert.rejects(within(api.getStatus()), { message: 'request timed out' });
    await assert.rejects(within(api.getRawTracking()), { message: 'request timed out' });
  }
});

test('a refused connection is still a network error', async () => {
  const api = makeApi(async () => { throw new TypeError('Failed to fetch'); });
  await assert.rejects(api.getStatus(), { message: 'network error' });
});

test('an HTTP error keeps its status and detail', async () => {
  const api = makeApi(async () => ({ ok: false, status: 503, json: async () => ({ detail: 'busy' }) }));
  await assert.rejects(api.getStatus(), { message: 'busy', status: 503 });
});

test('body reading time is not charged to the clock exchange', async () => {
  let sample;
  const api = makeApi(async () => ({
    ok: true,
    status: 200,
    json: async () => {
      await new Promise((r) => { setTimeout(r, 60); });
      return { server: { t_recv: 1, t_send: 2 } };
    },
  }), { addSample: (...a) => { sample = a; } });
  api.timeoutMs = 1000;
  await api.getStatus();
  assert.ok(sample[3] - sample[0] < 40, `t3 - t0 was ${sample[3] - sample[0]} ms`);
});

test('changing the history range while loading ends on the new range', async () => {
  const calls = [];
  const panels = Object.assign(Object.create(HistoryPanels.prototype), {
    rangeS: 3600,
    loading: false,
    loadId: 0,
    rangeButtons: [],
    status: {},
    grid: { clientWidth: 720 },
    ctx: {
      store: { set() {} },
      api: { getHistory: (s) => new Promise((resolve, reject) => { calls.push({ s, resolve, reject }); }) },
    },
    redraw() {},
  });
  const reply = (s) => ({ columns: ['t'], rows: [[s]], interval_s: 5 });

  const first = panels.load();
  panels.setRange(86400);
  assert.deepEqual(calls.map((c) => c.s), [3600, 86400]);
  calls[1].resolve(reply(86400));
  await new Promise(setImmediate);
  calls[0].resolve(reply(3600));      // the old answer arrives last
  await first;
  assert.deepEqual(panels.rows, [[86400]]);
});

test('satellite health follows the gpsd values', () => {
  assert.equal(F.satHealth(0), 'unknown');
  assert.equal(F.satHealth(1), 'OK');
  assert.equal(F.satHealth(2), 'unhealthy');
  assert.equal(F.satHealth(null), F.DASH);
});

test('degrees-minutes-seconds carry instead of showing 60 seconds', () => {
  const dms = (v, axis = 'lat') => F.latLonDMS(v, axis).replace(/\s/g, ' ');
  assert.equal(dms(10 + 59.996 / 3600), '10° 01′ 0.00″ N');
  assert.equal(dms(-(10 + 59 / 60 + 59.999 / 3600), 'lon'), '11° 00′ 0.00″ W');
  assert.equal(dms(51.4779), '51° 28′ 40.44″ N');
});
