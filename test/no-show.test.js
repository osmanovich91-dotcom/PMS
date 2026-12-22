const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { openDb } = require('../src/db');
const { createApp } = require('../src/app');

let server, base, now = '2026-12-20T10:00';
const jar = {};
async function call(who, method, url, body) {
  const res = await fetch(base + url, {
    method,
    headers: { 'Content-Type': 'application/json', ...(jar[who] ? { Cookie: jar[who] } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const set = res.headers.get('set-cookie');
  if (set) jar[who] = set.split(';')[0];
  return { status: res.status, body: await res.json().catch(() => null) };
}

before(async () => {
  const app = createApp(openDb(':memory:'), { today: () => now.slice(0, 10), now: () => now });
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
  await call('admin', 'POST', '/api/auth/login', { username: 'admin', password: 'admin123' });
});
after(() => server.close());

test('No show: manual from 23:55, automatic at 23:59, restore puts the guest back', async () => {
  const a = await call('admin', 'POST', '/api/stays', { guestName: 'Late Larry', checkInDate: '2026-12-20', checkOutDate: '2026-12-23', amountUsd: 200, checkInNow: false });
  const b = await call('admin', 'POST', '/api/stays', { guestName: 'Missing Mia', checkInDate: '2026-12-20', checkOutDate: '2026-12-21', checkInNow: false });
  assert.equal(a.status, 200);

  now = '2026-12-20T23:54';
  assert.equal((await call('admin', 'POST', `/api/stays/${a.body.id}/no-show`)).status, 400);
  now = '2026-12-20T23:55';
  const m = await call('admin', 'POST', `/api/stays/${a.body.id}/no-show`);
  assert.equal(m.status, 200);
  assert.equal(m.body.status, 'no_show');

  // Mia is still on the list at 23:58, gone at 23:59.
  now = '2026-12-20T23:58';
  assert.ok((await call('admin', 'GET', '/api/arrivals')).body.items.some((s) => s.id === b.body.id));
  now = '2026-12-20T23:59';
  const list = await call('admin', 'GET', '/api/arrivals');
  assert.equal(list.body.items.filter((s) => s.status === 'reserved').length, 0);
  const ns = await call('admin', 'GET', '/api/no-shows');
  assert.deepEqual(ns.body.items.map((s) => s.guest_name).sort(), ['Late Larry', 'Missing Mia']);
  assert.equal(ns.body.items.find((s) => s.guest_name === 'Missing Mia').no_show_by_name, null);
  assert.equal(ns.body.items.find((s) => s.guest_name === 'Late Larry').no_show_by_name, 'Hotel Owner');

  // Next morning Larry turns up: restore puts him on today's list.
  now = '2026-12-21T09:00';
  const r = await call('admin', 'POST', `/api/stays/${a.body.id}/restore`);
  assert.equal(r.status, 200);
  assert.equal(r.body.status, 'reserved');
  assert.equal(r.body.check_in_date, '2026-12-21');
  // A restored guest can be marked as no-show again straight away.
  const again = await call('admin', 'POST', `/api/stays/${a.body.id}/no-show`);
  assert.equal(again.status, 200, JSON.stringify(again.body));
  // Mia's stay has ended, so she cannot be restored.
  assert.equal((await call('admin', 'POST', `/api/stays/${b.body.id}/restore`)).status, 400);
});
