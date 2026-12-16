/* In-browser backend: same rules as the server version, data kept in localStorage. */
const LocalBackend = (() => {
  'use strict';
  const KEY = 'hotelDesk.db.v1';
  const SESSION_KEY = 'hotelDesk.session';
  const ROOM_NUMBERS = [...Array.from({ length: 10 }, (_, i) => String(101 + i)), ...Array.from({ length: 10 }, (_, i) => String(201 + i))];

  const PERMISSIONS = {
    checkin: 'Add guests & check in',
    checkout: 'Check guests out',
    edit_guests: 'Edit guests, change rooms, cancel reservations',
    housekeeping: 'Mark rooms clean / send to cleaning',
    maintenance: 'Set and finish maintenance',
    history: 'View room history',
  };
  const PERM_KEYS = Object.keys(PERMISSIONS);
  const permsOf = (u) => (!u ? [] : u.role === 'admin' ? PERM_KEYS : (u.permissions || PERM_KEYS).filter((p) => PERM_KEYS.includes(p)));
  const can = (u, p) => permsOf(u).includes(p);
  function requirePerm(u, p) { if (!can(u, p)) throw new AppError(403, `Your account is not allowed to: ${PERMISSIONS[p].toLowerCase()}. Ask the admin.`); }

  class AppError extends Error { constructor(status, message, fields) { super(message); this.status = status; this.fields = fields; } }

  const nowSql = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
  function localToday(d = new Date()) {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
  const today = () => localToday();

  async function hash(pw, salt) {
    const data = new TextEncoder().encode(`${salt}:${pw}`);
    if (globalThis.crypto?.subtle) {
      const buf = await crypto.subtle.digest('SHA-256', data);
      return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
    }
    let h = 0x811c9dc5; for (const b of data) { h ^= b; h = Math.imul(h, 16777619) >>> 0; } return 'f' + h.toString(16);
  }
  const newSalt = () => Math.random().toString(36).slice(2) + Date.now().toString(36);

  // ---------- Storage ----------
  let db = null;
  function load() {
    try { db = JSON.parse(localStorage.getItem(KEY)); } catch { db = null; }
    return db;
  }
  function save() { localStorage.setItem(KEY, JSON.stringify(db)); }
  async function init() {
    if (load() && db.rooms?.length) return;
    db = { seq: { users: 0, stays: 0, history: 0 }, users: [], rooms: [], stays: [], history: [] };
    ROOM_NUMBERS.forEach((n, i) => db.rooms.push({ id: i + 1, number: n, room_type: i % 5 === 4 ? 'Suite' : i % 2 ? 'Twin' : 'Double', status: 'available', status_note: null, updated_at: nowSql() }));
    const salt = newSalt();
    db.users.push({ id: ++db.seq.users, username: 'admin', full_name: 'Hotel Owner', salt, password_hash: await hash('admin123', salt), role: 'admin', active: 1, created_at: nowSql() });
    save();
  }

  // ---------- Validation ----------
  const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s));
  const isTime = (s) => typeof s === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(s);
  function check(fields) { if (Object.keys(fields).length) throw new AppError(400, 'Please check the highlighted fields', fields); }
  function validName(v, fields, key = 'guestName') {
    const s = String(v ?? '').trim();
    if (s.length < 2) fields[key] = 'Name is too short'; else if (s.length > 100) fields[key] = 'Too long';
    return s;
  }

  // ---------- Helpers ----------
  const getRoom = (id) => { const r = db.rooms.find((x) => x.id === Number(id)); if (!r) throw new AppError(404, 'Room not found'); return r; };
  const getStay = (id) => { const s = db.stays.find((x) => x.id === Number(id)); if (!s) throw new AppError(404, 'Guest stay not found'); return s; };
  const setRoom = (room, status, note = null) => { room.status = status; room.status_note = note; room.updated_at = nowSql(); };
  const log = (user, roomId, stayId, action, details) => db.history.push({ id: ++db.seq.history, room_id: roomId ?? null, stay_id: stayId ?? null, user_id: user.id, action, details, created_at: nowSql() });
  const open = (s) => s.status === 'reserved' || s.status === 'checked_in';
  const overlap = (roomId, stayId, inDate, outDate) => db.stays.find((s) => s.room_id === roomId && open(s) && s.id !== (stayId ?? 0) && s.check_in_date < outDate && inDate < s.check_out_date);
  function checkDates(a, b) { if (b <= a) throw new AppError(400, 'Check-out date must be after check-in date', { checkOutDate: 'Must be after check-in' }); }
  function checkOverlap(roomId, stayId, inDate, outDate) {
    const c = overlap(roomId, stayId, inDate, outDate);
    if (c) throw new AppError(409, `Room ${getRoom(roomId).number} is already booked for ${c.guest_name} (${c.check_in_date} to ${c.check_out_date})`);
    const inHouse = db.stays.find((s) => s.room_id === roomId && s.status === 'checked_in' && s.id !== (stayId ?? 0));
    if (inHouse && inDate <= today()) throw new AppError(409, `Room ${getRoom(roomId).number} is occupied by ${inHouse.guest_name}`);
  }
  const copy = (o) => (o ? JSON.parse(JSON.stringify(o)) : o);
  // Run a mutation on a fresh copy of the data; only save if it succeeds.
  function mutate(fn) {
    load();
    const snapshot = JSON.stringify(db);
    try { const out = fn(); save(); return copy(out); } catch (e) { db = JSON.parse(snapshot); throw e; }
  }
  const publicUser = (u) => u && { id: u.id, username: u.username, fullName: u.full_name, title: u.title || '', role: u.role, active: !!u.active, createdAt: u.created_at, permissions: permsOf(u) };
  const liveUsers = () => db.users.filter((u) => !u.deleted);

  // ---------- Reads ----------
  function board() {
    load();
    const t = today();
    const sortBy = (arr, ...keys) => arr.sort((a, b) => { for (const k of keys) { if (a[k] < b[k]) return -1; if (a[k] > b[k]) return 1; } return 0; });
    const rooms = sortBy([...db.rooms], 'number').map((r) => {
      const mine = db.stays.filter((s) => s.room_id === r.id);
      const arr = sortBy(mine.filter((s) => s.status === 'reserved' && s.check_in_date <= t), 'check_in_date')[0] || null;
      const nxt = sortBy(mine.filter((s) => s.status === 'reserved' && s.check_in_date > t), 'check_in_date')[0] || null;
      return { ...r, currentStay: mine.find((s) => s.status === 'checked_in') || null, arrivalToday: arr, nextReservation: nxt };
    });
    const roomOf = (s) => db.rooms.find((r) => r.id === s.room_id);
    const arrivals = db.stays.filter((s) => s.status === 'reserved' && s.check_in_date <= t)
      .map((s) => ({ ...s, room_number: roomOf(s).number, room_status: roomOf(s).status }));
    const departures = db.stays.filter((s) => s.status === 'checked_in' && s.check_out_date <= t)
      .map((s) => ({ ...s, room_number: roomOf(s).number }));
    const count = (st) => db.rooms.filter((r) => r.status === st).length;
    return copy({
      summary: { total: db.rooms.length, occupied: count('occupied'), available: count('available'), cleaning: count('cleaning'), maintenance: count('maintenance') },
      rooms,
      today: t,
      arrivals: sortBy(arrivals, 'check_in_date', 'room_number'),
      departures: sortBy(departures, 'check_out_date', 'check_out_time', 'room_number'),
    });
  }
  function history({ roomId, limit = 50, offset = 0 } = {}) {
    load();
    limit = Math.min(Math.max(Number(limit) || 50, 1), 200); offset = Math.max(Number(offset) || 0, 0);
    let list = [...db.history].reverse();
    if (roomId) list = list.filter((h) => h.room_id === Number(roomId));
    const items = list.slice(offset, offset + limit).map((h) => {
      const u = db.users.find((x) => x.id === h.user_id); const r = db.rooms.find((x) => x.id === h.room_id); const s = db.stays.find((x) => x.id === h.stay_id);
      return { ...h, room_number: r?.number ?? null, user_name: u?.full_name ?? null, username: u?.username ?? null, guest_name: s?.guest_name ?? null };
    });
    return copy({ items, total: list.length, limit, offset });
  }
  function roomDetail(id, user) {
    load();
    const room = getRoom(id);
    const stays = db.stays.filter((s) => s.room_id === room.id && open(s)).sort((a, b) => (a.check_in_date < b.check_in_date ? -1 : 1));
    return copy({ room, stays, history: can(user, 'history') ? history({ roomId: room.id, limit: 20 }).items : [] });
  }
  function arrivalsFor(date) {
    load();
    const t = today();
    if (!isDate(date)) date = t;
    const items = db.stays.filter((s) => (s.status === 'reserved' && (s.check_in_date === date || (date === t && s.check_in_date < date)))
      || ((s.status === 'checked_in' || s.status === 'checked_out') && s.check_in_date === date && s.checked_in_at))
      .map((s) => { const r = db.rooms.find((x) => x.id === s.room_id); return { ...s, room_number: r.number, room_type: r.room_type, room_status: r.status }; })
      .sort((a, b) => ((a.status === 'reserved' ? 0 : 1) - (b.status === 'reserved' ? 0 : 1)) || (a.room_number < b.room_number ? -1 : 1));
    return copy({ date, today: t, items });
  }

  // ---------- Guest operations ----------
  function addGuest(user, b = {}) {
    requirePerm(user, 'checkin');
    const f = {};
    const guestName = validName(b.guestName, f);
    if (!isDate(b.checkInDate)) f.checkInDate = 'Use a valid date';
    if (!isDate(b.checkOutDate)) f.checkOutDate = 'Use a valid date';
    const checkOutTime = b.checkOutTime || '12:00';
    if (!isTime(checkOutTime)) f.checkOutTime = 'Use HH:MM';
    check(f);
    checkDates(b.checkInDate, b.checkOutDate);
    const checkInNow = b.checkInNow !== false;
    return mutate(() => {
      const room = getRoom(b.roomId);
      if (checkInNow) {
        if (b.checkInDate > today()) throw new AppError(400, 'Cannot check in before the check-in date. Save as a reservation instead.', { checkInDate: 'Is in the future' });
        if (room.status !== 'available') throw new AppError(409, `Room ${room.number} is not available (${room.status})`);
      }
      checkOverlap(room.id, null, b.checkInDate, b.checkOutDate);
      const s = {
        id: ++db.seq.stays, room_id: room.id, guest_name: guestName, phone: String(b.phone || '').trim().slice(0, 40), notes: String(b.notes || '').trim().slice(0, 500),
        check_in_date: b.checkInDate, check_out_date: b.checkOutDate, check_out_time: checkOutTime,
        status: checkInNow ? 'checked_in' : 'reserved', checked_in_at: checkInNow ? nowSql() : null, checked_out_at: null, created_by: user.id, created_at: nowSql(),
      };
      db.stays.push(s);
      if (checkInNow) { setRoom(room, 'occupied'); log(user, room.id, s.id, 'check_in', `${guestName} checked in to room ${room.number} (until ${s.check_out_date} ${s.check_out_time})`); }
      else log(user, room.id, s.id, 'reservation', `Reservation for ${guestName} in room ${room.number}, ${s.check_in_date} to ${s.check_out_date}`);
      return s;
    });
  }
  function checkIn(user, id) {
    requirePerm(user, 'checkin');
    return mutate(() => {
      const s = getStay(id);
      if (s.status !== 'reserved') throw new AppError(409, 'This guest is not waiting to check in');
      if (s.check_in_date > today()) throw new AppError(400, `Check-in date is ${s.check_in_date}`);
      const room = getRoom(s.room_id);
      if (room.status !== 'available') throw new AppError(409, `Room ${room.number} is not ready (${room.status}). Change the room or mark it clean first.`);
      const inDate = s.check_in_date < today() ? today() : s.check_in_date;
      if (s.check_out_date <= inDate) throw new AppError(400, 'Check-out date has passed. Edit the dates first.');
      Object.assign(s, { status: 'checked_in', checked_in_at: nowSql(), check_in_date: inDate });
      setRoom(room, 'occupied');
      log(user, room.id, s.id, 'check_in', `${s.guest_name} checked in to room ${room.number}`);
      return s;
    });
  }
  function checkOut(user, id) {
    requirePerm(user, 'checkout');
    return mutate(() => {
      const s = getStay(id);
      if (s.status !== 'checked_in') throw new AppError(409, 'This guest is not checked in');
      const room = getRoom(s.room_id);
      Object.assign(s, { status: 'checked_out', checked_out_at: nowSql() });
      setRoom(room, 'cleaning');
      log(user, room.id, s.id, 'check_out', `${s.guest_name} checked out of room ${room.number}. Room sent to cleaning.`);
      return s;
    });
  }
  function cancel(user, id) {
    requirePerm(user, 'edit_guests');
    return mutate(() => {
      const s = getStay(id);
      if (s.status !== 'reserved') throw new AppError(409, 'Only reservations that have not checked in can be cancelled');
      s.status = 'cancelled';
      log(user, s.room_id, s.id, 'cancel', `Reservation for ${s.guest_name} in room ${getRoom(s.room_id).number} cancelled`);
      return s;
    });
  }
  function editGuest(user, id, b = {}) {
    requirePerm(user, 'edit_guests');
    const f = {};
    if (b.guestName !== undefined) validName(b.guestName, f);
    if (b.checkInDate !== undefined && !isDate(b.checkInDate)) f.checkInDate = 'Use a valid date';
    if (b.checkOutDate !== undefined && !isDate(b.checkOutDate)) f.checkOutDate = 'Use a valid date';
    if (b.checkOutTime !== undefined && !isTime(b.checkOutTime)) f.checkOutTime = 'Use HH:MM';
    check(f);
    return mutate(() => {
      const s = getStay(id);
      if (!open(s)) throw new AppError(409, 'This stay is closed and cannot be edited');
      const next = {
        guest_name: b.guestName !== undefined ? String(b.guestName).trim() : s.guest_name,
        phone: b.phone !== undefined ? String(b.phone).trim().slice(0, 40) : s.phone,
        notes: b.notes !== undefined ? String(b.notes).trim().slice(0, 500) : s.notes,
        check_in_date: b.checkInDate ?? s.check_in_date,
        check_out_date: b.checkOutDate ?? s.check_out_date,
        check_out_time: b.checkOutTime ?? s.check_out_time,
      };
      checkDates(next.check_in_date, next.check_out_date);
      if (s.status === 'checked_in' && next.check_in_date > today()) throw new AppError(400, 'A checked-in guest cannot have a future check-in date');
      const c = overlap(s.room_id, s.id, next.check_in_date, next.check_out_date);
      if (c) throw new AppError(409, `Those dates clash with ${c.guest_name} (${c.check_in_date} to ${c.check_out_date})`);
      const changes = Object.keys(next).filter((k) => (next[k] ?? '') !== (s[k] ?? ''));
      if (!changes.length) return s;
      const desc = changes.map((k) => `${k.replace(/_/g, ' ')}: ${s[k] || '-'} → ${next[k] || '-'}`).join('; ');
      Object.assign(s, next);
      log(user, s.room_id, s.id, 'edit_guest', `Room ${getRoom(s.room_id).number}, ${s.guest_name}: ${desc}`);
      return s;
    });
  }
  function move(user, id, newRoomId) {
    requirePerm(user, 'edit_guests');
    return mutate(() => {
      const s = getStay(id);
      if (!open(s)) throw new AppError(409, 'This stay is closed');
      const from = getRoom(s.room_id); const to = getRoom(newRoomId);
      if (from.id === to.id) throw new AppError(400, 'Guest is already in that room');
      if (s.status === 'checked_in') {
        if (to.status !== 'available') throw new AppError(409, `Room ${to.number} is not available (${to.status})`);
        checkOverlap(to.id, s.id, s.check_in_date, s.check_out_date);
        s.room_id = to.id; setRoom(from, 'cleaning'); setRoom(to, 'occupied');
        log(user, from.id, s.id, 'room_change', `${s.guest_name} moved from room ${from.number} to ${to.number}. Room ${from.number} sent to cleaning.`);
        log(user, to.id, s.id, 'room_change', `${s.guest_name} moved in from room ${from.number}`);
      } else {
        const c = overlap(to.id, s.id, s.check_in_date, s.check_out_date);
        if (c) throw new AppError(409, `Room ${to.number} is booked for ${c.guest_name} on those dates`);
        s.room_id = to.id;
        log(user, from.id, s.id, 'room_change', `Reservation for ${s.guest_name} moved from room ${from.number} to ${to.number}`);
        log(user, to.id, s.id, 'room_change', `Reservation for ${s.guest_name} moved in from room ${from.number}`);
      }
      return s;
    });
  }
  function roomAction(user, id, b = {}) {
    if (!['mark_clean', 'needs_cleaning', 'start_maintenance', 'end_maintenance'].includes(b.action)) throw new AppError(400, 'Unknown action');
    requirePerm(user, b.action.includes('maintenance') ? 'maintenance' : 'housekeeping');
    return mutate(() => {
      const room = getRoom(id);
      switch (b.action) {
        case 'mark_clean':
          if (room.status !== 'cleaning') throw new AppError(409, `Room ${room.number} is not waiting for cleaning`);
          setRoom(room, 'available'); log(user, room.id, null, 'mark_clean', `Room ${room.number} marked clean and available`); break;
        case 'needs_cleaning':
          if (room.status !== 'available') throw new AppError(409, 'Only available rooms can be sent to cleaning');
          setRoom(room, 'cleaning'); log(user, room.id, null, 'needs_cleaning', `Room ${room.number} sent to cleaning`); break;
        case 'start_maintenance': {
          if (room.status === 'occupied') throw new AppError(409, `Room ${room.number} is occupied. Move or check out the guest first.`);
          if (room.status === 'maintenance') throw new AppError(409, `Room ${room.number} is already under maintenance`);
          const note = String(b.note || '').trim().slice(0, 200);
          setRoom(room, 'maintenance', note || null); log(user, room.id, null, 'maintenance_start', `Room ${room.number} set to maintenance${note ? `: ${note}` : ''}`); break;
        }
        case 'end_maintenance': {
          if (room.status !== 'maintenance') throw new AppError(409, `Room ${room.number} is not under maintenance`);
          const next = b.next === 'cleaning' ? 'cleaning' : 'available';
          setRoom(room, next); log(user, room.id, null, 'maintenance_end', `Room ${room.number} maintenance finished, now ${next === 'available' ? 'available' : 'waiting for cleaning'}`); break;
        }
        default: throw new AppError(400, 'Unknown action');
      }
      return room;
    });
  }

  // ---------- Staff ----------
  const validUsername = (v, f) => { const u = String(v ?? '').trim(); if (!/^[a-zA-Z0-9._-]{3,30}$/.test(u)) f.username = '3–30 letters, numbers, . _ -'; return u; };
  const validPerms = (p) => { if (!Array.isArray(p) || p.some((x) => !PERM_KEYS.includes(x))) throw new AppError(400, 'Invalid permissions'); return [...new Set(p)].sort(); };
  const activeAdmins = () => liveUsers().filter((x) => x.role === 'admin' && x.active).length;
  const getUser = (id) => { const u = liveUsers().find((x) => x.id === Number(id)); if (!u) throw new AppError(404, 'User not found'); return u; };

  async function createUser(admin, b = {}) {
    const f = {};
    const username = validUsername(b.username, f);
    const fullName = validName(b.fullName, f, 'fullName');
    if (String(b.password || '').length < 6) f.password = 'At least 6 characters';
    if (!['admin', 'reception'].includes(b.role)) f.role = 'Choose a role';
    check(f);
    const permissions = b.permissions ? validPerms(b.permissions) : PERM_KEYS;
    load();
    if (db.users.some((u) => u.username.toLowerCase() === username.toLowerCase())) throw new AppError(409, 'That username is taken', { username: 'Already taken' });
    const salt = newSalt(); const password_hash = await hash(b.password, salt);
    return publicUser(mutate(() => {
      const u = { id: ++db.seq.users, username, full_name: fullName, title: String(b.title || '').trim().slice(0, 60), salt, password_hash, role: b.role, permissions, active: 1, deleted: 0, created_at: nowSql() };
      db.users.push(u);
      log(admin, null, null, 'user_create', `Created ${u.role} account "${username}" (${fullName})`);
      return u;
    }));
  }
  async function updateUser(admin, id, b = {}) {
    const f = {};
    const username = b.username !== undefined ? validUsername(b.username, f) : undefined;
    const fullName = b.fullName !== undefined ? validName(b.fullName, f, 'fullName') : undefined;
    if (b.password && String(b.password).length < 6) f.password = 'At least 6 characters';
    check(f);
    const permissions = b.permissions !== undefined ? validPerms(b.permissions) : undefined;
    const newHash = b.password ? await (async () => { const salt = newSalt(); return { salt, h: await hash(b.password, salt) }; })() : null;
    return publicUser(mutate(() => {
      const u = getUser(id);
      const demoting = (b.role && b.role !== 'admin') || b.active === false;
      if (u.role === 'admin' && u.active && demoting && activeAdmins() <= 1) throw new AppError(409, 'There must be at least one active admin');
      if (u.id === admin.id && b.active === false) throw new AppError(409, 'You cannot disable your own account');
      if (u.id === admin.id && b.role && b.role !== 'admin') throw new AppError(409, 'You cannot remove your own admin role');
      const changes = [];
      if (username && username.toLowerCase() !== u.username.toLowerCase()) {
        if (db.users.some((x) => x.id !== u.id && x.username.toLowerCase() === username.toLowerCase())) throw new AppError(409, 'That username is taken', { username: 'Already taken' });
        u.username = username; changes.push(`username → ${username}`);
      }
      if (fullName && fullName !== u.full_name) { u.full_name = fullName; changes.push(`name → ${fullName}`); }
      if (b.title !== undefined) { const t = String(b.title).trim().slice(0, 60); if (t !== (u.title || '')) { u.title = t; changes.push(`job title → ${t || '-'}`); } }
      if (b.role && ['admin', 'reception'].includes(b.role) && b.role !== u.role) { u.role = b.role; changes.push(`role → ${b.role}`); }
      if (permissions && JSON.stringify(permissions) !== JSON.stringify([...(u.permissions || PERM_KEYS)].sort())) { u.permissions = permissions; changes.push('permissions updated'); }
      if (b.active !== undefined && b.active !== !!u.active) { u.active = b.active ? 1 : 0; changes.push(b.active ? 'enabled' : 'disabled'); }
      if (newHash) { u.salt = newHash.salt; u.password_hash = newHash.h; changes.push('password reset'); }
      if (changes.length) log(admin, null, null, 'user_update', `Account "${u.username}": ${changes.join(', ')}`);
      return u;
    }));
  }
  function deleteUser(admin, id) {
    return mutate(() => {
      const u = getUser(id);
      if (u.id === admin.id) throw new AppError(409, 'You cannot remove your own account');
      if (u.role === 'admin' && u.active && activeAdmins() <= 1) throw new AppError(409, 'There must be at least one active admin');
      log(admin, null, null, 'user_delete', `Removed account "${u.username}" (${u.full_name})`);
      u.deleted = 1; u.active = 0; u.username = `${u.username}#deleted-${u.id}`;
      return { ok: true };
    });
  }
  async function changeOwnPassword(user, b = {}) {
    if ((await hash(String(b.currentPassword || ''), user.salt)) !== user.password_hash) throw new AppError(400, 'Current password is wrong', { currentPassword: 'Wrong password' });
    if (String(b.newPassword || '').length < 6) throw new AppError(400, 'New password must be at least 6 characters', { newPassword: 'At least 6 characters' });
    const salt = newSalt(); const h = await hash(b.newPassword, salt);
    return mutate(() => {
      const u = getUser(user.id); u.salt = salt; u.password_hash = h;
      log(u, null, null, 'user_update', `${u.full_name} changed their own password`);
      return { ok: true };
    });
  }

  // ---------- Session ----------
  function currentUser() {
    load();
    const id = Number(localStorage.getItem(SESSION_KEY));
    return db.users.find((u) => u.id === id && u.active && !u.deleted) || null;
  }
  async function login(b = {}) {
    load();
    const u = db.users.find((x) => x.username.toLowerCase() === String(b.username || '').trim().toLowerCase() && x.active && !x.deleted);
    if (!u || (await hash(String(b.password || ''), u.salt)) !== u.password_hash) throw new AppError(401, 'Wrong username or password');
    localStorage.setItem(SESSION_KEY, String(u.id));
    return { user: publicUser(u) };
  }

  // ---------- Backup ----------
  function exportData() { load(); return JSON.stringify({ app: 'hotel-front-desk', version: 1, exportedAt: new Date().toISOString(), data: db }, null, 2); }
  function importData(admin, text) {
    let parsed; try { parsed = JSON.parse(text); } catch { throw new AppError(400, 'That file is not a valid backup'); }
    const d = parsed?.data;
    if (!d || !Array.isArray(d.rooms) || !Array.isArray(d.users) || !Array.isArray(d.stays) || !Array.isArray(d.history) || !d.users.some((u) => u.role === 'admin' && u.active)) throw new AppError(400, 'That file is not a valid backup');
    db = d; save();
    if (!d.users.some((u) => u.id === admin.id && u.active)) localStorage.removeItem(SESSION_KEY);
    return { ok: true };
  }

  // ---------- Router (same URLs as the server version) ----------
  async function request(method, url, body) {
    await init();
    const [path, qs] = url.split('?');
    const query = Object.fromEntries(new URLSearchParams(qs || ''));
    const m = (re) => path.match(re);
    if (method === 'POST' && path === '/api/auth/login') return login(body);
    if (method === 'POST' && path === '/api/auth/logout') { localStorage.removeItem(SESSION_KEY); return { ok: true }; }
    const user = currentUser();
    if (!user) throw new AppError(401, 'Please sign in');
    const admin = () => { if (user.role !== 'admin') throw new AppError(403, 'Admins only'); };
    let r;
    if (method === 'GET' && path === '/api/me') return { user: publicUser(user), today: today(), permissions: PERMISSIONS };
    if (method === 'POST' && path === '/api/me/password') return changeOwnPassword(user, body);
    if (method === 'GET' && path === '/api/arrivals') return arrivalsFor(query.date);
    if (method === 'GET' && path === '/api/board') return board();
    if (method === 'GET' && (r = m(/^\/api\/rooms\/(\d+)$/))) return roomDetail(r[1], user);
    if (method === 'POST' && (r = m(/^\/api\/rooms\/(\d+)\/status$/))) return roomAction(user, r[1], body);
    if (method === 'POST' && path === '/api/stays') return addGuest(user, body);
    if (method === 'PATCH' && (r = m(/^\/api\/stays\/(\d+)$/))) return editGuest(user, r[1], body);
    if (method === 'POST' && (r = m(/^\/api\/stays\/(\d+)\/(check-in|check-out|cancel|move)$/))) {
      return { 'check-in': () => checkIn(user, r[1]), 'check-out': () => checkOut(user, r[1]), cancel: () => cancel(user, r[1]), move: () => move(user, r[1], body?.roomId) }[r[2]]();
    }
    if (method === 'GET' && path === '/api/history') { requirePerm(user, 'history'); return history(query); }
    if (method === 'GET' && path === '/api/users') { admin(); load(); return liveUsers().map(publicUser); }
    if (method === 'POST' && path === '/api/users') { admin(); return createUser(user, body); }
    if (method === 'PATCH' && (r = m(/^\/api\/users\/(\d+)$/))) { admin(); return updateUser(user, r[1], body); }
    if (method === 'DELETE' && (r = m(/^\/api\/users\/(\d+)$/))) { admin(); return deleteUser(user, r[1]); }
    if (method === 'GET' && path === '/api/backup') { admin(); return exportData(); }
    if (method === 'POST' && path === '/api/backup') { admin(); return importData(user, body?.text); }
    throw new AppError(404, 'Not found');
  }

  return { request, STORAGE_KEY: KEY };
})();
