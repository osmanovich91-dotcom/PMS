/* Shared backend: every desk and phone talks to the same Supabase database.
   All rules live in the database (supabase/schema.sql); this file only maps the site's
   requests onto the public.pms_call function. The publishable key is safe to ship:
   tables are locked, and every call needs a staff sign-in token. */
const LocalBackend = (() => {
  'use strict';
  const SUPABASE_URL = 'https://slqbuyssoxnrmstvzxfj.supabase.co';
  const SUPABASE_KEY = 'sb_publishable_OKsF0XJyQxsOkJgJSFcjqw_C4GkvW3x';
  const TOKEN_KEY = 'hotelDesk.token';
  const STORAGE_KEY = 'hotelDesk.version'; // other tabs listen for this

  class AppError extends Error { constructor(status, message, fields) { super(message); this.status = status; this.fields = fields; } }

  const localToday = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

  async function rpc(fn, args) {
    let res;
    try {
      res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${fn}`, {
        method: 'POST',
        headers: { apikey: SUPABASE_KEY, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(args),
      });
    } catch {
      throw new AppError(0, 'Cannot reach the hotel database. Check the internet connection.');
    }
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      const status = Number(data?.hint) || res.status;
      let fields;
      try { fields = data?.details ? JSON.parse(data.details) : undefined; } catch { fields = undefined; }
      if (status === 401) localStorage.removeItem(TOKEN_KEY);
      throw new AppError(status, data?.message || `Request failed (${res.status})`, fields);
    }
    return data;
  }

  let lastVersion = null;
  async function call(action, args = {}) {
    const out = await rpc('pms_call', { p_token: localStorage.getItem(TOKEN_KEY) || '', p_action: action, p_args: args, p_today: localToday() });
    return out;
  }
  async function mutate(action, args) {
    const out = await call(action, args);
    // Let other tabs on this computer refresh at once; other devices pick it up via polling.
    localStorage.setItem(STORAGE_KEY, String(Date.now()));
    return out;
  }

  async function request(method, url, body = {}) {
    const [path, qs] = url.split('?');
    const q = Object.fromEntries(new URLSearchParams(qs || ''));
    const m = (re) => path.match(re);
    let r;
    if (method === 'POST' && path === '/api/auth/login') {
      const out = await rpc('pms_login', { p_username: body.username || '', p_password: body.password || '' });
      if (out?.error) throw new AppError(out.status || 401, out.error);
      localStorage.setItem(TOKEN_KEY, out.token);
      return { user: out.user };
    }
    if (method === 'POST' && path === '/api/auth/logout') {
      const t = localStorage.getItem(TOKEN_KEY);
      localStorage.removeItem(TOKEN_KEY);
      if (t) await rpc('pms_logout', { p_token: t }).catch(() => {});
      return { ok: true };
    }
    if (!localStorage.getItem(TOKEN_KEY)) throw new AppError(401, 'Please sign in');
    if (method === 'GET' && path === '/api/me') return call('me');
    if (method === 'POST' && path === '/api/me/password') return call('my_password', body);
    if (method === 'GET' && path === '/api/version') return call('version');
    if (method === 'GET' && path === '/api/board') return call('board');
    if (method === 'GET' && path === '/api/arrivals') return call('arrivals', { date: q.date });
    if (method === 'GET' && (r = m(/^\/api\/rooms\/(\d+)$/))) return call('room', { id: Number(r[1]) });
    if (method === 'GET' && path === '/api/no-shows') return call('no_shows', { from: q.from || '', to: q.to || '' });
    if (method === 'POST' && (r = m(/^\/api\/stays\/(\d+)\/no-show$/))) return mutate('no_show', { id: Number(r[1]) });
    if (method === 'POST' && (r = m(/^\/api\/stays\/(\d+)\/restore$/))) return mutate('restore_no_show', { id: Number(r[1]) });
    if (method === 'POST' && (r = m(/^\/api\/rooms\/(\d+)\/status$/))) return mutate('room_action', { ...body, id: Number(r[1]) });
    if (method === 'POST' && path === '/api/stays') return mutate('add_guest', body);
    if (method === 'POST' && path === '/api/import') return mutate('import', { rows: body?.rows || [] });
    if (method === 'PATCH' && (r = m(/^\/api\/stays\/(\d+)$/))) return mutate('edit_guest', { ...body, id: Number(r[1]) });
    if (method === 'POST' && (r = m(/^\/api\/stays\/(\d+)\/(check-in|check-out|cancel|move)$/))) {
      const action = { 'check-in': 'check_in', 'check-out': 'check_out', cancel: 'cancel', move: 'move' }[r[2]];
      return mutate(action, { id: Number(r[1]), roomId: body?.roomId ?? null, payments: body?.payments || [] });
    }
    if (method === 'POST' && (r = m(/^\/api\/stays\/(\d+)\/payments$/))) return mutate('add_payment', { ...body, id: Number(r[1]) });
    if (method === 'GET' && path === '/api/history') return call('history', { roomId: q.roomId || '', limit: Number(q.limit) || 50, offset: Number(q.offset) || 0 });
    if (method === 'GET' && path === '/api/users') return call('user_list');
    if (method === 'POST' && path === '/api/users') return mutate('user_create', body);
    if (method === 'PATCH' && (r = m(/^\/api\/users\/(\d+)$/))) return mutate('user_update', { ...body, id: Number(r[1]) });
    if (method === 'DELETE' && (r = m(/^\/api\/users\/(\d+)$/))) return mutate('user_delete', { id: Number(r[1]) });
    if (method === 'GET' && path === '/api/backup') return JSON.stringify(await call('export'), null, 2);
    throw new AppError(404, 'Not found');
  }

  // Poll the database version so every device updates within a few seconds.
  function watch(onChange, everyMs = 4000) {
    let stopped = false;
    async function tick() {
      if (stopped) return;
      if (!document.hidden && localStorage.getItem(TOKEN_KEY)) {
        try {
          const { version } = await call('version');
          if (lastVersion !== null && version !== lastVersion) onChange();
          lastVersion = version;
        } catch { /* offline: try again next tick */ }
      }
      setTimeout(tick, everyMs);
    }
    tick();
    return () => { stopped = true; };
  }

  return { request, watch, STORAGE_KEY, shared: true };
})();
