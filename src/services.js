// Business rules for rooms, stays (guests), staff and history.
// Route handlers stay thin; everything that changes data goes through here.
const bcrypt = require('bcryptjs');
const { z } = require('zod');
const { tx } = require('./db');

class AppError extends Error {
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD').refine((s) => !isNaN(Date.parse(s)), 'Invalid date');
const TIME = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM');
const NAME = z.string().trim().min(2, 'Name is too short').max(100);

const AMOUNT = z.union([z.number(), z.string()]).optional().transform((v, ctx) => {
  if (v === undefined || v === null || String(v).trim() === '') return 0;
  const n = Math.round(Number(v) * 100) / 100;
  if (!Number.isFinite(n) || n < 0 || n > 1e7) { ctx.addIssue({ code: 'custom', message: 'Enter a valid amount' }); return z.NEVER; }
  return n;
});
const CURRENCIES = ['USD', 'EUR', 'EGP', 'GBP', 'CARD', 'OTHER'];
const PAYMENT = z.object({
  amount: z.union([z.number(), z.string()]),
  currency: z.string().transform((c) => c.toUpperCase()).pipe(z.enum(CURRENCIES, { message: 'Choose a payment currency' })),
  note: z.string().trim().max(200).optional().default(''),
});
const PAYMENTS = z.array(PAYMENT).max(10).optional().default([]);

const stayInput = z.object({
  roomId: z.coerce.number().int().positive().nullable().optional(),
  amountUsd: AMOUNT,
  payments: PAYMENTS,
  guestName: NAME,
  phone: z.string().trim().max(40).optional().default(''),
  notes: z.string().trim().max(500).optional().default(''),
  checkInDate: DATE,
  checkOutDate: DATE,
  checkOutTime: TIME.default('12:00'),
  checkInNow: z.boolean().default(true),
});

const stayUpdate = z.object({
  guestName: NAME.optional(),
  phone: z.string().trim().max(40).optional(),
  notes: z.string().trim().max(500).optional(),
  checkInDate: DATE.optional(),
  checkOutDate: DATE.optional(),
  checkOutTime: TIME.optional(),
  amountUsd: AMOUNT,
});

// What a reception account may do. Admins can always do everything, plus manage staff.
const PERMISSIONS = {
  checkin: 'Add guests & check in',
  checkout: 'Check guests out',
  edit_guests: 'Edit guests, change rooms, cancel reservations',
  housekeeping: 'Mark rooms clean / send to cleaning',
  maintenance: 'Set and finish maintenance',
  history: 'View room history',
};
const PERM_KEYS = Object.keys(PERMISSIONS);
const USERNAME = z.string().trim().min(3, 'At least 3 characters').max(30).regex(/^[a-zA-Z0-9._-]+$/, 'Letters, numbers, . _ - only');
const PERMS = z.array(z.enum(PERM_KEYS)).max(PERM_KEYS.length);

const userInput = z.object({
  username: USERNAME,
  fullName: NAME,
  title: z.string().trim().max(60).optional().default(''),
  password: z.string().min(6, 'At least 6 characters').max(100),
  role: z.enum(['admin', 'reception']),
  permissions: PERMS.optional().default(PERM_KEYS),
});

const userUpdate = z.object({
  username: USERNAME.optional(),
  fullName: NAME.optional(),
  title: z.string().trim().max(60).optional(),
  password: z.string().min(6, 'At least 6 characters').max(100).optional().or(z.literal('').transform(() => undefined)),
  role: z.enum(['admin', 'reception']).optional(),
  active: z.boolean().optional(),
  permissions: PERMS.optional(),
});

function permissionsOf(u) {
  if (!u) return [];
  if (u.role === 'admin') return PERM_KEYS;
  try { return JSON.parse(u.permissions || '[]').filter((p) => PERM_KEYS.includes(p)); } catch { return []; }
}
function can(u, perm) { return permissionsOf(u).includes(perm); }
function requirePerm(u, perm) {
  if (!can(u, perm)) throw new AppError(403, `Your account is not allowed to: ${PERMISSIONS[perm].toLowerCase()}. Ask the admin.`);
}

function parse(schema, data) {
  const r = schema.safeParse(data ?? {});
  if (!r.success) {
    const fields = {};
    for (const i of r.error.issues) fields[i.path.join('.') || '_'] = i.message;
    throw new AppError(400, 'Please check the highlighted fields', fields);
  }
  return r.data;
}

function localToday(now = new Date()) {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

// Hotel wall-clock time as 'YYYY-MM-DDTHH:MM' in the hotel's time zone.
const HOTEL_TZ = process.env.HOTEL_TZ || 'Africa/Cairo';
function hotelNow(date = new Date(), timeZone = HOTEL_TZ) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(date).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}

function createServices(db, { today = () => hotelNow().slice(0, 10), now } = {}) {
  // Clock used for no-shows; when only "today" is given (tests), use that day at the current hotel time.
  const clock = now || (() => `${today()}T${hotelNow().slice(11)}`);
  const q = {
    room: db.prepare('SELECT * FROM rooms WHERE id = ?'),
    stay: db.prepare('SELECT * FROM stays WHERE id = ?'),
    setRoom: db.prepare("UPDATE rooms SET status = ?, status_note = ?, updated_at = datetime('now') WHERE id = ?"),
    log: db.prepare('INSERT INTO history (room_id, stay_id, user_id, action, details) VALUES (?, ?, ?, ?, ?)'),
    overlap: db.prepare(`
      SELECT id, guest_name, check_in_date, check_out_date FROM stays
      WHERE room_id = ? AND status IN ('reserved','checked_in') AND id != ?
        AND check_in_date < ? AND ? < check_out_date
      LIMIT 1`),
  };

  const getRoom = (id) => {
    const r = q.room.get(id);
    if (!r) throw new AppError(404, 'Room not found');
    return r;
  };
  const getStay = (id) => {
    const s = q.stay.get(id);
    if (!s) throw new AppError(404, 'Guest stay not found');
    return s;
  };
  const log = (user, roomId, stayId, action, details) => q.log.run(roomId, stayId ?? null, user.id, action, details ?? null);
  const setRoom = (roomId, status, note = null) => q.setRoom.run(status, note, roomId);
  const fmt2 = (n) => Number(n).toFixed(2);
  function withPayments(stay) {
    if (!stay) return stay;
    const payments = db.prepare(`SELECT p.id, p.amount, p.currency, p.note, p.created_at, u.full_name AS user_name
      FROM payments p LEFT JOIN users u ON u.id = p.user_id WHERE p.stay_id = ? ORDER BY p.id`).all(stay.id);
    return { ...stay, payments };
  }
  const withPaymentsAll = (list) => list.map(withPayments);
  function addPayments(user, stay, list) {
    for (const p of list || []) {
      if (p.amount === '' || p.amount === null || p.amount === undefined) continue;
      const amount = Math.round(Number(p.amount) * 100) / 100;
      if (!Number.isFinite(amount) || amount <= 0) throw new AppError(400, 'Payment amount must be more than 0', { payAmount: 'Must be more than 0' });
      db.prepare('INSERT INTO payments (stay_id, amount, currency, note, user_id) VALUES (?, ?, ?, ?, ?)').run(stay.id, amount, p.currency, p.note || '', user.id);
      const label = p.currency === 'CARD' ? '(card)' : p.currency === 'OTHER' ? '(other)' : p.currency;
      log(user, stay.room_id, stay.id, 'payment', `Payment from ${stay.guest_name}: ${fmt2(amount)} ${label}${p.note ? ` – ${p.note}` : ''}`);
    }
  }

  function checkDates(inDate, outDate) {
    if (outDate <= inDate) throw new AppError(400, 'Check-out date must be after check-in date', { checkOutDate: 'Must be after check-in' });
  }
  function checkOverlap(roomId, stayId, inDate, outDate) {
    // A guest still in-house past their check-out date keeps blocking the room until checked out.
    const clash = q.overlap.get(roomId, stayId ?? 0, outDate, inDate);
    if (clash) {
      const room = getRoom(roomId);
      throw new AppError(409, `Room ${room.number} is already booked for ${clash.guest_name} (${clash.check_in_date} to ${clash.check_out_date})`);
    }
    const inHouse = db.prepare("SELECT guest_name FROM stays WHERE room_id = ? AND status = 'checked_in' AND id != ?").get(roomId, stayId ?? 0);
    if (inHouse && inDate <= today()) {
      throw new AppError(409, `Room ${getRoom(roomId).number} is occupied by ${inHouse.guest_name}`);
    }
  }

  // ---------- Reads ----------
  function listRooms() {
    const t = today();
    const rooms = db.prepare('SELECT * FROM rooms ORDER BY number').all();
    const current = db.prepare("SELECT * FROM stays WHERE status = 'checked_in'").all();
    const arrivals = db.prepare("SELECT * FROM stays WHERE status = 'reserved' AND check_in_date <= ? ORDER BY check_in_date").all(t);
    const upcoming = db.prepare("SELECT * FROM stays WHERE status = 'reserved' AND check_in_date > ? ORDER BY check_in_date").all(t);
    const byRoom = (list) => Object.fromEntries(list.map((s) => [s.room_id, s]));
    const cur = byRoom(current);
    const arr = {};
    for (const s of arrivals) arr[s.room_id] ??= s;
    const nxt = {};
    for (const s of upcoming) nxt[s.room_id] ??= s;
    return rooms.map((r) => ({ ...r, currentStay: withPayments(cur[r.id]) || null, arrivalToday: arr[r.id] || null, nextReservation: nxt[r.id] || null }));
  }

  function summary() {
    const counts = Object.fromEntries(db.prepare('SELECT status, COUNT(*) AS n FROM rooms GROUP BY status').all().map((r) => [r.status, r.n]));
    const total = db.prepare('SELECT COUNT(*) AS n FROM rooms').get().n;
    return {
      total,
      occupied: counts.occupied || 0,
      available: counts.available || 0,
      cleaning: counts.cleaning || 0,
      maintenance: counts.maintenance || 0,
    };
  }

  function todayLists() {
    const t = today();
    const arrivals = db.prepare(`
      SELECT s.*, r.number AS room_number, r.status AS room_status FROM stays s LEFT JOIN rooms r ON r.id = s.room_id
      WHERE s.status = 'reserved' AND s.check_in_date <= ? ORDER BY s.check_in_date, r.number`).all(t);
    const departures = db.prepare(`
      SELECT s.*, r.number AS room_number FROM stays s JOIN rooms r ON r.id = s.room_id
      WHERE s.status = 'checked_in' AND s.check_out_date <= ? ORDER BY s.check_out_date, s.check_out_time, r.number`).all(t);
    return { today: t, arrivals: withPaymentsAll(arrivals), departures: withPaymentsAll(departures) };
  }

  function roomDetail(roomId, user) {
    const room = getRoom(roomId);
    const stays = withPaymentsAll(db.prepare(`SELECT * FROM stays WHERE room_id = ? AND status IN ('reserved','checked_in') ORDER BY check_in_date`).all(roomId));
    const history = !user || can(user, 'history') ? listHistory({ roomId, limit: 20 }).items : [];
    return { room, stays, history };
  }

  // Check-in list: guests expected on a date (plus late arrivals when the date is today).
  function arrivalsFor(date) {
    const t = today();
    date = date && DATE.safeParse(date).success ? date : t;
    const rows = db.prepare(`
      SELECT s.*, r.number AS room_number, r.room_type, r.status AS room_status, u.full_name AS created_by_name
      FROM stays s LEFT JOIN rooms r ON r.id = s.room_id LEFT JOIN users u ON u.id = s.created_by
      WHERE (s.status = 'reserved' AND (s.check_in_date = ? OR (? = ? AND s.check_in_date < ?)))
         OR (s.status IN ('checked_in','checked_out') AND s.check_in_date = ? AND s.checked_in_at IS NOT NULL)
      ORDER BY CASE s.status WHEN 'reserved' THEN 0 ELSE 1 END, r.number`).all(date, date, t, date, date);
    return { date, today: t, items: withPaymentsAll(rows) };
  }

  function listHistory({ roomId, limit = 50, offset = 0 } = {}) {
    limit = Math.min(Math.max(Number(limit) || 50, 1), 200);
    offset = Math.max(Number(offset) || 0, 0);
    const where = roomId ? 'WHERE h.room_id = ?' : '';
    const args = roomId ? [Number(roomId)] : [];
    const items = db.prepare(`
      SELECT h.*, r.number AS room_number, u.full_name AS user_name, u.username, s.guest_name
      FROM history h
      LEFT JOIN rooms r ON r.id = h.room_id
      LEFT JOIN users u ON u.id = h.user_id
      LEFT JOIN stays s ON s.id = h.stay_id
      ${where} ORDER BY h.id DESC LIMIT ? OFFSET ?`).all(...args, limit, offset);
    const total = db.prepare(`SELECT COUNT(*) AS n FROM history h ${where}`).get(...args).n;
    return { items, total, limit, offset };
  }

  // ---------- Guest operations ----------
  function addGuest(user, input) {
    requirePerm(user, 'checkin');
    const d = parse(stayInput, input);
    checkDates(d.checkInDate, d.checkOutDate);
    if (d.checkInNow && !d.roomId) throw new AppError(400, 'Choose a room to check the guest in', { roomId: 'Choose a room' });
    return tx(db, () => {
      const room = d.roomId ? getRoom(d.roomId) : null;
      if (d.checkInNow) {
        if (d.checkInDate > today()) throw new AppError(400, 'Cannot check in before the check-in date. Save as a reservation instead.', { checkInDate: 'Is in the future' });
        if (room.status !== 'available') throw new AppError(409, `Room ${room.number} is not available (${room.status})`);
      }
      if (room) checkOverlap(room.id, null, d.checkInDate, d.checkOutDate);
      const status = d.checkInNow ? 'checked_in' : 'reserved';
      const { lastInsertRowid } = db.prepare(`
        INSERT INTO stays (room_id, guest_name, phone, notes, check_in_date, check_out_date, check_out_time, status, checked_in_at, created_by, amount_usd)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ${d.checkInNow ? "datetime('now')" : 'NULL'}, ?, ?)`)
        .run(room ? room.id : null, d.guestName, d.phone, d.notes, d.checkInDate, d.checkOutDate, d.checkOutTime, status, user.id, d.amountUsd);
      const stayId = Number(lastInsertRowid);
      const amt = d.amountUsd > 0 ? `, total ${fmt2(d.amountUsd)} USD` : '';
      if (d.checkInNow) {
        setRoom(room.id, 'occupied');
        log(user, room.id, stayId, 'check_in', `${d.guestName} checked in to room ${room.number} (until ${d.checkOutDate} ${d.checkOutTime})${amt}`);
      } else {
        log(user, room?.id ?? null, stayId, 'reservation', `Reservation for ${d.guestName}${room ? ` in room ${room.number}` : ' (room not assigned yet)'}, ${d.checkInDate} to ${d.checkOutDate}${amt}`);
      }
      addPayments(user, getStay(stayId), d.payments);
      return withPayments(getStay(stayId));
    });
  }

  function checkIn(user, stayId, input = {}) {
    requirePerm(user, 'checkin');
    const payments = parse(PAYMENTS, input.payments ?? []);
    return tx(db, () => {
      const s = getStay(stayId);
      if (s.status !== 'reserved') throw new AppError(409, 'This guest is not waiting to check in');
      if (s.check_in_date > today()) throw new AppError(400, `Check-in date is ${s.check_in_date}`);
      const roomId = input.roomId ? Number(input.roomId) : s.room_id;
      if (!roomId) throw new AppError(400, 'Choose a room for this guest', { roomId: 'Choose a room' });
      const room = getRoom(roomId);
      if (room.status !== 'available') throw new AppError(409, `Room ${room.number} is not ready (${room.status}). Choose another room or mark it clean first.`);
      const inDate = s.check_in_date < today() ? today() : s.check_in_date;
      if (s.check_out_date <= inDate) throw new AppError(400, 'Check-out date has passed. Edit the dates first.');
      checkOverlap(room.id, s.id, inDate, s.check_out_date);
      db.prepare("UPDATE stays SET status = 'checked_in', checked_in_at = datetime('now'), check_in_date = ?, room_id = ? WHERE id = ?").run(inDate, room.id, s.id);
      setRoom(room.id, 'occupied');
      log(user, room.id, s.id, 'check_in', `${s.guest_name} checked in to room ${room.number}${s.amount_usd > 0 ? `, total ${fmt2(s.amount_usd)} USD` : ''}`);
      addPayments(user, getStay(s.id), payments);
      return withPayments(getStay(s.id));
    });
  }

  // Booking.com import: rows already parsed by the browser. Duplicates (same booking number) are skipped.
  function importBookings(user, rows) {
    requirePerm(user, 'checkin');
    if (!Array.isArray(rows)) throw new AppError(400, 'Nothing to import');
    if (rows.length > 500) throw new AppError(400, 'Too many rows (500 max per import)');
    const skipped = []; let added = 0;
    tx(db, () => {
      for (const r of rows) {
        const ref = String(r.ref || '').trim().slice(0, 40) || null;
        const name = String(r.guestName || '').trim().slice(0, 100);
        const skip = (reason) => skipped.push({ ref, guest: name, reason });
        if (name.length < 2) { skip('No guest name'); continue; }
        if (!DATE.safeParse(r.checkInDate).success || !DATE.safeParse(r.checkOutDate).success) { skip('Dates not readable'); continue; }
        if (r.checkOutDate <= r.checkInDate) { skip('Check-out is not after check-in'); continue; }
        if (ref && db.prepare('SELECT 1 FROM stays WHERE booking_ref = ?').get(ref)) { skip('Already imported'); continue; }
        if (!ref && db.prepare("SELECT 1 FROM stays WHERE lower(guest_name) = lower(?) AND check_in_date = ? AND status != 'cancelled'").get(name, r.checkInDate)) { skip('Already on the list'); continue; }
        const amt = Math.max(0, Math.round((Number(r.amountUsd) || 0) * 100) / 100);
        const { lastInsertRowid } = db.prepare(`INSERT INTO stays (room_id, guest_name, phone, notes, check_in_date, check_out_date, check_out_time, status, created_by, amount_usd, booking_ref)
          VALUES (NULL, ?, ?, ?, ?, ?, '12:00', 'reserved', ?, ?, ?)`).run(name, String(r.phone || '').slice(0, 40), String(r.notes || '').slice(0, 500), r.checkInDate, r.checkOutDate, user.id, amt, ref);
        log(user, null, Number(lastInsertRowid), 'reservation', `Imported from Booking.com${ref ? ` #${ref}` : ''}: ${name}, ${r.checkInDate} to ${r.checkOutDate}${amt ? `, total ${fmt2(amt)} USD` : ''}`);
        added++;
      }
    });
    return { added, skipped };
  }

  function addPayment(user, stayId, input) {
    if (!can(user, 'checkin') && !can(user, 'checkout')) throw new AppError(403, 'Your account is not allowed to record payments. Ask the admin.');
    const p = parse(PAYMENT, input);
    if (p.amount === '' || p.amount === undefined) throw new AppError(400, 'Enter the amount paid', { payAmount: 'Required' });
    return tx(db, () => {
      const s = getStay(stayId);
      if (s.status === 'cancelled') throw new AppError(409, 'This reservation was cancelled');
      addPayments(user, s, [p]);
      return withPayments(getStay(s.id));
    });
  }

  function checkOut(user, stayId) {
    requirePerm(user, 'checkout');
    return tx(db, () => {
      const s = getStay(stayId);
      if (s.status !== 'checked_in') throw new AppError(409, 'This guest is not checked in');
      const room = getRoom(s.room_id);
      db.prepare("UPDATE stays SET status = 'checked_out', checked_out_at = datetime('now') WHERE id = ?").run(s.id);
      setRoom(room.id, 'cleaning');
      log(user, room.id, s.id, 'check_out', `${s.guest_name} checked out of room ${room.number}. Room sent to cleaning.`);
      return getStay(s.id);
    });
  }

  function cancelReservation(user, stayId) {
    requirePerm(user, 'edit_guests');
    return tx(db, () => {
      const s = getStay(stayId);
      if (s.status !== 'reserved') throw new AppError(409, 'Only reservations that have not checked in can be cancelled');
      db.prepare("UPDATE stays SET status = 'cancelled' WHERE id = ?").run(s.id);
      const room = s.room_id ? getRoom(s.room_id) : null;
      log(user, s.room_id, s.id, 'cancel', `Reservation for ${s.guest_name}${room ? ` in room ${room.number}` : ''} cancelled`);
      return getStay(s.id);
    });
  }

  // ---------- No-shows ----------
  // From 23:59 (hotel time) on the check-in date, a guest who has not arrived becomes a no-show.
  function markNoShows() {
    const n = clock();
    const due = db.prepare("SELECT * FROM stays WHERE status = 'reserved' AND check_in_date || 'T23:59' <= ?").all(n);
    if (!due.length) return 0;
    tx(db, () => {
      for (const s of due) {
        db.prepare("UPDATE stays SET status = 'no_show', no_show_at = datetime('now'), no_show_by = NULL WHERE id = ?").run(s.id);
        q.log.run(s.room_id, s.id, null, 'no_show', `${s.guest_name} did not arrive on ${s.check_in_date}. Marked as no-show automatically.`);
      }
    });
    return due.length;
  }
  function markNoShow(user, stayId) {
    requirePerm(user, 'checkin');
    return tx(db, () => {
      const s = getStay(stayId);
      if (s.status !== 'reserved') throw new AppError(409, 'This guest is not waiting to check in');
      if (!s.restored && clock() < `${s.check_in_date}T23:55`) throw new AppError(400, 'No show can be marked from 23:55 on the check-in date');
      db.prepare("UPDATE stays SET status = 'no_show', no_show_at = datetime('now'), no_show_by = ? WHERE id = ?").run(user.id, s.id);
      log(user, s.room_id, s.id, 'no_show', `${s.guest_name} marked as no-show (expected ${s.check_in_date})`);
      return withPayments(getStay(s.id));
    });
  }
  function restoreNoShow(user, stayId) {
    requirePerm(user, 'edit_guests');
    return tx(db, () => {
      const s = getStay(stayId);
      const t = today();
      if (s.status !== 'no_show') throw new AppError(409, 'This reservation is not a no-show');
      if (s.check_out_date <= t) throw new AppError(400, 'The stay dates have passed. Add the guest again with new dates.');
      const inDate = s.check_in_date > t ? s.check_in_date : t;
      let roomId = s.room_id;
      if (roomId && q.overlap.get(roomId, s.id, s.check_out_date, inDate)) roomId = null;
      db.prepare("UPDATE stays SET status = 'reserved', check_in_date = ?, room_id = ?, no_show_at = NULL, no_show_by = NULL, restored = 1 WHERE id = ?").run(inDate, roomId, s.id);
      log(user, roomId, s.id, 'restore', `${s.guest_name} moved back to the check-in list for ${inDate}`);
      return withPayments(getStay(s.id));
    });
  }
  function listNoShows({ from, to } = {}) {
    const t = today();
    to = to && DATE.safeParse(to).success ? to : t;
    from = from && DATE.safeParse(from).success ? from : new Date(Date.parse(t + 'T00:00:00Z') - 30 * 864e5).toISOString().slice(0, 10);
    const rows = db.prepare(`
      SELECT s.*, r.number AS room_number, r.room_type, u.full_name AS no_show_by_name
      FROM stays s LEFT JOIN rooms r ON r.id = s.room_id LEFT JOIN users u ON u.id = s.no_show_by
      WHERE s.status = 'no_show' AND s.check_in_date BETWEEN ? AND ?
      ORDER BY s.check_in_date DESC, s.guest_name`).all(from, to);
    return { from, to, items: withPaymentsAll(rows) };
  }

  function editGuest(user, stayId, input) {
    requirePerm(user, 'edit_guests');
    const d = parse(stayUpdate, input);
    return tx(db, () => {
      const s = getStay(stayId);
      if (!['reserved', 'checked_in'].includes(s.status)) throw new AppError(409, 'This stay is closed and cannot be edited');
      const next = {
        guest_name: d.guestName ?? s.guest_name,
        phone: d.phone ?? s.phone,
        notes: d.notes ?? s.notes,
        check_in_date: d.checkInDate ?? s.check_in_date,
        check_out_date: d.checkOutDate ?? s.check_out_date,
        check_out_time: d.checkOutTime ?? s.check_out_time,
        amount_usd: input && Object.prototype.hasOwnProperty.call(input, 'amountUsd') ? d.amountUsd : s.amount_usd,
      };
      checkDates(next.check_in_date, next.check_out_date);
      if (s.status === 'checked_in' && next.check_in_date > today()) throw new AppError(400, 'A checked-in guest cannot have a future check-in date');
      checkOverlapExcludingInHouse(s, next);
      const changes = Object.keys(next).filter((k) => String(next[k] ?? '') !== String(s[k] ?? ''));
      if (changes.length === 0) return s;
      db.prepare(`UPDATE stays SET guest_name = ?, phone = ?, notes = ?, check_in_date = ?, check_out_date = ?, check_out_time = ?, amount_usd = ? WHERE id = ?`)
        .run(next.guest_name, next.phone, next.notes, next.check_in_date, next.check_out_date, next.check_out_time, next.amount_usd, s.id);
      const room = s.room_id ? getRoom(s.room_id) : null;
      const desc = changes.map((k) => (k === 'amount_usd' ? `amount: ${fmt2(s[k])} → ${fmt2(next[k])} USD` : `${k.replace(/_/g, ' ')}: ${s[k] || '-'} → ${next[k] || '-'}`)).join('; ');
      log(user, s.room_id, s.id, 'edit_guest', `${room ? `Room ${room.number}, ` : ''}${next.guest_name}: ${desc}`);
      return withPayments(getStay(s.id));
    });
  }

  // For edits, only clash with *other* bookings by date (the in-house rule doesn't apply to the guest themselves).
  function checkOverlapExcludingInHouse(s, next) {
    if (!s.room_id) return;
    const clash = q.overlap.get(s.room_id, s.id, next.check_out_date, next.check_in_date);
    if (clash) throw new AppError(409, `Those dates clash with ${clash.guest_name} (${clash.check_in_date} to ${clash.check_out_date})`);
  }

  function changeRoom(user, stayId, newRoomId) {
    requirePerm(user, 'edit_guests');
    newRoomId = Number(newRoomId);
    return tx(db, () => {
      const s = getStay(stayId);
      if (!['reserved', 'checked_in'].includes(s.status)) throw new AppError(409, 'This stay is closed');
      const from = s.room_id ? getRoom(s.room_id) : null;
      const to = getRoom(newRoomId);
      if (from && from.id === to.id) throw new AppError(400, 'Guest is already in that room');
      if (s.status === 'checked_in') {
        if (to.status !== 'available') throw new AppError(409, `Room ${to.number} is not available (${to.status})`);
        checkOverlap(to.id, s.id, s.check_in_date, s.check_out_date);
        db.prepare('UPDATE stays SET room_id = ? WHERE id = ?').run(to.id, s.id);
        setRoom(from.id, 'cleaning');
        setRoom(to.id, 'occupied');
        log(user, from.id, s.id, 'room_change', `${s.guest_name} moved from room ${from.number} to ${to.number}. Room ${from.number} sent to cleaning.`);
        log(user, to.id, s.id, 'room_change', `${s.guest_name} moved in from room ${from.number}`);
      } else {
        const clash = q.overlap.get(to.id, s.id, s.check_out_date, s.check_in_date);
        if (clash) throw new AppError(409, `Room ${to.number} is booked for ${clash.guest_name} on those dates`);
        db.prepare('UPDATE stays SET room_id = ? WHERE id = ?').run(to.id, s.id);
        if (!from) {
          log(user, to.id, s.id, 'room_change', `Room ${to.number} assigned to reservation for ${s.guest_name}`);
        } else {
          log(user, from.id, s.id, 'room_change', `Reservation for ${s.guest_name} moved from room ${from.number} to ${to.number}`);
          log(user, to.id, s.id, 'room_change', `Reservation for ${s.guest_name} moved in from room ${from.number}`);
        }
      }
      return getStay(s.id);
    });
  }

  // ---------- Room status ----------
  const ROOM_ACTIONS = z.discriminatedUnion('action', [
    z.object({ action: z.literal('mark_clean') }),
    z.object({ action: z.literal('start_maintenance'), note: z.string().trim().max(200).optional().default('') }),
    z.object({ action: z.literal('end_maintenance'), next: z.enum(['available', 'cleaning']).default('available') }),
    z.object({ action: z.literal('needs_cleaning') }),
  ]);

  function roomAction(user, roomId, input) {
    const d = parse(ROOM_ACTIONS, input);
    requirePerm(user, d.action.includes('maintenance') ? 'maintenance' : 'housekeeping');
    return tx(db, () => {
      const room = getRoom(roomId);
      switch (d.action) {
        case 'mark_clean':
          if (room.status !== 'cleaning') throw new AppError(409, `Room ${room.number} is not waiting for cleaning`);
          setRoom(room.id, 'available');
          log(user, room.id, null, 'mark_clean', `Room ${room.number} marked clean and available`);
          break;
        case 'needs_cleaning':
          if (room.status !== 'available') throw new AppError(409, `Only available rooms can be sent to cleaning`);
          setRoom(room.id, 'cleaning');
          log(user, room.id, null, 'needs_cleaning', `Room ${room.number} sent to cleaning`);
          break;
        case 'start_maintenance':
          if (room.status === 'occupied') throw new AppError(409, `Room ${room.number} is occupied. Move or check out the guest first.`);
          if (room.status === 'maintenance') throw new AppError(409, `Room ${room.number} is already under maintenance`);
          setRoom(room.id, 'maintenance', d.note || null);
          log(user, room.id, null, 'maintenance_start', `Room ${room.number} set to maintenance${d.note ? `: ${d.note}` : ''}`);
          break;
        case 'end_maintenance':
          if (room.status !== 'maintenance') throw new AppError(409, `Room ${room.number} is not under maintenance`);
          setRoom(room.id, d.next);
          log(user, room.id, null, 'maintenance_end', `Room ${room.number} maintenance finished, now ${d.next === 'available' ? 'available' : 'waiting for cleaning'}`);
          break;
      }
      return getRoom(room.id);
    });
  }

  // ---------- Staff accounts ----------
  const publicUser = (u) => u && {
    id: u.id, username: u.username, fullName: u.full_name, title: u.title || '', role: u.role,
    active: !!u.active, createdAt: u.created_at, permissions: permissionsOf(u),
  };
  const getUser = (id) => {
    const u = db.prepare('SELECT * FROM users WHERE id = ? AND deleted = 0').get(Number(id));
    if (!u) throw new AppError(404, 'User not found');
    return u;
  };
  const activeAdmins = () => db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND active = 1 AND deleted = 0").get().n;

  function listUsers() {
    return db.prepare('SELECT * FROM users WHERE deleted = 0 ORDER BY role, full_name').all().map(publicUser);
  }

  function createUser(admin, input) {
    const d = parse(userInput, input);
    if (db.prepare('SELECT 1 FROM users WHERE username = ?').get(d.username)) throw new AppError(409, 'That username is taken', { username: 'Already taken' });
    const { lastInsertRowid } = db.prepare('INSERT INTO users (username, full_name, title, password_hash, role, permissions) VALUES (?, ?, ?, ?, ?, ?)')
      .run(d.username, d.fullName, d.title, bcrypt.hashSync(d.password, 10), d.role, JSON.stringify(d.permissions));
    log(admin, null, null, 'user_create', `Created ${d.role} account "${d.username}" (${d.fullName})`);
    return publicUser(getUser(Number(lastInsertRowid)));
  }

  function updateUser(admin, userId, input) {
    const d = parse(userUpdate, input);
    return tx(db, () => {
      const u = getUser(userId);
      const demoting = (d.role && d.role !== 'admin') || d.active === false;
      if (u.role === 'admin' && u.active && demoting && activeAdmins() <= 1) throw new AppError(409, 'There must be at least one active admin');
      if (u.id === admin.id && d.active === false) throw new AppError(409, 'You cannot disable your own account');
      if (u.id === admin.id && d.role && d.role !== 'admin') throw new AppError(409, 'You cannot remove your own admin role');
      const changes = [];
      if (d.username && d.username.toLowerCase() !== u.username.toLowerCase()) {
        if (db.prepare('SELECT 1 FROM users WHERE username = ? AND id != ?').get(d.username, u.id)) throw new AppError(409, 'That username is taken', { username: 'Already taken' });
        db.prepare('UPDATE users SET username = ? WHERE id = ?').run(d.username, u.id); changes.push(`username → ${d.username}`);
      }
      if (d.fullName && d.fullName !== u.full_name) { db.prepare('UPDATE users SET full_name = ? WHERE id = ?').run(d.fullName, u.id); changes.push(`name → ${d.fullName}`); }
      if (d.title !== undefined && d.title !== (u.title || '')) { db.prepare('UPDATE users SET title = ? WHERE id = ?').run(d.title, u.id); changes.push(`job title → ${d.title || '-'}`); }
      if (d.role && d.role !== u.role) { db.prepare('UPDATE users SET role = ? WHERE id = ?').run(d.role, u.id); changes.push(`role → ${d.role}`); }
      if (d.permissions) {
        const before = JSON.stringify([...permissionsOf({ ...u, role: 'reception' })].sort());
        const after = JSON.stringify([...new Set(d.permissions)].sort());
        if (before !== after) { db.prepare('UPDATE users SET permissions = ? WHERE id = ?').run(after, u.id); changes.push('permissions updated'); }
      }
      if (d.active !== undefined && d.active !== !!u.active) {
        db.prepare('UPDATE users SET active = ? WHERE id = ?').run(d.active ? 1 : 0, u.id);
        if (!d.active) db.prepare('DELETE FROM sessions WHERE user_id = ?').run(u.id);
        changes.push(d.active ? 'enabled' : 'disabled');
      }
      if (d.password) {
        db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(bcrypt.hashSync(d.password, 10), u.id);
        if (u.id !== admin.id) db.prepare('DELETE FROM sessions WHERE user_id = ?').run(u.id);
        changes.push('password reset');
      }
      if (changes.length) log(admin, null, null, 'user_update', `Account "${u.username}": ${changes.join(', ')}`);
      return publicUser(getUser(u.id));
    });
  }

  // Removing keeps the row (history still shows who did what) but hides it and frees the username.
  function deleteUser(admin, userId) {
    return tx(db, () => {
      const u = getUser(userId);
      if (u.id === admin.id) throw new AppError(409, 'You cannot remove your own account');
      if (u.role === 'admin' && u.active && activeAdmins() <= 1) throw new AppError(409, 'There must be at least one active admin');
      db.prepare("UPDATE users SET deleted = 1, active = 0, username = username || '#deleted-' || id WHERE id = ?").run(u.id);
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(u.id);
      log(admin, null, null, 'user_delete', `Removed account "${u.username}" (${u.full_name})`);
      return { ok: true };
    });
  }

  function changeOwnPassword(user, { currentPassword, newPassword } = {}) {
    if (typeof currentPassword !== 'string' || !bcrypt.compareSync(currentPassword, user.password_hash)) throw new AppError(400, 'Current password is wrong', { currentPassword: 'Wrong password' });
    if (typeof newPassword !== 'string' || newPassword.length < 6) throw new AppError(400, 'New password must be at least 6 characters', { newPassword: 'At least 6 characters' });
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(bcrypt.hashSync(newPassword, 10), user.id);
    log(user, null, null, 'user_update', `${user.full_name} changed their own password`);
    return { ok: true };
  }

  return {
    today, clock, timeZone: HOTEL_TZ, markNoShows, markNoShow, restoreNoShow, listNoShows, listRooms, summary, todayLists, roomDetail, listHistory,
    addGuest, checkIn, addPayment, importBookings, checkOut, cancelReservation, editGuest, changeRoom, roomAction,
    listUsers, createUser, updateUser, deleteUser, changeOwnPassword, publicUser, arrivalsFor, can,
  };
}

module.exports = { createServices, AppError, localToday, hotelNow, PERMISSIONS };
