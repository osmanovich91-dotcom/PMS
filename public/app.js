/* Front desk app: vanilla JS, no build step. */
(() => {
  'use strict';

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const STATUS_LABEL = { occupied: 'Occupied', available: 'Available', cleaning: 'Cleaning', maintenance: 'Maintenance' };
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  const state = { me: null, today: null, board: null, filter: 'all', openRoomId: null, historyOffset: 0, permLabels: {}, ciDate: null, editingUserId: null, tz: 'Africa/Cairo', ciData: null, nsDate: null };
  const can = (p) => !!state.me && (state.me.role === 'admin' || (state.me.permissions || []).includes(p));

  // ---------- Helpers ----------
  function fmtDate(iso) {
    if (!iso) return '';
    const [y, m, d] = iso.split('-').map(Number);
    const thisYear = state.today ? Number(state.today.slice(0, 4)) : y;
    return `${d} ${MONTHS[m - 1]}${y !== thisYear ? ` ${y}` : ''}`;
  }
  function fmtDateTime(sqlUtc) {
    // history timestamps are stored as UTC "YYYY-MM-DD HH:MM:SS"
    const d = new Date(sqlUtc.replace(' ', 'T') + 'Z');
    return d.toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  }
  // Hotel wall-clock time ('YYYY-MM-DDTHH:MM') in the hotel's time zone, whatever the device's zone is.
  function hotelNow() {
    try {
      const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: state.tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
        .formatToParts(new Date()).map((x) => [x.type, x.value]));
      return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
    } catch { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}T${d.toTimeString().slice(0, 5)}`; }
  }
  // The No show button appears from 23:55 hotel time on the check-in date (and after it).
  // A reservation restored from the No-Show list can be marked again at any time.
  const noShowDue = (s) => s.status === 'reserved' && (!!s.restored || hotelNow() >= `${s.check_in_date}T23:55`);
  const noShowBtn = (s) => (can('checkin') && noShowDue(s) ? `<button class="btn btn-noshow btn-sm" data-noshow="${s.id}" data-name="${esc(s.guest_name)}">No show</button>` : '');
  // "Room 7" for numbered rooms, just the name for named rooms like "Family Suite".
  const roomLabel = (n, lower = false) => (/^\d+$/.test(String(n ?? '')) ? `${lower ? 'room' : 'Room'} ${n}` : String(n ?? ''));
  function addDays(iso, n) {
    const [y, m, d] = iso.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d + n));
    return dt.toISOString().slice(0, 10);
  }
  function nights(a, b) { return Math.round((Date.parse(b) - Date.parse(a)) / 864e5); }
  const CURRENCIES = [['USD', 'USD'], ['EUR', 'EUR'], ['EGP', 'EGP'], ['GBP', 'GBP'], ['CARD', 'Card'], ['OTHER', 'Other']];
  const curLabel = (c) => (CURRENCIES.find(([k]) => k === c) || [c, c])[1];
  const fmtNum = (n) => Number(n || 0).toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: 2 });
  const fmtUsd = (n) => `${fmtNum(n)} USD`;
  // Taxes & charges added on top of the reservation price.
  const TAX_RATE = 0.27;
  const r2 = (n) => Math.round(n * 100) / 100;
  const taxOf = (n) => r2(Number(n || 0) * TAX_RATE);
  const finalOf = (n) => r2(Number(n || 0) + taxOf(n));
  const priceBreakdown = (n) => `Price ${fmtUsd(n)} + taxes & charges ${fmtUsd(taxOf(n))} = <b>${fmtUsd(finalOf(n))}</b>`;
  // "200 USD + 5,000 EGP"
  function paidSummary(payments) {
    if (!payments || !payments.length) return '';
    const by = {};
    for (const p of payments) by[p.currency] = (by[p.currency] || 0) + Number(p.amount);
    return Object.entries(by).map(([c, v]) => `${fmtNum(v)} ${curLabel(c)}`).join(' + ');
  }
  function paymentRowsHtml() {
    return `
      <div class="section-label">Amount paid</div>
      <div class="pay-rows">${payRow()}</div>
      <div><button type="button" class="btn btn-ghost btn-sm" data-add-pay>+ Add another payment</button></div>`;
  }
  function payRow() {
    return `<div class="pay-row">
      <input name="payAmount" type="number" min="0" step="0.01" inputmode="decimal" placeholder="Amount paid" aria-label="Amount paid">
      <select name="payCurrency" aria-label="Currency">${CURRENCIES.map(([k, l]) => `<option value="${k}">${l}</option>`).join('')}</select>
      <input name="payNote" class="pay-note" placeholder="Note (optional)" aria-label="Payment note">
      <button type="button" class="icon-btn" data-remove-pay aria-label="Remove payment">✕</button>
    </div>`;
  }
  function collectPayments(form) {
    return $$('.pay-row', form).map((r) => ({
      amount: $('[name=payAmount]', r).value.trim(), currency: $('[name=payCurrency]', r).value, note: $('[name=payNote]', r).value.trim(),
    })).filter((p) => p.amount !== '');
  }
  document.addEventListener('input', (e) => {
    if (e.target.name !== 'amountUsd') return;
    const hint = e.target.closest('label')?.querySelector('.tax-hint');
    const v = Number(e.target.value);
    if (hint) hint.innerHTML = v > 0 ? priceBreakdown(v) : `+ ${TAX_RATE * 100}% taxes & charges`;
  });
  document.addEventListener('click', (e) => {
    const add = e.target.closest('[data-add-pay]');
    if (add) { add.closest('form').querySelector('.pay-rows').insertAdjacentHTML('beforeend', payRow()); return; }
    const rm = e.target.closest('[data-remove-pay]');
    if (rm) { const rows = rm.closest('.pay-rows'); if (rows.children.length > 1) rm.closest('.pay-row').remove(); else $$('input', rm.closest('.pay-row')).forEach((i) => { i.value = ''; }); }
  });
  // Every stay we've seen, so the check-in window can open without another request.
  const stayCache = new Map();
  const remember = (list) => { for (const x of list || []) if (x && x.id) stayCache.set(x.id, x); };

  let toastTimer;
  function toast(msg, isError = false) {
    const t = $('#toast');
    t.textContent = msg;
    t.classList.toggle('error', isError);
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), isError ? 5000 : 2600);
  }

  async function api(method, url, body) {
    const res = await fetch(url, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
      credentials: 'same-origin',
    });
    let data = null;
    try { data = await res.json(); } catch { /* empty */ }
    if (res.status === 401 && !url.includes('/auth/login')) { showLogin(); throw Object.assign(new Error('Please sign in'), { silent: true }); }
    if (!res.ok) throw Object.assign(new Error(data?.error || `Request failed (${res.status})`), { fields: data?.fields });
    return data;
  }

  // Disable a button while an async action runs; show errors in a toast or a form.
  async function run(btn, fn, form) {
    if (btn) btn.disabled = true;
    if (form) clearErrors(form);
    try {
      return await fn();
    } catch (e) {
      if (e.silent) return;
      if (form) showErrors(form, e); else toast(e.message, true);
    } finally {
      if (btn && btn.isConnected) btn.disabled = false;
    }
  }
  function clearErrors(form) {
    $$('.field-error', form).forEach((n) => n.remove());
    $$('[aria-invalid]', form).forEach((n) => n.removeAttribute('aria-invalid'));
    const fe = $('.form-error', form); if (fe) fe.textContent = '';
  }
  function showErrors(form, e) {
    const fe = $('.form-error', form);
    if (fe) fe.textContent = e.message; else toast(e.message, true);
    for (const [name, msg] of Object.entries(e.fields || {})) {
      const input = form.elements[name];
      if (!input || !input.closest) continue;
      input.setAttribute('aria-invalid', 'true');
      const span = document.createElement('span');
      span.className = 'field-error';
      span.textContent = msg;
      input.closest('label')?.append(span);
    }
  }
  const formData = (form) => Object.fromEntries(new FormData(form).entries());

  // ---------- Auth ----------
  function showLogin() {
    state.me = null;
    stopLive();
    $('#app-view').hidden = true;
    $('#login-view').hidden = false;
    if ($('#room-dialog').open) $('#room-dialog').close();
    setTimeout(() => $('#login-form').elements.username.focus(), 0);
  }
  async function showApp() {
    const { user, today, permissions, timeZone } = await api('GET', '/api/me');
    state.me = user; state.today = today; state.permLabels = permissions || {};
    if (timeZone) state.tz = timeZone;
    $('#login-view').hidden = true;
    $('#app-view').hidden = false;
    $('#who').innerHTML = `<b>${esc(user.fullName)}</b> · ${user.role === 'admin' ? 'Admin' : 'Reception'}`;
    $$('[data-admin]').forEach((n) => { n.hidden = user.role !== 'admin'; });
    $$('[data-perm]').forEach((n) => { n.hidden = !can(n.dataset.perm); });
    switchTab('rooms');
    startLive();
  }

  $('#login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const btn = $('button[type=submit]', form);
    const err = $('#login-error');
    err.textContent = '';
    const { username, password } = formData(form);
    if (!username || !password) { err.textContent = 'Enter your username and password'; return; }
    btn.disabled = true;
    try {
      await api('POST', '/api/auth/login', { username, password });
      form.reset();
      await showApp();
    } catch (ex) { err.textContent = ex.message; } finally { btn.disabled = false; }
  });

  $('#logout').addEventListener('click', async () => {
    await api('POST', '/api/auth/logout').catch(() => {});
    showLogin();
  });

  // ---------- Tabs ----------
  function switchTab(name) {
    $$('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
    $$('.page').forEach((p) => { p.hidden = p.id !== `tab-${name}`; });
    if (name === 'rooms') loadBoard();
    if (name === 'checkin') loadCheckinList();
    if (name === 'noshow') loadNoShows();
    if (name === 'history') { state.historyOffset = 0; loadHistory(); }
    if (name === 'staff') loadStaff();
  }
  $$('.tab').forEach((t) => t.addEventListener('click', () => switchTab(t.dataset.tab)));

  // ---------- Board ----------
  let boardLoading = null;
  async function loadBoard() {
    if (boardLoading) return boardLoading;
    boardLoading = (async () => {
      try {
        const board = await api('GET', '/api/board');
        state.board = board; state.today = board.today;
        remember(board.arrivals); remember(board.departures); remember(board.rooms.map((r) => r.currentStay));
        $('#board-error').textContent = '';
        renderBoard();
      } catch (e) {
        if (!e.silent) $('#board-error').textContent = `Could not load rooms: ${e.message}`;
      } finally { boardLoading = null; }
    })();
    return boardLoading;
  }

  function renderBoard() {
    const { summary, rooms, arrivals, departures, today } = state.board;
    const d = new Date(today + 'T12:00:00');
    $('#today-title').textContent = d.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });

    $('#s-total').textContent = summary.total;
    $('#s-occupied').textContent = summary.occupied;
    $('#s-available').textContent = summary.available;
    $('#s-service').textContent = summary.cleaning + summary.maintenance;
    $('#s-service-sub').textContent = `${summary.cleaning} cleaning · ${summary.maintenance} maintenance`;

    // Today's check-in
    $('#arr-count').textContent = arrivals.length;
    $('#arrivals').innerHTML = arrivals.length ? arrivals.map((s) => `
      <li>
        <span class="room-no">${s.room_number ? esc(s.room_number) : '–'}</span>
        <span class="meta"><b>${esc(s.guest_name)}</b>
          <small>${s.check_in_date < today ? `<span class="tag-late">Expected ${fmtDate(s.check_in_date)}</span> · ` : ''}until ${fmtDate(s.check_out_date)} · ${!s.room_number ? '<span class="no-room">No room yet</span>' : s.room_status !== 'available' ? `<span class="tag-late">Room ${esc(STATUS_LABEL[s.room_status].toLowerCase())}</span>` : 'Room ready'}${s.amount_usd ? ` · ${fmtUsd(finalOf(s.amount_usd))}` : ''}</small></span>
        ${can('checkin') ? `<span class="btn-pair">${noShowBtn(s)}<button class="btn btn-red btn-sm" data-checkin="${s.id}">Check in</button></span>` : ''}
      </li>`).join('') : '<li class="empty">No arrivals expected today.</li>';

    // Today's check-out
    $('#dep-count').textContent = departures.length;
    $('#departures').innerHTML = departures.length ? departures.map((s) => `
      <li>
        <span class="room-no">${esc(s.room_number)}</span>
        <span class="meta"><b>${esc(s.guest_name)}</b>
          <small>${s.check_out_date < today ? `<span class="tag-late">Overdue since ${fmtDate(s.check_out_date)}</span> · ` : ''}Check-out ${esc(s.check_out_time)}</small></span>
        ${can('checkout') ? `<button class="btn btn-blue btn-sm" data-checkout="${s.id}" data-name="${esc(s.guest_name)}" data-room="${esc(s.room_number)}">Check out</button>` : ''}
      </li>`).join('') : '<li class="empty">No departures today.</li>';

    // Room cards
    $('#rooms').innerHTML = rooms.map(roomCard).join('');
    applyFilter();
  }

  function roomCard(r) {
    const s = r.currentStay;
    let body = '';
    if (r.status === 'occupied' && s) {
      const due = s.check_out_date <= state.today;
      body = `
        <div class="room-guest">${esc(s.guest_name)}</div>
        <div class="room-dates">
          <span>Check-in: ${fmtDate(s.check_in_date)}</span>
          <span class="${due ? 'due' : ''}">Check-out: ${fmtDate(s.check_out_date)}, ${esc(s.check_out_time)}</span>
        </div>`;
    } else if (r.status === 'available') {
      body = `<div class="room-note">Ready for booking</div>`;
    } else if (r.status === 'cleaning') {
      body = `<div class="room-note">Waiting for cleaning</div>`;
    } else if (r.status === 'maintenance') {
      body = `<div class="room-note">Not available${r.status_note ? `: ${esc(r.status_note)}` : ''}</div>`;
    }
    const arrival = r.arrivalToday && r.status !== 'occupied'
      ? `<div class="room-arrival">Arriving: ${esc(r.arrivalToday.guest_name)}</div>`
      : (r.nextReservation && r.status !== 'occupied' ? `<div class="room-note">Next: ${esc(r.nextReservation.guest_name)}, ${fmtDate(r.nextReservation.check_in_date)}</div>` : '');
    return `
      <article class="room ${r.status}" data-room="${r.id}" tabindex="0" aria-label="${esc(roomLabel(r.number))}, ${STATUS_LABEL[r.status]}">
        <div class="room-top">
          <span class="room-number${/^\d+$/.test(r.number) ? '' : ' room-name'}">${esc(r.number)}</span>
          <span class="status-pill ${r.status}">${STATUS_LABEL[r.status]}</span>
        </div>
        <span class="room-type">${esc(r.room_type)}</span>
        ${body}
        ${arrival}
        <button class="btn btn-sm" data-open="${r.id}">Room details</button>
      </article>`;
  }

  function applyFilter() {
    const f = state.filter;
    $$('.stat').forEach((b) => b.classList.toggle('selected', b.dataset.filter === f && f !== 'all'));
    const rooms = state.board?.rooms || [];
    let shown = 0;
    $$('#rooms .room').forEach((card) => {
      const r = rooms.find((x) => String(x.id) === card.dataset.room);
      const match = f === 'all' || r.status === f || (f === 'service' && (r.status === 'cleaning' || r.status === 'maintenance'));
      card.classList.toggle('filtered-out', !match);
      if (match) shown++;
    });
    $('#filter-note').textContent = f === 'all' ? '' : `· showing ${shown} (${f === 'service' ? 'cleaning / maintenance' : f}) — click again to show all`;
  }
  $$('.stat').forEach((b) => b.addEventListener('click', () => {
    state.filter = state.filter === b.dataset.filter ? 'all' : b.dataset.filter;
    applyFilter();
  }));

  $('#rooms').addEventListener('click', (e) => {
    const card = e.target.closest('.room');
    if (card) openRoom(Number(card.dataset.room));
  });
  $('#rooms').addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && e.target.classList.contains('room')) { e.preventDefault(); openRoom(Number(e.target.dataset.room)); }
  });

  // Quick actions in today's lists
  document.addEventListener('click', (e) => {
    const ci = e.target.closest('[data-checkin]');
    if (ci) openCheckIn(Number(ci.dataset.checkin));
    const ns = e.target.closest('[data-noshow]');
    if (ns) {
      if (!confirmInline(ns, `Mark ${ns.dataset.name} as no-show?`)) return;
      run(ns, async () => {
        const st = await api('POST', `/api/stays/${ns.dataset.noshow}/no-show`);
        toast(`${st.guest_name} moved to the No-Show list`);
        await refreshAll();
      });
    }
    const rs = e.target.closest('[data-restore]');
    if (rs) {
      if (!confirmInline(rs, `Put ${rs.dataset.name} back on the check-in list?`)) return;
      run(rs, async () => {
        const st = await api('POST', `/api/stays/${rs.dataset.restore}/restore`);
        toast(`${st.guest_name} is back on the check-in list for ${fmtDate(st.check_in_date)}`);
        await loadNoShows();
        await loadBoard();
      });
    }
    const co = e.target.closest('[data-checkout]');
    if (co) {
      if (!confirmInline(co, `Check out ${co.dataset.name}?`)) return;
      run(co, async () => {
        const s = await api('POST', `/api/stays/${co.dataset.checkout}/check-out`);
        toast(`${s.guest_name} checked out. ${roomLabel(co.dataset.room)} sent to cleaning.`);
        await refreshAll();
      });
    }
  });

  // Two-tap confirm without browser dialogs: first tap arms, second tap confirms.
  function confirmInline(btn, label) {
    if (btn.dataset.armed === '1') { delete btn.dataset.armed; return true; }
    const original = btn.textContent;
    btn.dataset.armed = '1';
    btn.textContent = 'Tap again to confirm';
    btn.title = label;
    setTimeout(() => { if (btn.isConnected && btn.dataset.armed) { delete btn.dataset.armed; btn.textContent = original; } }, 3500);
    return false;
  }

  async function refreshAll() {
    if (!$('#tab-checkin').hidden) await loadCheckinList();
    if (!$('#tab-noshow').hidden) await loadNoShows();
    await loadBoard();
    if (state.openRoomId && $('#room-dialog').open) await openRoom(state.openRoomId, true);
  }

  // ---------- Room dialog ----------
  const dlg = $('#room-dialog');
  $('#dlg-close').addEventListener('click', () => dlg.close());
  dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });
  dlg.addEventListener('close', () => { state.openRoomId = null; });

  async function openRoom(id, keepScroll = false) {
    state.openRoomId = id;
    let detail;
    try { detail = await api('GET', `/api/rooms/${id}`); } catch (e) { if (!e.silent) toast(e.message, true); return; }
    const scroll = $('.dialog-body', dlg).scrollTop;
    renderRoomDialog(detail);
    if (!dlg.open) dlg.showModal();
    if (keepScroll) $('.dialog-body', dlg).scrollTop = scroll;
  }

  function availableRoomsOptions(excludeId, forReservation) {
    return (state.board?.rooms || [])
      .filter((r) => r.id !== excludeId && (forReservation ? true : r.status === 'available'))
      .map((r) => `<option value="${r.id}">${esc(roomLabel(r.number))} · ${esc(r.room_type)}${forReservation ? ` (${STATUS_LABEL[r.status].toLowerCase()})` : ''}</option>`).join('');
  }

  function guestForm(s, { submitLabel, withCheckInChoice, kind, roomSelect, defaultDate }) {
    const t = state.today;
    const inDate = s?.check_in_date || defaultDate || t;
    const outDate = s?.check_out_date || addDays(inDate, 1);
    return `
      <form class="form" data-form="${kind || (s?.id ? `edit:${s.id}` : 'new')}" novalidate>
        <label>Guest full name <input name="guestName" value="${esc(s?.guest_name)}" required autocomplete="off" placeholder="e.g. Ahmed Mohamed"></label>
        <div class="row">
          <label>Check-in date <input name="checkInDate" type="date" value="${inDate}" required></label>
          <label>Check-out date <input name="checkOutDate" type="date" value="${outDate}" required></label>
          <label>Check-out time <input name="checkOutTime" type="time" value="${esc(s?.check_out_time || '12:00')}" required></label>
        </div>
        <div class="row">
          <label>Phone (optional) <input name="phone" type="tel" value="${esc(s?.phone)}"></label>
          <label>Notes (optional) <input name="notes" value="${esc(s?.notes)}"></label>
        </div>
        <div class="row">
          <label>Reservation price before taxes (USD) <input name="amountUsd" type="number" min="0" step="0.01" inputmode="decimal" placeholder="e.g. 250" value="${s?.amount_usd ? esc(s.amount_usd) : ''}">
            <span class="muted tax-hint" style="font-weight:500">${s?.amount_usd ? priceBreakdown(s.amount_usd) : `+ ${TAX_RATE * 100}% taxes & charges`}</span></label>
          ${roomSelect ? `<label>Room <select name="roomId"><option value="">Assign at check-in</option>${(state.board?.rooms || []).map((r) => `<option value="${r.id}">${esc(roomLabel(r.number))} · ${esc(r.room_type)} (${STATUS_LABEL[r.status].toLowerCase()})</option>`).join('')}</select></label>` : ''}
        </div>
        ${withCheckInChoice ? `<details class="pay-block"><summary>Payment received now (optional, for "Check in now")</summary><div class="form" style="margin-top:10px">${paymentRowsHtml()}</div></details>` : ''}
        <p class="form-error" role="alert"></p>
        <div class="actions">
          ${withCheckInChoice
            ? `<button class="btn btn-red big-action" type="submit" data-mode="now">Check in now</button>
               <button class="btn" type="submit" data-mode="reserve">Save as reservation</button>`
            : `<button class="btn btn-primary" type="submit">${submitLabel}</button>`}
        </div>
      </form>`;
  }

  function moveForm(s, forReservation) {
    const opts = availableRoomsOptions(s.room_id, forReservation);
    if (!opts) return `<p class="muted">No other room is available right now.</p>`;
    return `
      <form class="form" data-form="move:${s.id}" novalidate>
        <label>Move to <select name="roomId">${opts}</select></label>
        <p class="form-error" role="alert"></p>
        <div class="actions"><button class="btn" type="submit">Change room</button></div>
      </form>`;
  }

  function renderRoomDialog({ room, stays, history }) {
    $('#dlg-title').textContent = roomLabel(room.number);
    const pill = $('#dlg-status');
    pill.className = `status-pill ${room.status}`;
    pill.textContent = `${STATUS_LABEL[room.status]} · ${room.room_type}`;

    remember(stays);
    const current = stays.find((s) => s.status === 'checked_in');
    const reservations = stays.filter((s) => s.status === 'reserved');
    const blocks = [];

    if (room.status === 'occupied' && current) {
      blocks.push(`
        <div class="block">
          <h3>Current guest</h3>
          <div class="callout">
            <div class="room-guest">${esc(current.guest_name)}</div>
            <div class="muted">${fmtDate(current.check_in_date)} → ${fmtDate(current.check_out_date)}, ${esc(current.check_out_time)} · ${nights(current.check_in_date, current.check_out_date)} night(s)${current.phone ? ` · ${esc(current.phone)}` : ''}</div>
            ${current.notes ? `<div class="muted">${esc(current.notes)}</div>` : ''}
            <div style="margin-top:6px">${current.amount_usd ? `Price ${fmtUsd(current.amount_usd)} · Taxes & charges ${fmtUsd(taxOf(current.amount_usd))} · Final total: <span class="money">${fmtUsd(finalOf(current.amount_usd))}</span>` : 'Total: –'}</div>
            <div>Paid: <span class="money">${paidSummary(current.payments) || 'nothing yet'}</span></div>
          </div>
          ${current.payments?.length ? `<ul class="paid-list">${current.payments.map((p) => `<li><span>${fmtNum(p.amount)} ${esc(curLabel(p.currency))}${p.note ? ` · ${esc(p.note)}` : ''}</span><small class="muted">${fmtDateTime(p.created_at)} · ${esc(p.user_name || '')}</small></li>`).join('')}</ul>` : ''}
          ${can('checkin') || can('checkout') ? `<details><summary>Add a payment</summary>
            <form class="form" data-form="pay:${current.id}" novalidate style="margin-top:10px">
              <div class="pay-rows">${payRow()}</div>
              <p class="form-error" role="alert"></p>
              <div class="actions"><button class="btn btn-primary btn-sm" type="submit">Save payment</button></div>
            </form></details>` : ''}
          ${can('checkout') ? `<div class="actions">
            <button class="btn btn-blue big-action" data-act="checkout" data-id="${current.id}">Check out</button>
          </div>` : ''}
        </div>
        ${can('edit_guests') ? `<div class="block">
          <h3>Edit guest information</h3>
          ${guestForm(current, { submitLabel: 'Save changes' })}
        </div>
        <div class="block">
          <h3>Change room</h3>
          ${moveForm(current, false)}
        </div>` : ''}`);
    }

    if (room.status === 'cleaning') {
      blocks.push(`
        <div class="block">
          <h3>Housekeeping</h3>
          <div class="callout">This room is waiting for cleaning.</div>
          ${can('housekeeping') ? `<div class="actions"><button class="btn btn-green big-action" data-act="mark_clean">Mark as clean</button></div>` : ''}
        </div>`);
    }

    if (room.status === 'maintenance') {
      blocks.push(`
        <div class="block">
          <h3>Maintenance</h3>
          <div class="callout">Not available${room.status_note ? `: ${esc(room.status_note)}` : '.'}</div>
          ${can('maintenance') ? `<div class="actions">
            <button class="btn btn-green big-action" data-act="end_maintenance" data-next="available">Done, room is clean and available</button>
            <button class="btn" data-act="end_maintenance" data-next="cleaning">Done, needs cleaning</button>
          </div>` : ''}
        </div>`);
    }

    if (room.status === 'available' && can('checkin')) {
      blocks.push(`
        <div class="block">
          <h3>Add new guest</h3>
          ${guestForm(null, { withCheckInChoice: true })}
        </div>`);
    }

    // Reservations for this room
    if (reservations.length) {
      blocks.push(`
        <div class="block">
          <h3>Upcoming reservations</h3>
          ${reservations.map((s) => `
            <div class="res">
              <div class="res-head">
                <div><b>${esc(s.guest_name)}</b><div class="muted">${fmtDate(s.check_in_date)} → ${fmtDate(s.check_out_date)}, ${esc(s.check_out_time)}${s.amount_usd ? ` · ${fmtUsd(finalOf(s.amount_usd))} incl. taxes` : ''}</div></div>
                <div class="actions">
                  ${s.check_in_date <= state.today && room.status === 'available' && can('checkin') ? `<button class="btn btn-red btn-sm" data-act="checkin" data-id="${s.id}">Check in</button>` : ''}
                  ${can('edit_guests') ? `<button class="btn btn-ghost btn-sm" data-act="cancel" data-id="${s.id}">Cancel reservation</button>` : ''}
                </div>
              </div>
              ${can('edit_guests') ? `<details><summary>Edit or change room</summary>
                <div class="block" style="margin-top:10px">${guestForm(s, { submitLabel: 'Save changes' })}${moveForm(s, true)}</div>
              </details>` : ''}
            </div>`).join('')}
        </div>`);
    }

    if (room.status !== 'available' && room.status !== 'occupied' && can('checkin')) {
      // still allow future reservations on a room being cleaned / repaired
      blocks.push(`
        <details class="block"><summary>Add a reservation for later</summary>
          <div style="margin-top:10px">${guestForm(null, { submitLabel: 'Save reservation', kind: 'reserve' })}</div>
        </details>`);
    }
    if (room.status === 'occupied' && can('checkin')) {
      blocks.push(`
        <details class="block"><summary>Add a reservation for a later date</summary>
          <div style="margin-top:10px">${guestForm({ check_in_date: current ? current.check_out_date : state.today }, { submitLabel: 'Save reservation', kind: 'reserve' })}</div>
        </details>`);
    }

    // Room status controls
    const statusBtns = [];
    if (room.status === 'available' && can('housekeeping')) statusBtns.push(`<button class="btn btn-sm" data-act="needs_cleaning">Send to cleaning</button>`);
    if ((room.status === 'available' || room.status === 'cleaning') && can('maintenance')) {
      statusBtns.push(`<span style="display:flex;gap:8px;flex:1;min-width:240px"><input id="maint-note" placeholder="Reason (optional), e.g. AC repair"><button class="btn btn-grey btn-sm" data-act="start_maintenance">Set maintenance</button></span>`);
    }
    if (statusBtns.length) blocks.push(`<div class="block"><h3>Room status</h3><div class="actions">${statusBtns.join('')}</div></div>`);

    // History
    if (can('history')) blocks.push(`
      <div class="block">
        <h3>Recent history</h3>
        ${history.length ? `<ul class="timeline">${history.map((h) => `<li><span>${esc(h.details)}</span><small>${fmtDateTime(h.created_at)} · ${esc(h.user_name || 'system')}</small></li>`).join('')}</ul>` : '<p class="muted">No activity yet.</p>'}
      </div>`);

    $('#dlg-body').innerHTML = blocks.join('');
    dlg.dataset.roomId = room.id;
  }

  // Dialog buttons
  $('#dlg-body').addEventListener('click', (e) => {
    const b = e.target.closest('[data-act]');
    if (!b) return;
    const roomId = Number(dlg.dataset.roomId);
    const act = b.dataset.act;
    const done = async (msg) => { toast(msg); await refreshAll(); };
    if (act === 'checkout') {
      if (!confirmInline(b, 'Check out this guest?')) return;
      run(b, async () => { const s = await api('POST', `/api/stays/${b.dataset.id}/check-out`); await done(`${s.guest_name} checked out. Room sent to cleaning.`); });
    } else if (act === 'checkin') {
      openCheckIn(Number(b.dataset.id));
    } else if (act === 'cancel') {
      if (!confirmInline(b, 'Cancel this reservation?')) return;
      run(b, async () => { await api('POST', `/api/stays/${b.dataset.id}/cancel`); await done('Reservation cancelled'); });
    } else {
      const body = { action: act };
      if (act === 'end_maintenance') body.next = b.dataset.next;
      if (act === 'start_maintenance') body.note = $('#maint-note')?.value || '';
      const msgs = { mark_clean: 'Room is clean and available', needs_cleaning: 'Room sent to cleaning', start_maintenance: 'Room set to maintenance', end_maintenance: 'Maintenance finished' };
      run(b, async () => { await api('POST', `/api/rooms/${roomId}/status`, body); await done(msgs[act]); });
    }
  });

  // Dialog forms
  let lastSubmitter = null;
  $('#dlg-body').addEventListener('click', (e) => { if (e.target.matches('button[type=submit]')) lastSubmitter = e.target; });
  $('#dlg-body').addEventListener('submit', (e) => {
    e.preventDefault();
    const form = e.target;
    const kind = form.dataset.form;
    const submitter = e.submitter || lastSubmitter;
    const roomId = Number(dlg.dataset.roomId);
    const d = formData(form);
    run(submitter, async () => {
      if (kind === 'new' || kind === 'reserve') {
        const checkInNow = kind === 'new' && submitter?.dataset.mode === 'now';
        if (!d.guestName?.trim()) throw Object.assign(new Error('Enter the guest’s full name'), { fields: { guestName: 'Required' } });
        const s = await api('POST', '/api/stays', { ...guestBody(d), roomId, checkInNow, payments: checkInNow ? collectPayments(form) : [] });
        toast(checkInNow ? `${s.guest_name} checked in` : `Reservation saved for ${s.guest_name}`);
      } else if (kind.startsWith('edit:')) {
        const s = await api('PATCH', `/api/stays/${kind.slice(5)}`, guestBody(d));
        toast(`Saved ${s.guest_name}`);
      } else if (kind.startsWith('pay:')) {
        const [p] = collectPayments(form);
        if (!p) throw Object.assign(new Error('Enter the amount paid'), { fields: { payAmount: 'Required' } });
        await api('POST', `/api/stays/${kind.slice(4)}/payments`, p);
        toast(`Payment saved: ${fmtNum(p.amount)} ${curLabel(p.currency)}`);
      } else if (kind.startsWith('move:')) {
        const s = await api('POST', `/api/stays/${kind.slice(5)}/move`, { roomId: Number(d.roomId) });
        const to = state.board.rooms.find((r) => r.id === s.room_id);
        toast(`${s.guest_name} moved to ${roomLabel(to?.number ?? '', true)}`);
        if (s.status === 'checked_in') { await loadBoard(); return openRoom(s.room_id); }
      }
      await refreshAll();
    }, form);
  });

  const guestBody = (d) => ({
    guestName: d.guestName, phone: d.phone, notes: d.notes, checkInDate: d.checkInDate,
    checkOutDate: d.checkOutDate, checkOutTime: d.checkOutTime, amountUsd: d.amountUsd ?? '',
  });

  // ---------- Check-in window: assign room, show total, record payments ----------
  const actDlg = $('#act-dialog');
  $('[data-close]', actDlg).addEventListener('click', () => actDlg.close());
  actDlg.addEventListener('click', (e) => { if (e.target === actDlg) actDlg.close(); });

  async function openCheckIn(stayId) {
    let s = stayCache.get(stayId);
    if (!state.board) await loadBoard();
    if (!s) { await loadBoard(); s = stayCache.get(stayId); }
    if (!s) return toast('Could not find this guest. Refresh the page.', true);
    const rooms = state.board.rooms;
    const free = rooms.filter((r) => r.status === 'available' && !(r.arrivalToday && r.arrivalToday.id !== s.id && r.id !== s.room_id));
    const assigned = rooms.find((r) => r.id === s.room_id);
    const assignedOk = assigned && assigned.status === 'available';
    const options = free.map((r) => `<option value="${r.id}" ${r.id === s.room_id ? 'selected' : ''}>${esc(roomLabel(r.number))} · ${esc(r.room_type)}${r.id === s.room_id ? ' (reserved for this guest)' : ''}</option>`).join('');
    $('#act-title').textContent = `Check in ${s.guest_name}`;
    $('#act-sub').textContent = `${fmtDate(s.check_in_date)} → ${fmtDate(s.check_out_date)}, ${s.check_out_time} · ${nights(s.check_in_date, s.check_out_date)} night(s)`;
    $('#act-body').innerHTML = `
      <form class="form" id="checkin-form" novalidate>
        <label>Assign room
          <select name="roomId" required>
            ${!assignedOk ? '<option value="">Choose a room…</option>' : ''}${options}
          </select>
        </label>
        ${assigned && !assignedOk ? `<p class="ci-late" style="margin:-6px 0 0">Reserved ${esc(roomLabel(assigned.number, true))} is ${esc(STATUS_LABEL[assigned.status].toLowerCase())}. Choose another room.</p>` : ''}
        ${!free.length ? '<p class="form-error">No room is available right now. Mark a room clean first.</p>' : ''}
        <div class="totals">
          <div class="t-row"><span>Total price</span><span>${s.amount_usd ? fmtUsd(s.amount_usd) : '–'}</span></div>
          <div class="t-row"><span>Taxes & charges (${TAX_RATE * 100}%)</span><span>${s.amount_usd ? fmtUsd(taxOf(s.amount_usd)) : '–'}</span></div>
          <div class="total-box"><span class="label">Final payment total</span><span class="amount">${s.amount_usd ? fmtUsd(finalOf(s.amount_usd)) : '–'}</span></div>
        </div>
        ${s.payments?.length ? `<div class="muted">Already paid: <span class="money">${paidSummary(s.payments)}</span></div>` : ''}
        ${paymentRowsHtml()}
        <p class="form-error" role="alert"></p>
        <div class="actions"><button class="btn btn-red big-action" type="submit" ${!free.length ? 'disabled' : ''}>Check in</button>
          <button class="btn btn-ghost" type="button" data-close-act>Cancel</button></div>
      </form>`;
    $('[data-close-act]', actDlg).addEventListener('click', () => actDlg.close());
    $('#checkin-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const f = e.currentTarget;
      run($('button[type=submit]', f), async () => {
        const roomId = Number(f.elements.roomId.value);
        if (!roomId) throw Object.assign(new Error('Choose a room for this guest'), { fields: { roomId: 'Choose a room' } });
        const out = await api('POST', `/api/stays/${s.id}/check-in`, { roomId, payments: collectPayments(f) });
        const room = rooms.find((r) => r.id === out.room_id);
        actDlg.close();
        toast(`${out.guest_name} checked in to ${roomLabel(room?.number ?? '', true)}`);
        await refreshAll();
      }, f);
    });
    if (!actDlg.open) actDlg.showModal();
  }

  // ---------- Add expected guest (check-in list) ----------
  $('#ci-add').addEventListener('click', async () => {
    if (!state.board) await loadBoard();
    $('#act-title').textContent = 'Add expected guest';
    $('#act-sub').textContent = 'The guest appears on the check-in list for their arrival date.';
    $('#act-body').innerHTML = guestForm(null, { kind: 'expected', submitLabel: 'Add to check-in list', roomSelect: true, defaultDate: state.ciDate || state.today });
    const f = $('form', $('#act-body'));
    f.addEventListener('submit', (e) => {
      e.preventDefault();
      const d = formData(f);
      run($('button[type=submit]', f), async () => {
        if (!d.guestName?.trim()) throw Object.assign(new Error('Enter the guest’s full name'), { fields: { guestName: 'Required' } });
        const s = await api('POST', '/api/stays', { ...guestBody(d), roomId: d.roomId ? Number(d.roomId) : null, checkInNow: false });
        actDlg.close();
        toast(`${s.guest_name} added to the check-in list`);
        state.ciDate = s.check_in_date;
        await refreshAll();
      }, f);
    });
    actDlg.showModal();
    f.elements.guestName.focus();
  });

  // ---------- Import from Booking.com ----------
  // Reads the reservations export from the Booking.com extranet (CSV, XLS or XLSX).
  const norm = (h) => String(h || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const COLS = {
    ref: ['book number', 'booking number', 'reservation number', 'reservation id', 'booking id', 'confirmation number', 'book no', 'booking no'],
    guest: ['guest name s', 'guest names', 'guest name', 'guest s', 'guest'],
    booker: ['booked by', 'booker name', 'booker'],
    checkIn: ['check in', 'checkin', 'arrival', 'arrival date', 'check in date'],
    checkOut: ['check out', 'checkout', 'departure', 'departure date', 'check out date'],
    status: ['status', 'reservation status', 'booking status'],
    price: ['price', 'total price', 'amount', 'total amount', 'total', 'room price', 'final amount'],
    currency: ['currency'],
    phone: ['phone number', 'phone', 'telephone', 'booker phone'],
    adults: ['adults'], children: ['children'], people: ['people', 'persons', 'guests'],
    unit: ['unit type', 'room type', 'rooms', 'room'],
    remarks: ['remarks', 'special requests', 'comments', 'notes'],
  };
  function findCol(headers, keys) {
    const n = headers.map(norm);
    for (const k of keys) { const i = n.indexOf(k); if (i >= 0) return i; }
    for (const k of keys) { const i = n.findIndex((h) => h.startsWith(k)); if (i >= 0) return i; }
    return -1;
  }
  function parseCsv(text) {
    text = text.replace(/^\uFEFF/, '');
    const first = text.split(/\r?\n/)[0] || '';
    const delim = [',', ';', '\t'].sort((a, b) => first.split(b).length - first.split(a).length)[0];
    const rows = []; let row = []; let cell = ''; let q = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (q) { if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; }
      else if (c === '"') q = true;
      else if (c === delim) { row.push(cell); cell = ''; }
      else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; }
      else cell += c;
    }
    if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
    return rows.filter((r) => r.some((x) => String(x).trim() !== ''));
  }
  let xlsxLoading = null;
  function loadXlsx() {
    if (window.XLSX) return Promise.resolve(window.XLSX);
    xlsxLoading ??= new Promise((ok, fail) => {
      const sc = document.createElement('script');
      sc.src = 'vendor/xlsx.full.min.js';
      sc.onload = () => ok(window.XLSX);
      sc.onerror = () => { xlsxLoading = null; fail(new Error('Could not load the Excel reader. Save the file as CSV and try again.')); };
      document.head.append(sc);
    });
    return xlsxLoading;
  }
  async function readRows(file) {
    const name = file.name.toLowerCase();
    if (name.endsWith('.csv') || name.endsWith('.txt') || file.type === 'text/csv') return parseCsv(await file.text());
    const X = await loadXlsx();
    const wb = X.read(await file.arrayBuffer(), { type: 'array', cellDates: true });
    const ws = wb.Sheets[wb.SheetNames[0]];
    return X.utils.sheet_to_json(ws, { header: 1, raw: true, defval: '' });
  }
  const MON = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };
  const iso = (y, m, d) => (y > 1900 && m >= 1 && m <= 12 && d >= 1 && d <= 31 ? `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}` : null);
  function parseDateCell(v) {
    if (v instanceof Date && !isNaN(v)) return iso(v.getFullYear(), v.getMonth() + 1, v.getDate());
    if (typeof v === 'number' && v > 30000 && v < 80000) { const d = new Date(Math.round((v - 25569) * 864e5)); return iso(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()); }
    const s = String(v || '').trim();
    let m;
    if ((m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/))) return iso(+m[1], +m[2], +m[3]);
    if ((m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})/))) { // day first unless impossible
      const a = +m[1], b = +m[2];
      return a > 12 ? iso(+m[3], b, a) : b > 12 ? iso(+m[3], a, b) : iso(+m[3], b, a);
    }
    if ((m = s.match(/(\d{1,2})\s+([A-Za-z]{3,})\.?,?\s+(\d{4})/))) return iso(+m[3], MON[m[2].slice(0, 4).toLowerCase()] || MON[m[2].slice(0, 3).toLowerCase()], +m[1]);
    if ((m = s.match(/([A-Za-z]{3,})\.?\s+(\d{1,2}),?\s+(\d{4})/))) return iso(+m[3], MON[m[1].slice(0, 4).toLowerCase()] || MON[m[1].slice(0, 3).toLowerCase()], +m[2]);
    return null;
  }
  const SYM = { '$': 'USD', 'US$': 'USD', '€': 'EUR', '£': 'GBP', 'E£': 'EGP', 'LE': 'EGP' };
  function parsePrice(v, curCell) {
    if (typeof v === 'number') return { amount: v, currency: String(curCell || '').trim().toUpperCase() || null };
    const s = String(v || '').trim();
    if (!s) return { amount: 0, currency: null };
    let cur = (s.match(/\b([A-Z]{3})\b/) || [])[1] || null;
    if (!cur) for (const [k, c] of Object.entries(SYM)) if (s.includes(k)) { cur = c; break; }
    let num = s.replace(/[^0-9.,-]/g, '');
    if (/,\d{1,2}$/.test(num) && !/\.\d{1,2}$/.test(num)) num = num.replace(/\./g, '').replace(',', '.'); // 1.234,50
    else num = num.replace(/,/g, '');
    const amount = parseFloat(num);
    return { amount: Number.isFinite(amount) ? amount : 0, currency: cur || (String(curCell || '').trim().toUpperCase() || null) };
  }
  function mapBookingRows(rows) {
    let h = rows.findIndex((r) => findCol(r, COLS.checkIn) >= 0 && (findCol(r, COLS.guest) >= 0 || findCol(r, COLS.booker) >= 0));
    if (h < 0) throw new Error('This does not look like a Booking.com reservations export. It needs columns for guest name, check-in and check-out.');
    const hdr = rows[h];
    const c = Object.fromEntries(Object.entries(COLS).map(([k, keys]) => [k, findCol(hdr, keys)]));
    const get = (r, k) => (c[k] >= 0 ? r[c[k]] : '');
    return rows.slice(h + 1).map((r) => {
      const status = String(get(r, 'status') || '').toLowerCase();
      const price = parsePrice(get(r, 'price'), get(r, 'currency'));
      const ref = String(get(r, 'ref') || '').replace(/\.0$/, '').trim();
      const guestName = String(get(r, 'guest') || get(r, 'booker') || '').replace(/\s+/g, ' ').trim();
      const people = [get(r, 'adults') && `${get(r, 'adults')} adult(s)`, Number(get(r, 'children')) ? `${get(r, 'children')} child(ren)` : '', !get(r, 'adults') && get(r, 'people') ? `${get(r, 'people')} guest(s)` : ''].filter(Boolean).join(', ');
      const notCur = price.currency && price.currency !== 'USD';
      const notes = [`Booking.com${ref ? ` #${ref}` : ''}`, people, get(r, 'unit'), notCur && price.amount ? `Price ${price.amount} ${price.currency}` : '', get(r, 'remarks')]
        .map((x) => String(x || '').trim()).filter(Boolean).join(' · ').slice(0, 500);
      const cancelled = /cancel|no.?show/.test(status);
      return {
        ref, guestName, checkInDate: parseDateCell(get(r, 'checkIn')), checkOutDate: parseDateCell(get(r, 'checkOut')),
        amountUsd: price.amount ? Math.round(price.amount * 100) / 100 : '', currency: price.currency, notCur,
        phone: String(get(r, 'phone') || '').trim().slice(0, 40), notes, status, cancelled,
      };
    }).filter((x) => x.guestName || x.ref);
  }

  $('#ci-import').addEventListener('click', () => {
    $('#act-title').textContent = 'Import from Booking.com';
    $('#act-sub').textContent = 'Extranet → Reservations → Download (Excel or CSV).';
    $('#act-body').innerHTML = `
      <label class="drop" id="imp-drop">
        <b>Choose the Booking.com file</b>
        <span class="muted">or drag it here · .xls, .xlsx or .csv</span>
        <input type="file" id="imp-file" accept=".csv,.xls,.xlsx,text/csv,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" hidden>
      </label>
      <div id="imp-preview"></div>`;
    const drop = $('#imp-drop');
    $('#imp-file').addEventListener('change', (e) => e.target.files[0] && previewImport(e.target.files[0]));
    drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
    drop.addEventListener('dragleave', () => drop.classList.remove('over'));
    drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('over'); if (e.dataTransfer.files[0]) previewImport(e.dataTransfer.files[0]); });
    actDlg.showModal();
  });

  async function previewImport(file) {
    const box = $('#imp-preview');
    box.innerHTML = '<p class="muted">Reading file…</p>';
    let rows;
    try { rows = mapBookingRows(await readRows(file)); }
    catch (e) { box.innerHTML = `<p class="form-error">${esc(e.message)}</p>`; return; }
    const problems = (r) => (r.cancelled ? 'Cancelled' : !r.guestName ? 'No guest name' : !r.checkInDate || !r.checkOutDate ? 'Dates not readable' : r.checkOutDate <= r.checkInDate ? 'Bad dates' : '');
    const ok = rows.filter((r) => !problems(r));
    const anyNotUsd = ok.some((r) => r.notCur && r.amountUsd);
    box.innerHTML = `
      <p style="margin:0"><b>${ok.length}</b> reservation(s) ready to add${rows.length - ok.length ? `, ${rows.length - ok.length} will be skipped` : ''}. Guests already imported (same booking number) are skipped automatically.</p>
      ${anyNotUsd ? '<p class="warn" style="margin:0">Some prices are not in USD. The number is saved as the amount and the original price is kept in the notes, so check those amounts.</p>' : ''}
      <div class="imp-wrap"><table class="table imp-table">
        <thead><tr><th>Booking #</th><th>Guest</th><th>Check-in</th><th>Check-out</th><th>Amount</th><th></th></tr></thead>
        <tbody>${rows.map((r) => { const p = problems(r); return `<tr class="${p ? 'skip' : ''}">
          <td>${esc(r.ref || '–')}</td><td>${esc(r.guestName || '–')}</td>
          <td class="nowrap">${r.checkInDate ? fmtDate(r.checkInDate) : '?'}</td><td class="nowrap">${r.checkOutDate ? fmtDate(r.checkOutDate) : '?'}</td>
          <td class="nowrap">${r.amountUsd !== '' ? `${fmtNum(r.amountUsd)} ${r.notCur ? `<span class="warn">${esc(r.currency)}</span>` : 'USD'}` : '–'}</td>
          <td class="nowrap">${p ? `<span class="muted">${p}</span>` : ''}</td></tr>`; }).join('')}</tbody>
      </table></div>
      <p class="form-error" role="alert"></p>
      <div class="actions"><button class="btn btn-primary" id="imp-go" ${ok.length ? '' : 'disabled'}>Add ${ok.length} guest(s) to the check-in list</button></div>`;
    $('#imp-go').addEventListener('click', (e) => run(e.currentTarget, async () => {
      const payload = ok.map(({ ref, guestName, checkInDate, checkOutDate, amountUsd, phone, notes }) => ({ ref, guestName, checkInDate, checkOutDate, amountUsd, phone, notes }));
      const out = await api('POST', '/api/import', { rows: payload });
      const skipped = out.skipped || [];
      box.innerHTML = `<div class="callout"><b>${out.added} guest(s) added to the check-in list.</b>${skipped.length ? `<div class="muted" style="margin-top:6px">${skipped.length} skipped: ${skipped.slice(0, 8).map((x) => `${esc(x.guest || x.ref || '?')} (${esc(x.reason)})`).join(', ')}${skipped.length > 8 ? '…' : ''}</div>` : ''}</div>
        <div class="actions"><button class="btn btn-primary" data-imp-done>Done</button></div>`;
      $('[data-imp-done]', box).addEventListener('click', () => actDlg.close());
      await refreshAll();
    }, box));
  }

  // ---------- History ----------
  async function loadHistory(append = false) {
    const roomId = $('#history-room').value;
    if ($('#history-room').options.length === 1 && state.board) {
      $('#history-room').insertAdjacentHTML('beforeend', state.board.rooms.map((r) => `<option value="${r.id}">${esc(roomLabel(r.number))}</option>`).join(''));
    } else if ($('#history-room').options.length === 1) {
      await loadBoard();
      if (state.board) $('#history-room').insertAdjacentHTML('beforeend', state.board.rooms.map((r) => `<option value="${r.id}">${esc(roomLabel(r.number))}</option>`).join(''));
    }
    const tb = $('#history-body');
    if (!append) tb.innerHTML = '<tr><td colspan="4" class="muted">Loading…</td></tr>';
    try {
      const qs = new URLSearchParams({ limit: 50, offset: state.historyOffset, ...(roomId ? { roomId } : {}) });
      const { items, total } = await api('GET', `/api/history?${qs}`);
      const rows = items.map((h) => `
        <tr><td class="nowrap">${fmtDateTime(h.created_at)}</td><td>${h.room_number ? esc(h.room_number) : '–'}</td>
        <td>${esc(h.details)}</td><td class="nowrap">${esc(h.user_name || '')}</td></tr>`).join('');
      if (append) tb.insertAdjacentHTML('beforeend', rows); else tb.innerHTML = rows || '<tr><td colspan="4" class="muted">No history yet.</td></tr>';
      state.historyOffset += items.length;
      $('#history-more').hidden = state.historyOffset >= total;
    } catch (e) { if (!e.silent) tb.innerHTML = `<tr><td colspan="4" class="form-error">${esc(e.message)}</td></tr>`; }
  }
  $('#history-room').addEventListener('change', () => { state.historyOffset = 0; loadHistory(); });
  $('#history-more').addEventListener('click', () => loadHistory(true));

  // ---------- Check-in list ----------
  async function loadCheckinList() {
    const input = $('#ci-date');
    if (!state.ciDate) state.ciDate = state.today;
    input.value = state.ciDate;
    try {
      const data = await api('GET', `/api/arrivals?date=${encodeURIComponent(state.ciDate)}`);
      state.today = data.today;
      remember(data.items);
      state.ciData = data;
      renderCheckinList();
    } catch (e) { if (!e.silent) $('#ci-body').innerHTML = `<tr><td colspan="7" class="form-error">${esc(e.message)}</td></tr>`; }
  }
  function renderCheckinList() {
    const { date, today, items } = state.ciData;
    {
      const waiting = items.filter((s) => s.status === 'reserved');
      const arrived = items.filter((s) => s.status !== 'reserved');
      $('#ci-total').textContent = items.length;
      $('#ci-waiting').textContent = waiting.length;
      $('#ci-arrived').textContent = arrived.length;
      const d = new Date(date + 'T12:00:00');
      $('#ci-sub').textContent = `${date === today ? 'Today, ' : ''}${d.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}`;
      $('#ci-body').innerHTML = items.length ? items.map((s) => {
        const isWaiting = s.status === 'reserved';
        const late = isWaiting && s.check_in_date < date;
        let status;
        if (!isWaiting) status = `<span class="ci-done">✓ Arrived</span>`;
        else if (date > today) status = '<span class="muted">Expected</span>';
        else status = can('checkin') ? `<span class="btn-pair">${noShowBtn(s)}<button class="btn btn-red btn-sm" data-checkin="${s.id}">Check in</button></span>` : '<span class="muted">Waiting</span>';
        return `<tr class="${isWaiting ? '' : 'arrived'}">
          <td>${s.room_number ? `<span class="ci-room">${esc(s.room_number)}</span><div class="muted" style="font-size:12px">${esc(s.room_type)}${isWaiting && s.room_status !== 'available' ? ` · <span class="ci-late">${esc(STATUS_LABEL[s.room_status].toLowerCase())}</span>` : ''}</div>` : '<span class="no-room">No room yet</span>'}</td>
          <td class="ci-guest"><b>${esc(s.guest_name)}</b>${late ? `<span class="ci-late">Expected ${fmtDate(s.check_in_date)} (late)</span>` : ''}</td>
          <td class="nowrap">${nights(s.check_in_date, s.check_out_date)} night(s)<div class="muted" style="font-size:12.5px">until ${fmtDate(s.check_out_date)}, ${esc(s.check_out_time)}</div></td>
          <td class="nowrap">${s.amount_usd ? `<span class="money">${fmtUsd(finalOf(s.amount_usd))}</span><div class="muted" style="font-size:12px">${fmtUsd(s.amount_usd)} + ${fmtUsd(taxOf(s.amount_usd))} tax</div>` : '–'}${s.payments?.length ? `<div class="muted" style="font-size:12.5px">Paid ${esc(paidSummary(s.payments))}</div>` : ''}</td>
          <td class="nowrap">${esc(s.phone || '–')}</td>
          <td>${esc(s.notes || '')}</td>
          <td class="nowrap">${status}</td>
        </tr>`;
      }).join('') : `<tr><td colspan="7" class="muted">No guests expected on this day.</td></tr>`;
    }
  }
  $('#ci-date').addEventListener('change', (e) => { if (e.target.value) { state.ciDate = e.target.value; loadCheckinList(); } });
  $('#ci-prev').addEventListener('click', () => { state.ciDate = addDays(state.ciDate || state.today, -1); loadCheckinList(); });
  $('#ci-next').addEventListener('click', () => { state.ciDate = addDays(state.ciDate || state.today, 1); loadCheckinList(); });
  $('#ci-today').addEventListener('click', () => { state.ciDate = state.today; loadCheckinList(); });
  $('#ci-print').addEventListener('click', () => window.print());
  $('#ci-body').addEventListener('click', (e) => { const b = e.target.closest('[data-open-room]'); if (b) openRoom(Number(b.dataset.openRoom)); });

  // ---------- No-Show ----------
  async function loadNoShows() {
    if (!state.nsDate) { await refreshLatest(); state.nsDate = latestNoShowDay(); }
    const day = state.nsDate;
    $('#ns-date').value = day;
    const d = new Date(day + 'T12:00:00');
    $('#ns-sub').textContent = `${day === hotelNow().slice(0, 10) ? 'Today, ' : day === addDays(hotelNow().slice(0, 10), -1) ? 'Yesterday, ' : ''}${d.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}`;
    const tb = $('#ns-body');
    try {
      const { items } = await api('GET', `/api/no-shows?from=${day}&to=${day}`);
      if (day !== state.nsDate) return; // the day changed while loading
      remember(items);
      $('#ns-total').textContent = items.length;
      $('#ns-amount').textContent = fmtUsd(items.reduce((t, s) => t + finalOf(s.amount_usd || 0), 0));
      $('#ns-auto').textContent = items.filter((s) => !s.no_show_by).length;
      tb.innerHTML = items.length ? items.map((s) => `
        <tr>
          <td class="nowrap"><b>${fmtDate(s.check_in_date)}</b><div class="muted" style="font-size:12.5px">${nights(s.check_in_date, s.check_out_date)} night(s), until ${fmtDate(s.check_out_date)}</div></td>
          <td class="ci-guest"><b>${esc(s.guest_name)}</b>${s.booking_ref ? `<span class="muted" style="font-size:12.5px">Booking #${esc(s.booking_ref)}</span>` : ''}${s.notes ? `<div class="muted" style="font-size:12.5px">${esc(s.notes)}</div>` : ''}</td>
          <td>${s.room_number ? `<span class="ci-room">${esc(s.room_number)}</span>` : '<span class="muted">–</span>'}</td>
          <td class="nowrap">${s.amount_usd ? `<span class="money">${fmtUsd(finalOf(s.amount_usd))}</span><div class="muted" style="font-size:12px">${fmtUsd(s.amount_usd)} + ${fmtUsd(taxOf(s.amount_usd))} tax</div>` : '–'}${s.payments?.length ? `<div class="muted" style="font-size:12.5px">Paid ${esc(paidSummary(s.payments))}</div>` : ''}</td>
          <td class="nowrap">${esc(s.phone || '–')}</td>
          <td class="nowrap">${s.no_show_by ? esc(s.no_show_by_name || 'Staff') : '<span class="tag-auto">Automatic</span>'}${s.no_show_at ? `<div class="muted" style="font-size:12px">${fmtDateTime(s.no_show_at)}</div>` : ''}</td>
          <td class="nowrap">${can('edit_guests') && s.check_out_date > hotelNow().slice(0, 10) ? `<button class="btn btn-sm" data-restore="${s.id}" data-name="${esc(s.guest_name)}">Restore</button>` : ''}</td>
        </tr>`).join('') : '<tr><td colspan="7" class="muted">No no-shows on this day.</td></tr>';
    } catch (e) { if (!e.silent) tb.innerHTML = `<tr><td colspan="7" class="form-error">${esc(e.message)}</td></tr>`; }
  }
  // Opens on today if someone was already marked today, otherwise yesterday (when the automatic run happened).
  let latestCache = null;
  function latestNoShowDay() { const t = hotelNow().slice(0, 10); return latestCache?.today === t && latestCache.hasToday ? t : addDays(t, -1); }
  async function refreshLatest() {
    const t = hotelNow().slice(0, 10);
    const { items } = await api('GET', `/api/no-shows?from=${t}&to=${t}`).catch(() => ({ items: [] }));
    latestCache = { today: t, hasToday: items.length > 0 };
  }
  $('#ns-date').addEventListener('change', (e) => { if (e.target.value) { state.nsDate = e.target.value; loadNoShows(); } });
  $('#ns-prev').addEventListener('click', () => { state.nsDate = addDays(state.nsDate || latestNoShowDay(), -1); loadNoShows(); });
  $('#ns-next').addEventListener('click', () => { state.nsDate = addDays(state.nsDate || latestNoShowDay(), 1); loadNoShows(); });
  $('#ns-today').addEventListener('click', async () => { await refreshLatest(); state.nsDate = latestNoShowDay(); loadNoShows(); });
  $('#ns-print').addEventListener('click', () => window.print());

  // Re-draw the lists when the hotel clock passes 23:55 (No show button) and reload just after 23:59 (auto no-show).
  let lastMinute = null;
  setInterval(() => {
    if (!state.me) return;
    const nowStr = hotelNow(); const minute = nowStr.slice(11);
    if (minute === lastMinute) return;
    lastMinute = minute;
    if (minute === '00:00' || minute === '00:01' || minute >= '23:59') { refreshAll(); return; }
    if (minute >= '23:55') {
      if (state.board && !$('#tab-rooms').hidden) renderBoard();
      if (state.ciData && !$('#tab-checkin').hidden) renderCheckinList();
    }
  }, 15000);

  // ---------- Staff ----------
  let staffCache = [];
  async function loadStaff() {
    const tb = $('#staff-body');
    try {
      if (!state.permLabels || !Object.keys(state.permLabels).length) state.permLabels = (await api('GET', '/api/me')).permissions || {};
      staffCache = await api('GET', '/api/users');
      tb.innerHTML = staffCache.map((u) => `
        <tr class="${u.id === state.editingUserId ? 'editing' : ''}">
          <td><b>${esc(u.fullName)}</b>${u.title ? `<div class="muted" style="font-size:12.5px">${esc(u.title)}</div>` : ''}</td>
          <td>${esc(u.username)}</td>
          <td><span class="badge ${u.role === 'admin' ? 'admin' : ''}">${u.role === 'admin' ? 'Admin' : 'Reception'}</span></td>
          <td>${u.role === 'admin' ? '<span class="muted">Everything</span>' : `<div class="perm-chips">${u.permissions.length ? u.permissions.map((p) => `<span class="badge">${esc(shortPerm(p))}</span>`).join('') : '<span class="muted">View only</span>'}</div>`}</td>
          <td>${u.active ? 'Active' : '<span class="badge off">Disabled</span>'}</td>
          <td class="nowrap"><button class="btn btn-sm" data-edit-user="${u.id}">Edit</button></td>
        </tr>`).join('');
      renderPermBoxes();
      if (!state.editingUserId) resetStaffForm();
    } catch (e) { if (!e.silent) tb.innerHTML = `<tr><td colspan="6" class="form-error">${esc(e.message)}</td></tr>`; }
  }
  const SHORT = { checkin: 'Check-in', checkout: 'Check-out', edit_guests: 'Edit guests', housekeeping: 'Housekeeping', maintenance: 'Maintenance', history: 'History' };
  const shortPerm = (p) => SHORT[p] || p;

  function renderPermBoxes(selected) {
    const list = $('#staff-perms-list');
    const keys = Object.keys(state.permLabels);
    const sel = new Set(selected || [...list.querySelectorAll('input:checked')].map((i) => i.value).concat(list.children.length ? [] : keys));
    list.innerHTML = keys.map((k) => `<label class="check"><input type="checkbox" name="perm" value="${k}" ${sel.has(k) ? 'checked' : ''}> ${esc(state.permLabels[k])}</label>`).join('');
    syncRoleUI();
  }
  function syncRoleUI() {
    const f = $('#staff-form');
    const isAdmin = f.elements.role.value === 'admin';
    $('#staff-perms').disabled = isAdmin;
    $('.perms-admin-note', f).hidden = !isAdmin;
    if (isAdmin) $$('#staff-perms-list input').forEach((i) => { i.checked = true; });
  }
  $('#staff-form').elements.role.addEventListener('change', syncRoleUI);

  function resetStaffForm() {
    const f = $('#staff-form');
    state.editingUserId = null;
    f.reset(); clearErrors(f);
    f.elements.id.value = '';
    $('#staff-form-title').textContent = 'Add employee';
    $('#staff-pw-label').textContent = 'Password';
    $('#staff-submit').textContent = 'Create account';
    $('#staff-cancel').hidden = true; $('#staff-delete').hidden = true; $('#staff-active-wrap').hidden = true;
    renderPermBoxes(Object.keys(state.permLabels));
    $$('#staff-body tr').forEach((r) => r.classList.remove('editing'));
  }
  function editStaff(id) {
    const u = staffCache.find((x) => x.id === id);
    if (!u) return;
    const f = $('#staff-form');
    clearErrors(f);
    state.editingUserId = id;
    f.elements.id.value = id;
    f.elements.fullName.value = u.fullName;
    f.elements.title.value = u.title || '';
    f.elements.username.value = u.username;
    f.elements.password.value = '';
    f.elements.role.value = u.role;
    f.elements.active.checked = u.active;
    $('#staff-form-title').textContent = `Edit ${u.fullName}`;
    $('#staff-pw-label').textContent = 'New password (leave empty to keep)';
    $('#staff-submit').textContent = 'Save changes';
    $('#staff-cancel').hidden = false;
    const self = u.id === state.me.id;
    $('#staff-delete').hidden = self;
    $('#staff-active-wrap').hidden = self;
    renderPermBoxes(u.permissions);
    $$('#staff-body tr').forEach((r) => r.classList.toggle('editing', r.querySelector(`[data-edit-user="${id}"]`) !== null));
    f.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    f.elements.fullName.focus();
  }
  $('#staff-body').addEventListener('click', (e) => { const b = e.target.closest('[data-edit-user]'); if (b) editStaff(Number(b.dataset.editUser)); });
  $('#staff-new').addEventListener('click', () => { resetStaffForm(); $('#staff-form').elements.fullName.focus(); });
  $('#staff-cancel').addEventListener('click', resetStaffForm);
  $('#staff-delete').addEventListener('click', (e) => {
    const b = e.currentTarget;
    const u = staffCache.find((x) => x.id === state.editingUserId);
    if (!u || !confirmInline(b, `Remove ${u.fullName}?`)) return;
    run(b, async () => { await api('DELETE', `/api/users/${u.id}`); toast(`${u.fullName} removed`); state.editingUserId = null; await loadStaff(); });
  });
  $('#staff-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const f = e.currentTarget;
    const d = {
      fullName: f.elements.fullName.value, title: f.elements.title.value, username: f.elements.username.value,
      password: f.elements.password.value, role: f.elements.role.value,
      permissions: $$('#staff-perms-list input:checked').map((i) => i.value),
    };
    run($('#staff-submit'), async () => {
      if (state.editingUserId) {
        const u = await api('PATCH', `/api/users/${state.editingUserId}`, { ...d, active: $('#staff-active-wrap').hidden ? undefined : f.elements.active.checked });
        toast(`Saved ${u.fullName}`);
        if (u.id === state.me.id) { state.me = { ...state.me, ...u }; $('#who').innerHTML = `<b>${esc(u.fullName)}</b> · Admin`; }
      } else {
        const u = await api('POST', '/api/users', d);
        toast(`Account created for ${u.fullName}`);
      }
      state.editingUserId = null;
      await loadStaff();
    }, f);
  });

  // ---------- My password ----------
  const pwDlg = $('#pw-dialog');
  $('#my-password').addEventListener('click', () => { $('#pw-form').reset(); clearErrors($('#pw-form')); pwDlg.showModal(); });
  $('[data-close]', pwDlg).addEventListener('click', () => pwDlg.close());
  $('#pw-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const f = e.currentTarget;
    run($('button[type=submit]', f), async () => {
      await api('POST', '/api/me/password', formData(f));
      pwDlg.close(); toast('Password changed');
    }, f);
  });

  // ---------- Live updates ----------
  let es = null; let pollTimer = null; let lastDay = null;
  function startLive() {
    stopLive();
    es = new EventSource('/api/events');
    es.onopen = () => $('#live').classList.add('on');
    es.onerror = () => $('#live').classList.remove('on');
    es.addEventListener('change', () => {
      if (!$('#tab-rooms').hidden) loadBoard();
      if (!$('#tab-checkin').hidden) loadCheckinList();
      // Refresh the open room only if nobody is typing in it.
      const typing = dlg.open && dlg.contains(document.activeElement) && /INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName);
      if (dlg.open && state.openRoomId && !typing) openRoom(state.openRoomId, true);
    });
    // Safety net: refresh every minute (also rolls the board over at midnight).
    pollTimer = setInterval(() => { if (!$('#tab-rooms').hidden && !document.hidden) loadBoard(); }, 60000);
  }
  function stopLive() {
    if (es) { es.close(); es = null; }
    clearInterval(pollTimer);
    $('#live')?.classList.remove('on');
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden && state.me && !$('#tab-rooms').hidden) loadBoard(); });

  // ---------- Boot ----------
  api('GET', '/api/me').then(() => showApp()).catch(() => {});
})();
