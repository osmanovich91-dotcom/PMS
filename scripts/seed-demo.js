// Fills the database with sample guests so you can see every room state.
// Usage: npm run seed-demo   (only use on an empty/test database)
const path = require('node:path');
if (process.env.HOTEL_TZ) process.env.TZ = process.env.HOTEL_TZ;
const { openDb } = require('../src/db');
const { createServices, localToday } = require('../src/services');

const db = openDb(process.env.DATABASE_FILE || path.join(__dirname, '..', 'data', 'hotel.db'));
const svc = createServices(db);
const admin = db.prepare("SELECT * FROM users WHERE role = 'admin' ORDER BY id LIMIT 1").get();
const today = localToday();
const add = (n) => { const t = new Date(today + 'T12:00:00'); t.setDate(t.getDate() + n); return localToday(t); };
const room = (num) => db.prepare('SELECT id FROM rooms WHERE number = ?').get(num).id;

if (db.prepare("SELECT COUNT(*) n FROM stays").get().n > 0) { console.log('Database already has guests; skipping demo seed.'); process.exit(0); }

const guests = [
  ['101', 'Ahmed Mohamed', -1, 1, '12:00'],
  ['105', 'Sofia Rossi', -3, 0, '11:00'],
  ['107', 'James Carter', 0, 3, '12:00'],
  ['202', 'Yuki Tanaka', -2, 2, '10:00'],
  ['204', 'Fatima Al-Sayed', -1, 0, '12:00'],
  ['206', 'Lucas Martin', 0, 4, '12:00'],
  ['209', 'Amara Okafor', -4, 1, '14:00'],
];
for (const [num, name, inOff, outOff, time] of guests) {
  svc.addGuest(admin, { roomId: room(num), guestName: name, checkInDate: add(inOff), checkOutDate: add(outOff), checkOutTime: time, checkInNow: true });
}
svc.addGuest(admin, { roomId: room('102'), guestName: 'Maria Gonzalez', checkInDate: today, checkOutDate: add(2), checkInNow: false });
svc.addGuest(admin, { roomId: room('208'), guestName: 'Omar Haddad', checkInDate: today, checkOutDate: add(3), checkInNow: false });
svc.addGuest(admin, { roomId: room('110'), guestName: 'Chen Wei', checkInDate: add(2), checkOutDate: add(5), checkInNow: false });
for (const num of ['103', '203']) svc.roomAction(admin, room(num), { action: 'needs_cleaning' });
svc.roomAction(admin, room('104'), { action: 'start_maintenance', note: 'Bathroom leak' });
console.log('Demo data added.');
