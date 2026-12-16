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

const stayInput = z.object({
  roomId: z.coerce.number().int().positive(),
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
});

const userInput = z.object({
  username: z.string().trim().min(3).max(30).regex(/^[a-zA-Z0-9._-]+$/, 'Letters, numbers, . _ - only'),
  fullName: NAME,
  password: z.string().min(6, 'At least 6 characters').max(100),
  role: z.enum(['admin', 'reception']),
});

const userUpdate = z.object({
  fullName: NAME.optional(),
  password: z.string().min(6, 'At least 6 characters').max(100).optional(),
  role: z.enum(['admin', 'reception']).optional(),
  active: z.boolean().optional(),
});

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

function createServices(db, { today = () => localToday() } = {}) {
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
    return rooms.map((r) => ({ ...r, currentStay: cur[r.id] || null, arrivalToday: arr[r.id] || null, nextReservation: nxt[r.id] || null }));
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
      SELECT s.*, r.number AS room_number, r.status AS room_status FROM stays s JOIN rooms r ON r.id = s.room_id
      WHERE s.status = 'reserved' AND s.check_in_date <= ? ORDER BY s.check_in_date, r.number`).all(t);
    const departures = db.prepare(`
      SELECT s.*, r.number AS room_number FROM stays s JOIN rooms r ON r.id = s.room_id
      WHERE s.status = 'checked_in' AND s.check_out_date <= ? ORDER BY s.check_out_date, s.check_out_time, r.number`).all(t);
    return { today: t, arrivals, departures };
  }

  function roomDetail(roomId) {
    const room = getRoom(roomId);
    const stays = db.prepare(`SELECT * FROM stays WHERE room_id = ? AND status IN ('reserved','checked_in') ORDER BY check_in_date`).all(roomId);
    const history = listHistory({ roomId, limit: 20 }).items;
    return { room, stays, history };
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
    const d = parse(stayInput, input);
    checkDates(d.checkInDate, d.checkOutDate);
    return tx(db, () => {
      const room = getRoom(d.roomId);
      if (d.checkInNow) {
        if (d.checkInDate > today()) throw new AppError(400, 'Cannot check in before the check-in date. Save as a reservation instead.', { checkInDate: 'Is in the future' });
        if (room.status !== 'available') throw new AppError(409, `Room ${room.number} is not available (${room.status})`);
      }
      checkOverlap(room.id, null, d.checkInDate, d.checkOutDate);
      const status = d.checkInNow ? 'checked_in' : 'reserved';
      const { lastInsertRowid } = db.prepare(`
        INSERT INTO stays (room_id, guest_name, phone, notes, check_in_date, check_out_date, check_out_time, status, checked_in_at, created_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ${d.checkInNow ? "datetime('now')" : 'NULL'}, ?)`)
        .run(room.id, d.guestName, d.phone, d.notes, d.checkInDate, d.checkOutDate, d.checkOutTime, status, user.id);
      const stayId = Number(lastInsertRowid);
      if (d.checkInNow) {
        setRoom(room.id, 'occupied');
        log(user, room.id, stayId, 'check_in', `${d.guestName} checked in to room ${room.number} (until ${d.checkOutDate} ${d.checkOutTime})`);
      } else {
        log(user, room.id, stayId, 'reservation', `Reservation for ${d.guestName} in room ${room.number}, ${d.checkInDate} to ${d.checkOutDate}`);
      }
      return getStay(stayId);
    });
  }

  function checkIn(user, stayId) {
    return tx(db, () => {
      const s = getStay(stayId);
      if (s.status !== 'reserved') throw new AppError(409, 'This guest is not waiting to check in');
      if (s.check_in_date > today()) throw new AppError(400, `Check-in date is ${s.check_in_date}`);
      const room = getRoom(s.room_id);
      if (room.status !== 'available') throw new AppError(409, `Room ${room.number} is not ready (${room.status}). Change the room or mark it clean first.`);
      // Arriving late: check-in date becomes today if it was earlier.
      const inDate = s.check_in_date < today() ? today() : s.check_in_date;
      if (s.check_out_date <= inDate) throw new AppError(400, 'Check-out date has passed. Edit the dates first.');
      db.prepare("UPDATE stays SET status = 'checked_in', checked_in_at = datetime('now'), check_in_date = ? WHERE id = ?").run(inDate, s.id);
      setRoom(room.id, 'occupied');
      log(user, room.id, s.id, 'check_in', `${s.guest_name} checked in to room ${room.number}`);
      return getStay(s.id);
    });
  }

  function checkOut(user, stayId) {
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
    return tx(db, () => {
      const s = getStay(stayId);
      if (s.status !== 'reserved') throw new AppError(409, 'Only reservations that have not checked in can be cancelled');
      db.prepare("UPDATE stays SET status = 'cancelled' WHERE id = ?").run(s.id);
      const room = getRoom(s.room_id);
      log(user, room.id, s.id, 'cancel', `Reservation for ${s.guest_name} in room ${room.number} cancelled`);
      return getStay(s.id);
    });
  }

  function editGuest(user, stayId, input) {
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
      };
      checkDates(next.check_in_date, next.check_out_date);
      if (s.status === 'checked_in' && next.check_in_date > today()) throw new AppError(400, 'A checked-in guest cannot have a future check-in date');
      checkOverlapExcludingInHouse(s, next);
      const changes = Object.keys(next).filter((k) => (next[k] ?? '') !== (s[k] ?? ''));
      if (changes.length === 0) return s;
      db.prepare(`UPDATE stays SET guest_name = ?, phone = ?, notes = ?, check_in_date = ?, check_out_date = ?, check_out_time = ? WHERE id = ?`)
        .run(next.guest_name, next.phone, next.notes, next.check_in_date, next.check_out_date, next.check_out_time, s.id);
      const room = getRoom(s.room_id);
      const desc = changes.map((k) => `${k.replace(/_/g, ' ')}: ${s[k] || '-'} → ${next[k] || '-'}`).join('; ');
      log(user, room.id, s.id, 'edit_guest', `Room ${room.number}, ${next.guest_name}: ${desc}`);
      return getStay(s.id);
    });
  }

  // For edits, only clash with *other* bookings by date (the in-house rule doesn't apply to the guest themselves).
  function checkOverlapExcludingInHouse(s, next) {
    const clash = q.overlap.get(s.room_id, s.id, next.check_out_date, next.check_in_date);
    if (clash) throw new AppError(409, `Those dates clash with ${clash.guest_name} (${clash.check_in_date} to ${clash.check_out_date})`);
  }

  function changeRoom(user, stayId, newRoomId) {
    newRoomId = Number(newRoomId);
    return tx(db, () => {
      const s = getStay(stayId);
      if (!['reserved', 'checked_in'].includes(s.status)) throw new AppError(409, 'This stay is closed');
      const from = getRoom(s.room_id);
      const to = getRoom(newRoomId);
      if (from.id === to.id) throw new AppError(400, 'Guest is already in that room');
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
        log(user, from.id, s.id, 'room_change', `Reservation for ${s.guest_name} moved from room ${from.number} to ${to.number}`);
        log(user, to.id, s.id, 'room_change', `Reservation for ${s.guest_name} moved in from room ${from.number}`);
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
  const publicUser = (u) => u && { id: u.id, username: u.username, fullName: u.full_name, role: u.role, active: !!u.active, createdAt: u.created_at };

  function listUsers() {
    return db.prepare('SELECT * FROM users ORDER BY role, full_name').all().map(publicUser);
  }

  function createUser(admin, input) {
    const d = parse(userInput, input);
    if (db.prepare('SELECT 1 FROM users WHERE username = ?').get(d.username)) throw new AppError(409, 'That username is taken', { username: 'Already taken' });
    const { lastInsertRowid } = db.prepare('INSERT INTO users (username, full_name, password_hash, role) VALUES (?, ?, ?, ?)')
      .run(d.username, d.fullName, bcrypt.hashSync(d.password, 10), d.role);
    log(admin, null, null, 'user_create', `Created ${d.role} account "${d.username}" (${d.fullName})`);
    return publicUser(db.prepare('SELECT * FROM users WHERE id = ?').get(Number(lastInsertRowid)));
  }

  function updateUser(admin, userId, input) {
    const d = parse(userUpdate, input);
    return tx(db, () => {
      const u = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(userId));
      if (!u) throw new AppError(404, 'User not found');
      const demoting = (d.role && d.role !== 'admin') || d.active === false;
      if (u.role === 'admin' && demoting) {
        const admins = db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND active = 1").get().n;
        if (admins <= 1) throw new AppError(409, 'There must be at least one active admin');
      }
      if (u.id === admin.id && d.active === false) throw new AppError(409, 'You cannot deactivate your own account');
      const changes = [];
      if (d.fullName && d.fullName !== u.full_name) { db.prepare('UPDATE users SET full_name = ? WHERE id = ?').run(d.fullName, u.id); changes.push(`name → ${d.fullName}`); }
      if (d.role && d.role !== u.role) { db.prepare('UPDATE users SET role = ? WHERE id = ?').run(d.role, u.id); changes.push(`role → ${d.role}`); }
      if (d.active !== undefined && d.active !== !!u.active) {
        db.prepare('UPDATE users SET active = ? WHERE id = ?').run(d.active ? 1 : 0, u.id);
        if (!d.active) db.prepare('DELETE FROM sessions WHERE user_id = ?').run(u.id);
        changes.push(d.active ? 'activated' : 'deactivated');
      }
      if (d.password) {
        db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(bcrypt.hashSync(d.password, 10), u.id);
        db.prepare('DELETE FROM sessions WHERE user_id = ? AND user_id != ?').run(u.id, admin.id);
        changes.push('password reset');
      }
      if (changes.length) log(admin, null, null, 'user_update', `Account "${u.username}": ${changes.join(', ')}`);
      return publicUser(db.prepare('SELECT * FROM users WHERE id = ?').get(u.id));
    });
  }

  return {
    today, listRooms, summary, todayLists, roomDetail, listHistory,
    addGuest, checkIn, checkOut, cancelReservation, editGuest, changeRoom, roomAction,
    listUsers, createUser, updateUser, publicUser,
  };
}

module.exports = { createServices, AppError, localToday };
