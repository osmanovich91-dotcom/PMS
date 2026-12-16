const path = require('node:path');
if (process.env.HOTEL_TZ) process.env.TZ = process.env.HOTEL_TZ;
const { openDb } = require('./db');
const { createApp } = require('./app');

const PORT = Number(process.env.PORT) || 3000;
const DB_FILE = process.env.DATABASE_FILE || path.join(__dirname, '..', 'data', 'hotel.db');

const db = openDb(DB_FILE);
const app = createApp(db, { trustProxy: process.env.TRUST_PROXY === '1' });
app.listen(PORT, () => {
  console.log(JSON.stringify({ level: 'info', msg: `Hotel desk running on http://localhost:${PORT}`, db: DB_FILE, tz: process.env.TZ || 'system' }));
});
