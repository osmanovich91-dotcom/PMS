const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { openDb } = require('../src/db');
const { createApp } = require('../src/app');

let server, base, today = '2026-12-16';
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
const roomId = (board, number) => board.rooms.find((r) => r.number === number).id;

before(async () => {
  const db = openDb(':memory:');
  const app = createApp(db, { today: () => today, now: () => `${today}T12:00` });
  await new Promise((r) => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

test('requires login and rejects bad passwords', async () => {
  assert.equal((await call('anon', 'GET', '/api/board')).status, 401);
  assert.equal((await call('anon', 'POST', '/api/auth/login', { username: 'admin', password: 'nope' })).status, 401);
  const ok = await call('admin', 'POST', '/api/auth/login', { username: 'admin', password: 'admin123' });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.user.role, 'admin');
});

test('board shows 20 rooms, all available', async () => {
  const { body } = await call('admin', 'GET', '/api/board');
  assert.equal(body.rooms.length, 20);
  assert.deepEqual(body.summary, { total: 20, occupied: 0, available: 20, cleaning: 0, maintenance: 0 });
});

test('admin creates reception account; reception cannot manage staff', async () => {
  const c = await call('admin', 'POST', '/api/users', { username: 'sara', fullName: 'Sara Ali', password: 'secret1', role: 'reception' });
  assert.equal(c.status, 200);
  const bad = await call('admin', 'POST', '/api/users', { username: 'x', fullName: 'X', password: '1', role: 'reception' });
  assert.equal(bad.status, 400);
  assert.ok(bad.body.fields.username && bad.body.fields.password);
  assert.equal((await call('sara', 'POST', '/api/auth/login', { username: 'sara', password: 'secret1' })).status, 200);
  assert.equal((await call('sara', 'GET', '/api/users')).status, 403);
});

test('full guest lifecycle: check-in → red, check-out → blue, mark clean → green', async () => {
  let { body: board } = await call('sara', 'GET', '/api/board');
  const r101 = roomId(board, '101');
  const add = await call('sara', 'POST', '/api/stays', { roomId: r101, guestName: 'Ahmed Mohamed', checkInDate: '2026-12-16', checkOutDate: '2026-12-17', checkOutTime: '11:00', checkInNow: true });
  assert.equal(add.status, 200, JSON.stringify(add.body));
  ({ body: board } = await call('sara', 'GET', '/api/board'));
  const room = board.rooms.find((r) => r.id === r101);
  assert.equal(room.status, 'occupied');
  assert.equal(room.currentStay.guest_name, 'Ahmed Mohamed');
  assert.equal(board.summary.occupied, 1);

  // Can't double-book an occupied room
  const dup = await call('sara', 'POST', '/api/stays', { roomId: r101, guestName: 'Someone Else', checkInDate: '2026-12-16', checkOutDate: '2026-12-18', checkInNow: true });
  assert.equal(dup.status, 409);

  // Edit guest
  const ed = await call('sara', 'PATCH', `/api/stays/${add.body.id}`, { guestName: 'Ahmed M. Mohamed', checkOutDate: '2026-12-16' });
  assert.equal(ed.status, 400, 'checkout must be after checkin');
  assert.equal((await call('sara', 'PATCH', `/api/stays/${add.body.id}`, { guestName: 'Ahmed M. Mohamed' })).status, 200);

  // Today's departures appear when the date arrives
  today = '2026-12-17';
  ({ body: board } = await call('sara', 'GET', '/api/board'));
  assert.equal(board.departures.length, 1);
  assert.equal(board.departures[0].check_out_time, '11:00');

  const out = await call('sara', 'POST', `/api/stays/${add.body.id}/check-out`);
  assert.equal(out.status, 200);
  ({ body: board } = await call('sara', 'GET', '/api/board'));
  assert.equal(board.rooms.find((r) => r.id === r101).status, 'cleaning');

  assert.equal((await call('sara', 'POST', `/api/rooms/${r101}/status`, { action: 'mark_clean' })).status, 200);
  ({ body: board } = await call('sara', 'GET', '/api/board'));
  assert.equal(board.rooms.find((r) => r.id === r101).status, 'available');
});

test('reservation shows in today check-ins and can be checked in', async () => {
  let { body: board } = await call('sara', 'GET', '/api/board');
  const r102 = roomId(board, '102');
  const res = await call('sara', 'POST', '/api/stays', { roomId: r102, guestName: 'Lina Hassan', checkInDate: '2026-12-18', checkOutDate: '2026-12-20', checkInNow: false });
  assert.equal(res.status, 200);
  ({ body: board } = await call('sara', 'GET', '/api/board'));
  assert.equal(board.arrivals.length, 0);
  assert.equal((await call('sara', 'POST', `/api/stays/${res.body.id}/check-in`)).status, 400, 'too early');
  // overlapping reservation blocked
  assert.equal((await call('sara', 'POST', '/api/stays', { roomId: r102, guestName: 'Clash Guest', checkInDate: '2026-12-19', checkOutDate: '2026-12-21', checkInNow: false })).status, 409);
  today = '2026-12-18';
  ({ body: board } = await call('sara', 'GET', '/api/board'));
  assert.equal(board.arrivals.length, 1);
  assert.equal(board.arrivals[0].room_number, '102');
  assert.equal((await call('sara', 'POST', `/api/stays/${res.body.id}/check-in`)).status, 200);
  ({ body: board } = await call('sara', 'GET', '/api/board'));
  assert.equal(board.rooms.find((r) => r.id === r102).status, 'occupied');
  assert.equal(board.arrivals.length, 0);
});

test('room change moves guest and sends old room to cleaning', async () => {
  let { body: board } = await call('sara', 'GET', '/api/board');
  const stay = board.rooms.find((r) => r.number === '102').currentStay;
  const r103 = roomId(board, '103');
  assert.equal((await call('sara', 'POST', `/api/stays/${stay.id}/move`, { roomId: r103 })).status, 200);
  ({ body: board } = await call('sara', 'GET', '/api/board'));
  assert.equal(board.rooms.find((r) => r.number === '102').status, 'cleaning');
  assert.equal(board.rooms.find((r) => r.number === '103').status, 'occupied');
  assert.equal(board.rooms.find((r) => r.number === '103').currentStay.guest_name, 'Lina Hassan');
});

test('maintenance: cannot set on occupied room; returns to green or cleaning', async () => {
  const { body: board } = await call('sara', 'GET', '/api/board');
  assert.equal((await call('sara', 'POST', `/api/rooms/${roomId(board, '103')}/status`, { action: 'start_maintenance' })).status, 409);
  const r104 = roomId(board, '104');
  assert.equal((await call('sara', 'POST', `/api/rooms/${r104}/status`, { action: 'start_maintenance', note: 'AC repair' })).status, 200);
  const blocked = await call('sara', 'POST', '/api/stays', { roomId: r104, guestName: 'Test Guest', checkInDate: today, checkOutDate: '2026-12-25', checkInNow: true });
  assert.equal(blocked.status, 409);
  const done = await call('sara', 'POST', `/api/rooms/${r104}/status`, { action: 'end_maintenance', next: 'available' });
  assert.equal(done.body.status, 'available');
});

test('history records who did what', async () => {
  const { body } = await call('admin', 'GET', '/api/history?limit=100');
  const actions = body.items.map((h) => h.action);
  for (const a of ['check_in', 'check_out', 'mark_clean', 'room_change', 'reservation', 'maintenance_start', 'maintenance_end', 'edit_guest', 'user_create']) {
    assert.ok(actions.includes(a), `missing ${a}`);
  }
  const checkIn = body.items.find((h) => h.action === 'check_in');
  assert.equal(checkIn.user_name, 'Sara Ali');
});

test('cannot disable the last admin; disabled staff are logged out', async () => {
  const { body: users } = await call('admin', 'GET', '/api/users');
  const admin = users.find((u) => u.username === 'admin');
  const sara = users.find((u) => u.username === 'sara');
  assert.equal((await call('admin', 'PATCH', `/api/users/${admin.id}`, { role: 'reception' })).status, 409);
  assert.equal((await call('admin', 'PATCH', `/api/users/${sara.id}`, { active: false })).status, 200);
  assert.equal((await call('sara', 'GET', '/api/board')).status, 401);
});

test('admin customizes an employee: name, username, title, permissions; then removes them', async () => {
  const c = await call('admin', 'POST', '/api/users', { username: 'omar', fullName: 'Omar Said', title: 'Night shift', password: 'secret1', role: 'reception', permissions: ['checkin'] });
  assert.equal(c.status, 200);
  assert.deepEqual(c.body.permissions, ['checkin']);
  assert.equal((await call('omar', 'POST', '/api/auth/login', { username: 'omar', password: 'secret1' })).status, 200);
  const { body: board } = await call('omar', 'GET', '/api/board');
  const r = board.rooms.find((x) => x.status === 'available' && !x.currentStay && !x.nextReservation && !x.arrivalToday);
  // allowed: check in; not allowed: maintenance, history
  const st = await call('omar', 'POST', '/api/stays', { roomId: r.id, guestName: 'Perm Test', checkInDate: today, checkOutDate: '2026-12-30', checkInNow: true });
  assert.equal(st.status, 200);
  assert.equal((await call('omar', 'POST', `/api/stays/${st.body.id}/check-out`)).status, 403);
  assert.equal((await call('omar', 'GET', '/api/history')).status, 403);
  assert.deepEqual((await call('omar', 'GET', `/api/rooms/${r.id}`)).body.history, []);
  // admin grants checkout and renames
  const up = await call('admin', 'PATCH', `/api/users/${c.body.id}`, { permissions: ['checkin', 'checkout'], fullName: 'Omar S. Said', username: 'omar.s', title: '' });
  assert.equal(up.status, 200, JSON.stringify(up.body));
  assert.equal(up.body.username, 'omar.s');
  assert.equal((await call('omar', 'POST', `/api/stays/${st.body.id}/check-out`)).status, 200);
  // username clash
  assert.equal((await call('admin', 'PATCH', `/api/users/${c.body.id}`, { username: 'admin' })).status, 409);
  // remove
  assert.equal((await call('admin', 'DELETE', `/api/users/${c.body.id}`)).status, 200);
  assert.equal((await call('omar', 'GET', '/api/board')).status, 401);
  const { body: users } = await call('admin', 'GET', '/api/users');
  assert.ok(!users.some((u) => u.id === c.body.id));
  // history keeps the name of removed staff
  const { body: h } = await call('admin', 'GET', '/api/history?limit=200');
  assert.ok(h.items.some((x) => x.user_name === 'Omar S. Said' && x.action === 'check_out'));
});

test('check-in list shows expected and arrived guests for a date', async () => {
  const { body: board } = await call('admin', 'GET', '/api/board');
  const free = board.rooms.filter((x) => x.status === 'available');
  await call('admin', 'POST', '/api/stays', { roomId: free[0].id, guestName: 'Future Guest', checkInDate: '2026-12-24', checkOutDate: '2026-12-26', checkInNow: false });
  const exp = await call('admin', 'GET', '/api/arrivals?date=2026-12-24');
  assert.equal(exp.body.date, '2026-12-24');
  assert.ok(exp.body.items.some((s) => s.guest_name === 'Future Guest' && s.status === 'reserved'));
  const t = await call('admin', 'GET', '/api/arrivals');
  assert.equal(t.body.date, today);
  assert.ok(t.body.items.some((s) => s.guest_name === 'Perm Test' && s.status !== 'reserved'));
});

test('staff can change their own password', async () => {
  assert.equal((await call('admin', 'POST', '/api/me/password', { currentPassword: 'wrong', newPassword: 'newpass1' })).status, 400);
  assert.equal((await call('admin', 'POST', '/api/me/password', { currentPassword: 'admin123', newPassword: 'newpass1' })).status, 200);
  assert.equal((await call('x', 'POST', '/api/auth/login', { username: 'admin', password: 'newpass1' })).status, 200);
});

test('expected guest without a room: amount in USD, room assigned at check-in, payments in several currencies', async () => {
  const add = await call('admin', 'POST', '/api/stays', { guestName: 'Lina Hassan', checkInDate: today, checkOutDate: '2026-12-31', amountUsd: '450.5', checkInNow: false });
  assert.equal(add.status, 200, JSON.stringify(add.body));
  assert.equal(add.body.room_id, null);
  assert.equal(add.body.amount_usd, 450.5);
  const list = await call('admin', 'GET', '/api/arrivals');
  const row = list.body.items.find((x) => x.id === add.body.id);
  assert.ok(row && row.room_number === null);
  // check-in needs a room
  assert.equal((await call('admin', 'POST', `/api/stays/${add.body.id}/check-in`, {})).status, 400);
  const { body: board } = await call('admin', 'GET', '/api/board');
  const free = board.rooms.find((r) => r.status === 'available' && !r.nextReservation && !r.arrivalToday);
  const ci = await call('admin', 'POST', `/api/stays/${add.body.id}/check-in`, {
    roomId: free.id, payments: [{ amount: '200', currency: 'USD' }, { amount: 5000, currency: 'egp', note: 'cash' }, { amount: '', currency: 'EUR' }],
  });
  assert.equal(ci.status, 200, JSON.stringify(ci.body));
  assert.equal(ci.body.room_id, free.id);
  assert.deepEqual(ci.body.payments.map((p) => `${p.amount} ${p.currency}`), ['200 USD', '5000 EGP']);
  // later card payment; bad currency rejected
  assert.equal((await call('admin', 'POST', `/api/stays/${add.body.id}/payments`, { amount: 50, currency: 'CARD' })).status, 200);
  assert.equal((await call('admin', 'POST', `/api/stays/${add.body.id}/payments`, { amount: 5, currency: 'JPY' })).status, 400);
  assert.equal((await call('admin', 'POST', `/api/stays/${add.body.id}/payments`, { amount: -5, currency: 'USD' })).status, 400);
  const room = (await call('admin', 'GET', `/api/rooms/${free.id}`)).body;
  assert.equal(room.room.status, 'occupied');
  assert.equal(room.stays[0].payments.length, 3);
  // edit amount
  const ed = await call('admin', 'PATCH', `/api/stays/${add.body.id}`, { amountUsd: 500 });
  assert.equal(ed.body.amount_usd, 500);
  const { body: h } = await call('admin', 'GET', '/api/history?limit=10');
  assert.ok(h.items.some((x) => x.action === 'payment' && x.details.includes('5000.00 EGP')));
});

test('unassigned reservation can get a room via change room', async () => {
  const add = await call('admin', 'POST', '/api/stays', { guestName: 'No Room Yet', checkInDate: '2026-12-25', checkOutDate: '2026-12-26', checkInNow: false });
  const { body: board } = await call('admin', 'GET', '/api/board');
  const r = board.rooms.find((x) => x.status === 'available' && !x.currentStay && !x.nextReservation && !x.arrivalToday);
  const mv = await call('admin', 'POST', `/api/stays/${add.body.id}/move`, { roomId: r.id });
  assert.equal(mv.status, 200, JSON.stringify(mv.body));
  assert.equal(mv.body.room_id, r.id);
  assert.equal((await call('admin', 'POST', `/api/stays/${add.body.id}/cancel`)).status, 200);
});

test('Booking.com import adds reservations and skips duplicates', async () => {
  const rows = [
    { ref: '4123456789', guestName: 'Import One', checkInDate: '2026-12-28', checkOutDate: '2026-12-30', amountUsd: 320, notes: 'Booking.com #4123456789' },
    { ref: '4123456790', guestName: 'Import Two', checkInDate: '2026-12-29', checkOutDate: '2026-12-28' },
  ];
  const a = await call('admin', 'POST', '/api/import', { rows });
  assert.equal(a.body.added, 1);
  assert.equal(a.body.skipped[0].reason, 'Check-out is not after check-in');
  const b = await call('admin', 'POST', '/api/import', { rows });
  assert.equal(b.body.added, 0);
  assert.equal(b.body.skipped[0].reason, 'Already imported');
  const list = await call('admin', 'GET', '/api/arrivals?date=2026-12-28');
  const s = list.body.items.find((x) => x.booking_ref === '4123456789');
  assert.ok(s && s.amount_usd === 320 && s.room_id === null);
});
