// HTTP layer: auth, JSON API, live updates (Server-Sent Events) and static files.
const express = require('express');
const crypto = require('node:crypto');
const path = require('node:path');
const bcrypt = require('bcryptjs');
const { createServices, AppError, PERMISSIONS } = require('./services');

const SESSION_DAYS = 7;
const COOKIE = 'hotel_session';

function parseCookies(header = '') {
  return Object.fromEntries(header.split(';').map((p) => p.trim().split('=')).filter(([k]) => k).map(([k, ...v]) => [k, decodeURIComponent(v.join('='))]));
}

function createApp(db, opts = {}) {
  const svc = createServices(db, opts);
  const app = express();
  const secureCookies = opts.secureCookies ?? process.env.NODE_ENV === 'production';
  app.disable('x-powered-by');
  if (opts.trustProxy) app.set('trust proxy', 1);
  app.use(express.json({ limit: '50kb' }));
  app.use((req, res, next) => {
    res.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'same-origin' });
    next();
  });

  // ---------- Live updates ----------
  const clients = new Set();
  const broadcast = () => { for (const res of clients) res.write(`event: change\ndata: ${Date.now()}\n\n`); };
  // Turn missed arrivals into no-shows at 23:59 hotel time, even if nobody has the site open.
  setInterval(() => { try { if (svc.markNoShows()) broadcast(); } catch { /* try again next minute */ } }, 60000).unref();
  const keepAlive = setInterval(() => { for (const res of clients) res.write(': ping\n\n'); }, 25000);
  keepAlive.unref();

  // ---------- Auth ----------
  const loginAttempts = new Map(); // ip -> { count, until }
  function authenticate(req) {
    const token = parseCookies(req.headers.cookie)[COOKIE];
    if (!token) return null;
    const hash = crypto.createHash('sha256').update(token).digest('hex');
    const row = db.prepare(`
      SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token = ? AND s.expires_at > datetime('now') AND u.active = 1 AND u.deleted = 0`).get(hash);
    return row || null;
  }
  const requireAuth = (req, res, next) => {
    const user = authenticate(req);
    if (!user) return res.status(401).json({ error: 'Please sign in' });
    req.user = user;
    next();
  };
  const requireAdmin = (req, res, next) => (req.user.role === 'admin' ? next() : res.status(403).json({ error: 'Admins only' }));
  // Wrap mutating handlers: run, broadcast change, reply.
  const mutate = (fn) => (req, res, next) => {
    try {
      const out = fn(req);
      broadcast();
      res.json(out);
    } catch (e) { next(e); }
  };
  const read = (fn) => (req, res, next) => { try { res.json(fn(req)); } catch (e) { next(e); } };

  app.post('/api/auth/login', (req, res) => {
    const ip = req.ip;
    const a = loginAttempts.get(ip);
    if (a && a.until > Date.now()) return res.status(429).json({ error: 'Too many attempts. Try again in a minute.' });
    const { username, password } = req.body || {};
    const user = typeof username === 'string' && db.prepare('SELECT * FROM users WHERE username = ? AND active = 1 AND deleted = 0').get(username.trim());
    if (!user || typeof password !== 'string' || !bcrypt.compareSync(password, user.password_hash)) {
      const count = (a?.count || 0) + 1;
      loginAttempts.set(ip, { count: count >= 5 ? 0 : count, until: count >= 5 ? Date.now() + 60000 : 0 });
      return res.status(401).json({ error: 'Wrong username or password' });
    }
    loginAttempts.delete(ip);
    const token = crypto.randomBytes(32).toString('base64url');
    const hash = crypto.createHash('sha256').update(token).digest('hex');
    db.prepare("DELETE FROM sessions WHERE expires_at < datetime('now')").run();
    db.prepare(`INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, datetime('now', '+${SESSION_DAYS} days'))`).run(hash, user.id);
    res.cookie(COOKIE, token, { httpOnly: true, sameSite: 'lax', secure: secureCookies, maxAge: SESSION_DAYS * 864e5, path: '/' });
    res.json({ user: svc.publicUser(user) });
  });

  app.post('/api/auth/logout', (req, res) => {
    const token = parseCookies(req.headers.cookie)[COOKIE];
    if (token) db.prepare('DELETE FROM sessions WHERE token = ?').run(crypto.createHash('sha256').update(token).digest('hex'));
    res.clearCookie(COOKIE, { path: '/' });
    res.json({ ok: true });
  });

  app.get('/api/health', (req, res) => res.json({ ok: true }));

  app.use('/api', requireAuth);
  app.get('/api/me', (req, res) => res.json({ user: svc.publicUser(req.user), today: svc.today(), permissions: PERMISSIONS, hotelNow: svc.clock(), timeZone: svc.timeZone }));
  app.post('/api/me/password', (req, res, next) => { try { res.json(svc.changeOwnPassword(req.user, req.body)); } catch (e) { next(e); } });

  app.get('/api/events', (req, res) => {
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    res.write('retry: 3000\n\n');
    clients.add(res);
    req.on('close', () => clients.delete(res));
  });

  // Everything the homepage needs in one call.
  app.get('/api/board', read(() => (svc.markNoShows() && broadcast(), { hotelNow: svc.clock(), summary: svc.summary(), rooms: svc.listRooms(), ...svc.todayLists() })));
  app.get('/api/rooms/:id', read((req) => svc.roomDetail(Number(req.params.id), req.user)));
  app.get('/api/arrivals', read((req) => (svc.markNoShows() && broadcast(), { ...svc.arrivalsFor(req.query.date), hotelNow: svc.clock() })));
  app.get('/api/no-shows', read((req) => (svc.markNoShows() && broadcast(), svc.listNoShows(req.query))));
  app.post('/api/stays/:id/no-show', mutate((req) => svc.markNoShow(req.user, Number(req.params.id))));
  app.post('/api/stays/:id/restore', mutate((req) => svc.restoreNoShow(req.user, Number(req.params.id))));
  app.post('/api/rooms/:id/status', mutate((req) => svc.roomAction(req.user, Number(req.params.id), req.body)));

  app.post('/api/stays', mutate((req) => svc.addGuest(req.user, req.body)));
  app.post('/api/import', mutate((req) => svc.importBookings(req.user, req.body?.rows)));
  app.patch('/api/stays/:id', mutate((req) => svc.editGuest(req.user, Number(req.params.id), req.body)));
  app.post('/api/stays/:id/check-in', mutate((req) => svc.checkIn(req.user, Number(req.params.id), req.body || {})));
  app.post('/api/stays/:id/payments', mutate((req) => svc.addPayment(req.user, Number(req.params.id), req.body)));
  app.post('/api/stays/:id/check-out', mutate((req) => svc.checkOut(req.user, Number(req.params.id))));
  app.post('/api/stays/:id/cancel', mutate((req) => svc.cancelReservation(req.user, Number(req.params.id))));
  app.post('/api/stays/:id/move', mutate((req) => svc.changeRoom(req.user, Number(req.params.id), req.body?.roomId)));

  app.get('/api/history', (req, res, next) => (svc.can(req.user, 'history') ? next() : res.status(403).json({ error: 'Your account cannot view history' })), read((req) => svc.listHistory({ roomId: req.query.roomId, limit: req.query.limit, offset: req.query.offset })));

  app.get('/api/users', requireAdmin, read(() => svc.listUsers()));
  app.post('/api/users', requireAdmin, mutate((req) => svc.createUser(req.user, req.body)));
  app.patch('/api/users/:id', requireAdmin, mutate((req) => svc.updateUser(req.user, Number(req.params.id), req.body)));
  app.delete('/api/users/:id', requireAdmin, mutate((req) => svc.deleteUser(req.user, Number(req.params.id))));

  app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

  app.use(express.static(path.join(__dirname, '..', 'public'), { extensions: ['html'] }));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err instanceof AppError) return res.status(err.status).json({ error: err.message, fields: err.details });
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON' });
    console.error(JSON.stringify({ level: 'error', msg: err.message, stack: err.stack, path: req.path }));
    res.status(500).json({ error: 'Something went wrong' });
  });

  app.locals.services = svc;
  return app;
}

module.exports = { createApp };
