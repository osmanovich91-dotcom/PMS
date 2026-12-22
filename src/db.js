// Database setup: schema, migrations, and seed data (SQLite via node:sqlite).
const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
const fs = require('node:fs');
const bcrypt = require('bcryptjs');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT NOT NULL UNIQUE COLLATE NOCASE,
  full_name     TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('admin','reception')),
  active        INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS sessions (
  token      TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS rooms (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  number     TEXT NOT NULL UNIQUE,
  room_type  TEXT NOT NULL DEFAULT 'Double',
  status     TEXT NOT NULL CHECK (status IN ('available','occupied','cleaning','maintenance')),
  status_note TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- A stay is one guest booking. reserved -> checked_in -> checked_out (or cancelled).
CREATE TABLE IF NOT EXISTS stays (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  room_id         INTEGER REFERENCES rooms(id),            -- NULL = reservation without a room yet
  guest_name      TEXT NOT NULL,
  phone           TEXT,
  notes           TEXT,
  check_in_date   TEXT NOT NULL,          -- YYYY-MM-DD
  check_out_date  TEXT NOT NULL,          -- YYYY-MM-DD
  check_out_time  TEXT NOT NULL DEFAULT '12:00', -- HH:MM
  status          TEXT NOT NULL CHECK (status IN ('reserved','checked_in','checked_out','cancelled','no_show')),
  checked_in_at   TEXT,
  checked_out_at  TEXT,
  created_by      INTEGER REFERENCES users(id),
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  amount_usd      REAL NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_stays_room_status ON stays(room_id, status);
CREATE INDEX IF NOT EXISTS idx_stays_dates ON stays(check_in_date, check_out_date);

-- Audit trail: every room transaction and who did it.
CREATE TABLE IF NOT EXISTS history (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  room_id    INTEGER REFERENCES rooms(id),
  stay_id    INTEGER REFERENCES stays(id),
  user_id    INTEGER REFERENCES users(id),
  action     TEXT NOT NULL,
  details    TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_history_room ON history(room_id, created_at);
CREATE INDEX IF NOT EXISTS idx_history_created ON history(created_at);
`;

// Rooms 1–18, then the two named suites (shown in this order).
const ROOM_NUMBERS = [...Array.from({ length: 18 }, (_, i) => String(i + 1)), 'Superior Suite', 'Family Suite'];

function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;');
  db.exec(SCHEMA);
  migrate(db);
  seed(db);
  return db;
}

// Add columns introduced after the first release (safe to run every start).
function migrate(db) {
  const cols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
  if (!cols.includes('title')) db.exec("ALTER TABLE users ADD COLUMN title TEXT NOT NULL DEFAULT ''");
  if (!cols.includes('permissions')) db.exec("ALTER TABLE users ADD COLUMN permissions TEXT NOT NULL DEFAULT '[\"checkin\",\"checkout\",\"edit_guests\",\"housekeeping\",\"maintenance\",\"history\"]'");
  if (!cols.includes('deleted')) db.exec('ALTER TABLE users ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0');

  // v3: reservations may have no room yet, a USD amount, and payments.
  const stayCols = db.prepare('PRAGMA table_info(stays)').all();
  if (stayCols.find((c) => c.name === 'room_id')?.notnull) {
    db.exec(`
      PRAGMA foreign_keys = OFF;
      BEGIN;
      CREATE TABLE stays_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        room_id INTEGER REFERENCES rooms(id),
        guest_name TEXT NOT NULL, phone TEXT, notes TEXT,
        check_in_date TEXT NOT NULL, check_out_date TEXT NOT NULL, check_out_time TEXT NOT NULL DEFAULT '12:00',
        status TEXT NOT NULL CHECK (status IN ('reserved','checked_in','checked_out','cancelled','no_show')),
        checked_in_at TEXT, checked_out_at TEXT, created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        amount_usd REAL NOT NULL DEFAULT 0
      );
      INSERT INTO stays_new (id, room_id, guest_name, phone, notes, check_in_date, check_out_date, check_out_time, status, checked_in_at, checked_out_at, created_by, created_at)
        SELECT id, room_id, guest_name, phone, notes, check_in_date, check_out_date, check_out_time, status, checked_in_at, checked_out_at, created_by, created_at FROM stays;
      DROP TABLE stays;
      ALTER TABLE stays_new RENAME TO stays;
      CREATE INDEX IF NOT EXISTS idx_stays_room_status ON stays(room_id, status);
      CREATE INDEX IF NOT EXISTS idx_stays_dates ON stays(check_in_date, check_out_date);
      COMMIT;
      PRAGMA foreign_keys = ON;`);
  }
  if (!db.prepare('PRAGMA table_info(stays)').all().some((c) => c.name === 'booking_ref')) db.exec('ALTER TABLE stays ADD COLUMN booking_ref TEXT');
  // v6: no-shows. SQLite cannot alter a CHECK, so rebuild the table once if it lacks 'no_show'.
  const staysSql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'stays'").get().sql;
  if (!staysSql.includes('no_show')) {
    const cols = db.prepare('PRAGMA table_info(stays)').all().map((c) => c.name).join(', ');
    db.exec(`PRAGMA foreign_keys = OFF; BEGIN;
      CREATE TABLE stays_new (${staysSql.slice(staysSql.indexOf('(') + 1, staysSql.lastIndexOf(')')).replace("'cancelled')", "'cancelled','no_show')")});
      INSERT INTO stays_new (${cols}) SELECT ${cols} FROM stays;
      DROP TABLE stays;
      ALTER TABLE stays_new RENAME TO stays;
      CREATE INDEX IF NOT EXISTS idx_stays_room_status ON stays(room_id, status);
      CREATE INDEX IF NOT EXISTS idx_stays_dates ON stays(check_in_date, check_out_date);
      COMMIT; PRAGMA foreign_keys = ON;`);
  }
  const sc = db.prepare('PRAGMA table_info(stays)').all().map((c) => c.name);
  if (!sc.includes('no_show_at')) db.exec('ALTER TABLE stays ADD COLUMN no_show_at TEXT');
  if (!sc.includes('restored')) db.exec('ALTER TABLE stays ADD COLUMN restored INTEGER NOT NULL DEFAULT 0');
  if (!sc.includes('no_show_by')) db.exec('ALTER TABLE stays ADD COLUMN no_show_by INTEGER REFERENCES users(id)');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_stays_booking_ref ON stays(booking_ref) WHERE booking_ref IS NOT NULL');
  db.exec(`CREATE TABLE IF NOT EXISTS payments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    stay_id INTEGER NOT NULL REFERENCES stays(id),
    amount REAL NOT NULL CHECK (amount > 0),
    currency TEXT NOT NULL CHECK (currency IN ('USD','EUR','EGP','GBP','CARD','OTHER')),
    note TEXT NOT NULL DEFAULT '',
    user_id INTEGER REFERENCES users(id),
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_payments_stay ON payments(stay_id);`);
}

function seed(db) {
  const roomCount = db.prepare('SELECT COUNT(*) AS n FROM rooms').get().n;
  if (roomCount === 0) {
    const ins = db.prepare("INSERT INTO rooms (number, room_type, status) VALUES (?, ?, 'available')");
    ROOM_NUMBERS.forEach((n, i) => ins.run(n, i >= 18 || i % 5 === 4 ? 'Suite' : i % 2 ? 'Twin' : 'Double'));
  }
  const userCount = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  if (userCount === 0) {
    const pw = process.env.ADMIN_PASSWORD || 'admin123';
    db.prepare("INSERT INTO users (username, full_name, password_hash, role) VALUES (?, ?, ?, 'admin')")
      .run(process.env.ADMIN_USERNAME || 'admin', 'Hotel Owner', bcrypt.hashSync(pw, 10));
  }
}

// Run fn inside a transaction; roll back on any thrown error.
function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

module.exports = { openDb, tx, ROOM_NUMBERS };
