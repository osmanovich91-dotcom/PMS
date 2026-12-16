/* Front desk app: vanilla JS, no build step. */
(() => {
  'use strict';

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const STATUS_LABEL = { occupied: 'Occupied', available: 'Available', cleaning: 'Cleaning', maintenance: 'Maintenance' };
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  const state = { me: null, today: null, board: null, filter: 'all', openRoomId: null, historyOffset: 0 };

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
  function addDays(iso, n) {
    const [y, m, d] = iso.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d + n));
    return dt.toISOString().slice(0, 10);
  }
  function nights(a, b) { return Math.round((Date.parse(b) - Date.parse(a)) / 864e5); }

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
    const { user, today } = await api('GET', '/api/me');
    state.me = user; state.today = today;
    $('#login-view').hidden = true;
    $('#app-view').hidden = false;
    $('#who').innerHTML = `<b>${esc(user.fullName)}</b> · ${user.role === 'admin' ? 'Admin' : 'Reception'}`;
    $$('[data-admin]').forEach((n) => { n.hidden = user.role !== 'admin'; });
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
        <span class="room-no">${esc(s.room_number)}</span>
        <span class="meta"><b>${esc(s.guest_name)}</b>
          <small>${s.check_in_date < today ? `<span class="tag-late">Expected ${fmtDate(s.check_in_date)}</span> · ` : ''}until ${fmtDate(s.check_out_date)} · ${s.room_status !== 'available' ? `<span class="tag-late">Room ${esc(STATUS_LABEL[s.room_status].toLowerCase())}</span>` : 'Room ready'}</small></span>
        <button class="btn btn-red btn-sm" data-checkin="${s.id}" ${s.room_status !== 'available' ? `title="Room is not ready yet"` : ''}>Check in</button>
      </li>`).join('') : '<li class="empty">No arrivals expected today.</li>';

    // Today's check-out
    $('#dep-count').textContent = departures.length;
    $('#departures').innerHTML = departures.length ? departures.map((s) => `
      <li>
        <span class="room-no">${esc(s.room_number)}</span>
        <span class="meta"><b>${esc(s.guest_name)}</b>
          <small>${s.check_out_date < today ? `<span class="tag-late">Overdue since ${fmtDate(s.check_out_date)}</span> · ` : ''}Check-out ${esc(s.check_out_time)}</small></span>
        <button class="btn btn-blue btn-sm" data-checkout="${s.id}" data-name="${esc(s.guest_name)}" data-room="${esc(s.room_number)}">Check out</button>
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
      <article class="room ${r.status}" data-room="${r.id}" tabindex="0" aria-label="Room ${esc(r.number)}, ${STATUS_LABEL[r.status]}">
        <div class="room-top">
          <span class="room-number">${esc(r.number)}</span>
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
    if (ci) {
      run(ci, async () => {
        const s = await api('POST', `/api/stays/${ci.dataset.checkin}/check-in`);
        toast(`${s.guest_name} checked in`);
        await refreshAll();
      });
    }
    const co = e.target.closest('[data-checkout]');
    if (co) {
      if (!confirmInline(co, `Check out ${co.dataset.name}?`)) return;
      run(co, async () => {
        const s = await api('POST', `/api/stays/${co.dataset.checkout}/check-out`);
        toast(`${s.guest_name} checked out. Room ${co.dataset.room} sent to cleaning.`);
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
      .map((r) => `<option value="${r.id}">Room ${esc(r.number)} · ${esc(r.room_type)}${forReservation ? ` (${STATUS_LABEL[r.status].toLowerCase()})` : ''}</option>`).join('');
  }

  function guestForm(s, { submitLabel, withCheckInChoice, kind }) {
    const t = state.today;
    const inDate = s?.check_in_date || t;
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
    $('#dlg-title').textContent = `Room ${room.number}`;
    const pill = $('#dlg-status');
    pill.className = `status-pill ${room.status}`;
    pill.textContent = `${STATUS_LABEL[room.status]} · ${room.room_type}`;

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
          </div>
          <div class="actions">
            <button class="btn btn-blue big-action" data-act="checkout" data-id="${current.id}">Check out</button>
          </div>
        </div>
        <div class="block">
          <h3>Edit guest information</h3>
          ${guestForm(current, { submitLabel: 'Save changes' })}
        </div>
        <div class="block">
          <h3>Change room</h3>
          ${moveForm(current, false)}
        </div>`);
    }

    if (room.status === 'cleaning') {
      blocks.push(`
        <div class="block">
          <h3>Housekeeping</h3>
          <div class="callout">This room is waiting for cleaning.</div>
          <div class="actions"><button class="btn btn-green big-action" data-act="mark_clean">Mark as clean</button></div>
        </div>`);
    }

    if (room.status === 'maintenance') {
      blocks.push(`
        <div class="block">
          <h3>Maintenance</h3>
          <div class="callout">Not available${room.status_note ? `: ${esc(room.status_note)}` : '.'}</div>
          <div class="actions">
            <button class="btn btn-green big-action" data-act="end_maintenance" data-next="available">Done, room is clean and available</button>
            <button class="btn" data-act="end_maintenance" data-next="cleaning">Done, needs cleaning</button>
          </div>
        </div>`);
    }

    if (room.status === 'available') {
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
                <div><b>${esc(s.guest_name)}</b><div class="muted">${fmtDate(s.check_in_date)} → ${fmtDate(s.check_out_date)}, ${esc(s.check_out_time)}</div></div>
                <div class="actions">
                  ${s.check_in_date <= state.today && room.status === 'available' ? `<button class="btn btn-red btn-sm" data-act="checkin" data-id="${s.id}">Check in</button>` : ''}
                  <button class="btn btn-ghost btn-sm" data-act="cancel" data-id="${s.id}">Cancel reservation</button>
                </div>
              </div>
              <details><summary>Edit or change room</summary>
                <div class="block" style="margin-top:10px">${guestForm(s, { submitLabel: 'Save changes' })}${moveForm(s, true)}</div>
              </details>
            </div>`).join('')}
        </div>`);
    }

    if (room.status !== 'available' && room.status !== 'occupied') {
      // still allow future reservations on a room being cleaned / repaired
      blocks.push(`
        <details class="block"><summary>Add a reservation for later</summary>
          <div style="margin-top:10px">${guestForm(null, { submitLabel: 'Save reservation', kind: 'reserve' })}</div>
        </details>`);
    }
    if (room.status === 'occupied') {
      blocks.push(`
        <details class="block"><summary>Add a reservation for a later date</summary>
          <div style="margin-top:10px">${guestForm({ check_in_date: current ? current.check_out_date : state.today }, { submitLabel: 'Save reservation', kind: 'reserve' })}</div>
        </details>`);
    }

    // Room status controls
    const statusBtns = [];
    if (room.status === 'available') statusBtns.push(`<button class="btn btn-sm" data-act="needs_cleaning">Send to cleaning</button>`);
    if (room.status === 'available' || room.status === 'cleaning') {
      statusBtns.push(`<span style="display:flex;gap:8px;flex:1;min-width:240px"><input id="maint-note" placeholder="Reason (optional), e.g. AC repair"><button class="btn btn-grey btn-sm" data-act="start_maintenance">Set maintenance</button></span>`);
    }
    if (statusBtns.length) blocks.push(`<div class="block"><h3>Room status</h3><div class="actions">${statusBtns.join('')}</div></div>`);

    // History
    blocks.push(`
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
      run(b, async () => { const s = await api('POST', `/api/stays/${b.dataset.id}/check-in`); await done(`${s.guest_name} checked in`); });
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
        const s = await api('POST', '/api/stays', { ...d, roomId, checkInNow });
        toast(checkInNow ? `${s.guest_name} checked in` : `Reservation saved for ${s.guest_name}`);
      } else if (kind.startsWith('edit:')) {
        const s = await api('PATCH', `/api/stays/${kind.slice(5)}`, d);
        toast(`Saved ${s.guest_name}`);
      } else if (kind.startsWith('move:')) {
        const s = await api('POST', `/api/stays/${kind.slice(5)}/move`, { roomId: Number(d.roomId) });
        const to = state.board.rooms.find((r) => r.id === s.room_id);
        toast(`${s.guest_name} moved to room ${to?.number ?? ''}`);
        if (s.status === 'checked_in') { await loadBoard(); return openRoom(s.room_id); }
      }
      await refreshAll();
    }, form);
  });

  // ---------- History ----------
  async function loadHistory(append = false) {
    const roomId = $('#history-room').value;
    if ($('#history-room').options.length === 1 && state.board) {
      $('#history-room').insertAdjacentHTML('beforeend', state.board.rooms.map((r) => `<option value="${r.id}">Room ${esc(r.number)}</option>`).join(''));
    } else if ($('#history-room').options.length === 1) {
      await loadBoard();
      if (state.board) $('#history-room').insertAdjacentHTML('beforeend', state.board.rooms.map((r) => `<option value="${r.id}">Room ${esc(r.number)}</option>`).join(''));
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

  // ---------- Staff ----------
  async function loadStaff() {
    const tb = $('#staff-body');
    try {
      const users = await api('GET', '/api/users');
      tb.innerHTML = users.map((u) => `
        <tr>
          <td>${esc(u.fullName)}</td><td>${esc(u.username)}</td>
          <td><span class="badge ${u.role === 'admin' ? 'admin' : ''}">${u.role === 'admin' ? 'Admin' : 'Reception'}</span></td>
          <td>${u.active ? 'Active' : '<span class="badge off">Disabled</span>'}</td>
          <td class="nowrap"><div class="actions">
            <button class="btn btn-sm btn-ghost" data-user="${u.id}" data-uact="role" data-role="${u.role === 'admin' ? 'reception' : 'admin'}">Make ${u.role === 'admin' ? 'reception' : 'admin'}</button>
            <button class="btn btn-sm btn-ghost" data-user="${u.id}" data-uact="active" data-active="${!u.active}">${u.active ? 'Disable' : 'Enable'}</button>
            <button class="btn btn-sm btn-ghost" data-user="${u.id}" data-uact="password">Reset password</button>
          </div></td>
        </tr>
        <tr hidden data-pw-row="${u.id}"><td colspan="5">
          <form class="actions" data-pw="${u.id}" novalidate><input name="password" type="password" placeholder="New password (min 6)" autocomplete="new-password" style="max-width:260px"><button class="btn btn-sm btn-primary">Set password</button></form>
        </td></tr>`).join('');
    } catch (e) { if (!e.silent) tb.innerHTML = `<tr><td colspan="5" class="form-error">${esc(e.message)}</td></tr>`; }
  }
  $('#staff-body').addEventListener('click', (e) => {
    const b = e.target.closest('[data-uact]');
    if (!b) return;
    const id = b.dataset.user;
    if (b.dataset.uact === 'password') { const row = $(`[data-pw-row="${id}"]`); row.hidden = !row.hidden; return; }
    const body = b.dataset.uact === 'role' ? { role: b.dataset.role } : { active: b.dataset.active === 'true' };
    run(b, async () => { await api('PATCH', `/api/users/${id}`, body); toast('Account updated'); await loadStaff(); });
  });
  $('#staff-body').addEventListener('submit', (e) => {
    e.preventDefault();
    const f = e.target;
    run($('button', f), async () => { await api('PATCH', `/api/users/${f.dataset.pw}`, { password: f.elements.password.value }); toast('Password changed'); f.reset(); f.closest('tr').hidden = true; });
  });
  $('#staff-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const f = e.currentTarget;
    run($('button[type=submit]', f), async () => {
      const u = await api('POST', '/api/users', formData(f));
      toast(`Account created for ${u.fullName}`);
      f.reset();
      await loadStaff();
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
