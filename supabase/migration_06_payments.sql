-- Reservation amount (USD), reservations without a room yet, and payments.
alter table pms.stays alter column room_id drop not null;
alter table pms.stays add column if not exists amount_usd numeric(12,2) not null default 0 check (amount_usd >= 0);
alter table pms.stays add constraint stays_room_required check (room_id is not null or status in ('reserved','cancelled'));

create table if not exists pms.payments (
  id         bigint generated always as identity primary key,
  stay_id    bigint not null references pms.stays(id),
  amount     numeric(12,2) not null check (amount > 0),
  currency   text not null check (currency in ('USD','EUR','EGP','GBP','CARD','OTHER')),
  note       text not null default '',
  user_id    bigint references pms.users(id),
  created_at timestamptz not null default now()
);
create index if not exists payments_stay on pms.payments(stay_id);
create index if not exists payments_user on pms.payments(user_id);
alter table pms.payments enable row level security;

create or replace function pms.stay_json(s pms.stays) returns jsonb language sql stable set search_path = pms, public, extensions as $$
  select to_jsonb(s) - 'checked_in_at' - 'checked_out_at' - 'created_at'
    || jsonb_build_object('checked_in_at', pms.ts(s.checked_in_at), 'checked_out_at', pms.ts(s.checked_out_at), 'created_at', pms.ts(s.created_at),
       'amount_usd', s.amount_usd::float8,
       'payments', coalesce((select jsonb_agg(jsonb_build_object('id', p.id, 'amount', p.amount::float8, 'currency', p.currency, 'note', p.note,
           'created_at', pms.ts(p.created_at), 'user_name', u.full_name) order by p.id)
         from pms.payments p left join pms.users u on u.id = p.user_id where p.stay_id = s.id), '[]'))
$$;

create or replace function pms.amount_arg(a jsonb, k text) returns numeric language plpgsql set search_path = pms, public, extensions as $$
declare v numeric;
begin
  if a->>k is null or btrim(a->>k) = '' then return 0; end if;
  begin v := round((a->>k)::numeric, 2);
  exception when others then perform pms.err(400, 'Please check the highlighted fields', jsonb_build_object(k, 'Enter a number')); end;
  if v < 0 or v > 10000000 then perform pms.err(400, 'Please check the highlighted fields', jsonb_build_object(k, 'Enter a valid amount')); end if;
  return v;
end $$;

-- payments: [{amount, currency, note}] ; empty rows (no amount) are skipped
create or replace function pms.add_payments(u pms.users, p_stay bigint, p jsonb) returns void language plpgsql set search_path = pms, public, extensions as $$
declare e jsonb; v numeric; c text; s pms.stays; rn text;
begin
  if p is null or jsonb_typeof(p) <> 'array' then return; end if;
  select * into s from pms.stays where id = p_stay;
  select number into rn from pms.rooms where id = s.room_id;
  for e in select * from jsonb_array_elements(p) loop
    if e->>'amount' is null or btrim(e->>'amount') = '' then continue; end if;
    begin v := round((e->>'amount')::numeric, 2);
    exception when others then perform pms.err(400, 'Payment amount must be a number', '{"paymentAmount":"Enter a number"}'); end;
    if v <= 0 then perform pms.err(400, 'Payment amount must be more than 0', '{"paymentAmount":"Must be more than 0"}'); end if;
    c := upper(coalesce(e->>'currency', 'USD'));
    if c not in ('USD','EUR','EGP','GBP','CARD','OTHER') then perform pms.err(400, 'Choose a payment currency'); end if;
    insert into pms.payments (stay_id, amount, currency, note, user_id) values (p_stay, v, c, left(btrim(coalesce(e->>'note','')), 200), u.id);
    perform pms.log(u, s.room_id, s.id, 'payment', format('Payment from %s: %s %s%s', s.guest_name, to_char(v, 'FM999999990.00'),
      case c when 'CARD' then '(card)' when 'OTHER' then '(other)' else c end,
      case when coalesce(btrim(e->>'note'), '') <> '' then ' – ' || btrim(e->>'note') else '' end));
  end loop;
end $$;

create or replace function pms.a_board(p_today date) returns jsonb language sql stable set search_path = pms, public, extensions as $$
  select jsonb_build_object(
    'today', p_today,
    'summary', (select jsonb_build_object('total', count(*),
        'occupied', count(*) filter (where status = 'occupied'), 'available', count(*) filter (where status = 'available'),
        'cleaning', count(*) filter (where status = 'cleaning'), 'maintenance', count(*) filter (where status = 'maintenance')) from pms.rooms),
    'rooms', coalesce((select jsonb_agg(to_jsonb(r) || jsonb_build_object(
        'currentStay', (select pms.stay_json(s) from pms.stays s where s.room_id = r.id and s.status = 'checked_in' limit 1),
        'arrivalToday', (select pms.stay_json(s) from pms.stays s where s.room_id = r.id and s.status = 'reserved' and s.check_in_date <= p_today order by s.check_in_date limit 1),
        'nextReservation', (select pms.stay_json(s) from pms.stays s where s.room_id = r.id and s.status = 'reserved' and s.check_in_date > p_today order by s.check_in_date limit 1)
      ) order by r.number) from pms.rooms r), '[]'),
    'arrivals', coalesce((select jsonb_agg(pms.stay_json(s) || jsonb_build_object('room_number', r.number, 'room_status', r.status) order by s.check_in_date, r.number nulls first)
        from pms.stays s left join pms.rooms r on r.id = s.room_id where s.status = 'reserved' and s.check_in_date <= p_today), '[]'),
    'departures', coalesce((select jsonb_agg(pms.stay_json(s) || jsonb_build_object('room_number', r.number) order by s.check_out_date, s.check_out_time, r.number)
        from pms.stays s join pms.rooms r on r.id = s.room_id where s.status = 'checked_in' and s.check_out_date <= p_today), '[]')
  )
$$;

create or replace function pms.a_arrivals(p_date date, p_today date) returns jsonb language sql stable set search_path = pms, public, extensions as $$
  select jsonb_build_object('date', p_date, 'today', p_today, 'items', coalesce((
    select jsonb_agg(pms.stay_json(s) || jsonb_build_object('room_number', r.number, 'room_type', r.room_type, 'room_status', r.status, 'created_by_name', u.full_name)
      order by case s.status when 'reserved' then 0 else 1 end, r.number nulls first, s.guest_name)
    from pms.stays s left join pms.rooms r on r.id = s.room_id left join pms.users u on u.id = s.created_by
    where (s.status = 'reserved' and (s.check_in_date = p_date or (p_date = p_today and s.check_in_date < p_date)))
       or (s.status in ('checked_in','checked_out') and s.check_in_date = p_date and s.checked_in_at is not null)), '[]'))
$$;

create or replace function pms.a_add_guest(u pms.users, a jsonb, p_today date) returns jsonb language plpgsql set search_path = pms, public, extensions as $$
declare r pms.rooms; s pms.stays; v_name text; v_in date; v_out date; v_time text; v_amt numeric;
  v_now boolean := coalesce((a->>'checkInNow')::boolean, true); v_room bigint := nullif(a->>'roomId', '')::bigint;
begin
  perform pms.require(u, 'checkin');
  v_name := pms.name_arg(a, 'guestName');
  v_in := pms.date_arg(a, 'checkInDate'); v_out := pms.date_arg(a, 'checkOutDate');
  v_time := pms.time_arg(a, 'checkOutTime', '12:00');
  v_amt := pms.amount_arg(a, 'amountUsd');
  if v_out <= v_in then perform pms.err(400, 'Check-out date must be after check-in date', '{"checkOutDate":"Must be after check-in"}'); end if;
  if v_room is null and v_now then perform pms.err(400, 'Choose a room to check the guest in', '{"roomId":"Choose a room"}'); end if;
  if v_room is not null then
    r := pms.room(v_room);
    if v_now then
      if v_in > p_today then perform pms.err(400, 'Cannot check in before the check-in date. Save as a reservation instead.', '{"checkInDate":"Is in the future"}'); end if;
      if r.status <> 'available' then perform pms.err(409, format('Room %s is not available (%s)', r.number, r.status)); end if;
    end if;
    perform pms.check_overlap(r.id, null, v_in, v_out, p_today);
  end if;
  insert into pms.stays (room_id, guest_name, phone, notes, check_in_date, check_out_date, check_out_time, status, checked_in_at, created_by, amount_usd)
  values (v_room, v_name, left(btrim(coalesce(a->>'phone','')), 40), left(btrim(coalesce(a->>'notes','')), 500), v_in, v_out, v_time,
          case when v_now then 'checked_in' else 'reserved' end, case when v_now then now() end, u.id, v_amt)
  returning * into s;
  if v_now then
    perform pms.set_room(r.id, 'occupied');
    perform pms.log(u, r.id, s.id, 'check_in', format('%s checked in to room %s (until %s %s)', v_name, r.number, v_out, v_time)
      || case when v_amt > 0 then format(', total %s USD', to_char(v_amt, 'FM999999990.00')) else '' end);
  else
    perform pms.log(u, v_room, s.id, 'reservation', format('Reservation for %s%s, %s to %s', v_name,
      case when v_room is null then ' (room not assigned yet)' else ' in room ' || r.number end, v_in, v_out)
      || case when v_amt > 0 then format(', total %s USD', to_char(v_amt, 'FM999999990.00')) else '' end);
  end if;
  perform pms.add_payments(u, s.id, a->'payments');
  select * into s from pms.stays where id = s.id;
  return pms.stay_json(s);
end $$;

create or replace function pms.a_check_in(u pms.users, p_id bigint, p_room bigint, p_payments jsonb, p_today date) returns jsonb language plpgsql set search_path = pms, public, extensions as $$
declare s pms.stays; r pms.rooms; v_in date; v_room bigint;
begin
  perform pms.require(u, 'checkin');
  s := pms.stay(p_id);
  if s.status <> 'reserved' then perform pms.err(409, 'This guest is not waiting to check in'); end if;
  if s.check_in_date > p_today then perform pms.err(400, 'Check-in date is ' || s.check_in_date); end if;
  v_room := coalesce(p_room, s.room_id);
  if v_room is null then perform pms.err(400, 'Choose a room for this guest', '{"roomId":"Choose a room"}'); end if;
  r := pms.room(v_room);
  if r.status <> 'available' then perform pms.err(409, format('Room %s is not ready (%s). Choose another room or mark it clean first.', r.number, r.status)); end if;
  v_in := greatest(s.check_in_date, p_today);
  if s.check_out_date <= v_in then perform pms.err(400, 'Check-out date has passed. Edit the dates first.'); end if;
  perform pms.check_overlap(r.id, s.id, v_in, s.check_out_date, p_today);
  update pms.stays set status = 'checked_in', checked_in_at = now(), check_in_date = v_in, room_id = r.id where id = s.id returning * into s;
  perform pms.set_room(r.id, 'occupied');
  perform pms.log(u, r.id, s.id, 'check_in', format('%s checked in to room %s', s.guest_name, r.number)
    || case when s.amount_usd > 0 then format(', total %s USD', to_char(s.amount_usd, 'FM999999990.00')) else '' end);
  perform pms.add_payments(u, s.id, p_payments);
  select * into s from pms.stays where id = s.id;
  return pms.stay_json(s);
end $$;

create or replace function pms.a_cancel(u pms.users, p_id bigint) returns jsonb language plpgsql set search_path = pms, public, extensions as $$
declare s pms.stays; r pms.rooms;
begin
  perform pms.require(u, 'edit_guests');
  s := pms.stay(p_id);
  if s.status <> 'reserved' then perform pms.err(409, 'Only reservations that have not checked in can be cancelled'); end if;
  update pms.stays set status = 'cancelled' where id = s.id returning * into s;
  select * into r from pms.rooms where id = s.room_id;
  perform pms.log(u, s.room_id, s.id, 'cancel', format('Reservation for %s%s cancelled', s.guest_name, case when r.id is null then '' else ' in room ' || r.number end));
  return pms.stay_json(s);
end $$;

create or replace function pms.a_edit_guest(u pms.users, p_id bigint, a jsonb, p_today date) returns jsonb language plpgsql set search_path = pms, public, extensions as $$
declare s pms.stays; n pms.stays; c pms.stays; r pms.rooms; changes text[] := '{}';
begin
  perform pms.require(u, 'edit_guests');
  s := pms.stay(p_id);
  if s.status not in ('reserved','checked_in') then perform pms.err(409, 'This stay is closed and cannot be edited'); end if;
  n := s;
  if a ? 'guestName' then n.guest_name := pms.name_arg(a, 'guestName'); end if;
  if a ? 'phone' then n.phone := left(btrim(coalesce(a->>'phone','')), 40); end if;
  if a ? 'notes' then n.notes := left(btrim(coalesce(a->>'notes','')), 500); end if;
  if a ? 'checkInDate' then n.check_in_date := pms.date_arg(a, 'checkInDate'); end if;
  if a ? 'checkOutDate' then n.check_out_date := pms.date_arg(a, 'checkOutDate'); end if;
  if a ? 'checkOutTime' then n.check_out_time := pms.time_arg(a, 'checkOutTime', s.check_out_time); end if;
  if a ? 'amountUsd' then n.amount_usd := pms.amount_arg(a, 'amountUsd'); end if;
  if n.check_out_date <= n.check_in_date then perform pms.err(400, 'Check-out date must be after check-in date', '{"checkOutDate":"Must be after check-in"}'); end if;
  if s.status = 'checked_in' and n.check_in_date > p_today then perform pms.err(400, 'A checked-in guest cannot have a future check-in date'); end if;
  if s.room_id is not null then
    c := pms.clash(s.room_id, s.id, n.check_in_date, n.check_out_date);
    if c.id is not null then perform pms.err(409, format('Those dates clash with %s (%s to %s)', c.guest_name, c.check_in_date, c.check_out_date)); end if;
  end if;
  if n.guest_name is distinct from s.guest_name then changes := changes || format('guest name: %s → %s', s.guest_name, n.guest_name); end if;
  if n.phone is distinct from s.phone then changes := changes || format('phone: %s → %s', coalesce(nullif(s.phone,''),'-'), coalesce(nullif(n.phone,''),'-')); end if;
  if n.notes is distinct from s.notes then changes := changes || format('notes: %s → %s', coalesce(nullif(s.notes,''),'-'), coalesce(nullif(n.notes,''),'-')); end if;
  if n.check_in_date is distinct from s.check_in_date then changes := changes || format('check in date: %s → %s', s.check_in_date, n.check_in_date); end if;
  if n.check_out_date is distinct from s.check_out_date then changes := changes || format('check out date: %s → %s', s.check_out_date, n.check_out_date); end if;
  if n.check_out_time is distinct from s.check_out_time then changes := changes || format('check out time: %s → %s', s.check_out_time, n.check_out_time); end if;
  if n.amount_usd is distinct from s.amount_usd then changes := changes || format('amount: %s → %s USD', to_char(s.amount_usd, 'FM999999990.00'), to_char(n.amount_usd, 'FM999999990.00')); end if;
  if cardinality(changes) = 0 then return pms.stay_json(s); end if;
  update pms.stays set guest_name = n.guest_name, phone = n.phone, notes = n.notes, check_in_date = n.check_in_date,
    check_out_date = n.check_out_date, check_out_time = n.check_out_time, amount_usd = n.amount_usd where id = s.id returning * into s;
  select * into r from pms.rooms where id = s.room_id;
  perform pms.log(u, s.room_id, s.id, 'edit_guest', format('%s%s: %s', case when r.id is null then '' else 'Room ' || r.number || ', ' end, s.guest_name, array_to_string(changes, '; ')));
  return pms.stay_json(s);
end $$;

create or replace function pms.a_move(u pms.users, p_id bigint, p_room bigint, p_today date) returns jsonb language plpgsql set search_path = pms, public, extensions as $$
declare s pms.stays; f pms.rooms; t pms.rooms; c pms.stays;
begin
  perform pms.require(u, 'edit_guests');
  s := pms.stay(p_id);
  if s.status not in ('reserved','checked_in') then perform pms.err(409, 'This stay is closed'); end if;
  t := pms.room(p_room);
  if s.room_id is not null then f := pms.room(s.room_id); end if;
  if f.id = t.id then perform pms.err(400, 'Guest is already in that room'); end if;
  if s.status = 'checked_in' then
    if t.status <> 'available' then perform pms.err(409, format('Room %s is not available (%s)', t.number, t.status)); end if;
    perform pms.check_overlap(t.id, s.id, s.check_in_date, s.check_out_date, p_today);
    update pms.stays set room_id = t.id where id = s.id returning * into s;
    perform pms.set_room(f.id, 'cleaning'); perform pms.set_room(t.id, 'occupied');
    perform pms.log(u, f.id, s.id, 'room_change', format('%s moved from room %s to %s. Room %s sent to cleaning.', s.guest_name, f.number, t.number, f.number));
    perform pms.log(u, t.id, s.id, 'room_change', format('%s moved in from room %s', s.guest_name, f.number));
  else
    c := pms.clash(t.id, s.id, s.check_in_date, s.check_out_date);
    if c.id is not null then perform pms.err(409, format('Room %s is booked for %s on those dates', t.number, c.guest_name)); end if;
    update pms.stays set room_id = t.id where id = s.id returning * into s;
    if f.id is null then
      perform pms.log(u, t.id, s.id, 'room_change', format('Room %s assigned to reservation for %s', t.number, s.guest_name));
    else
      perform pms.log(u, f.id, s.id, 'room_change', format('Reservation for %s moved from room %s to %s', s.guest_name, f.number, t.number));
      perform pms.log(u, t.id, s.id, 'room_change', format('Reservation for %s moved in from room %s', s.guest_name, f.number));
    end if;
  end if;
  return pms.stay_json(s);
end $$;

create or replace function pms.a_add_payment(u pms.users, p_id bigint, a jsonb) returns jsonb language plpgsql set search_path = pms, public, extensions as $$
declare s pms.stays;
begin
  if not (pms.can(u, 'checkin') or pms.can(u, 'checkout')) then perform pms.err(403, 'Your account is not allowed to record payments. Ask the admin.'); end if;
  s := pms.stay(p_id);
  if s.status = 'cancelled' then perform pms.err(409, 'This reservation was cancelled'); end if;
  if a->>'amount' is null or btrim(a->>'amount') = '' then perform pms.err(400, 'Enter the amount paid', '{"paymentAmount":"Required"}'); end if;
  perform pms.add_payments(u, s.id, jsonb_build_array(a));
  select * into s from pms.stays where id = s.id;
  return pms.stay_json(s);
end $$;

create or replace function public.pms_call(p_token text, p_action text, p_args jsonb default '{}', p_today date default null)
returns jsonb language plpgsql security definer set search_path = pms, public, extensions as $$
declare u pms.users; a jsonb := coalesce(p_args, '{}'); v_today date; res jsonb; mutating boolean;
begin
  select usr.* into u from pms.sessions s join pms.users usr on usr.id = s.user_id
   where s.token_hash = encode(extensions.digest(coalesce(p_token, ''), 'sha256'), 'hex') and s.expires_at > now() and usr.active and not usr.deleted;
  if u.id is null then perform pms.err(401, 'Please sign in'); end if;
  -- Trust the desk's local date only within a day of the server's date.
  v_today := case when p_today between (now() at time zone 'UTC')::date - 1 and (now() at time zone 'UTC')::date + 1 then p_today else (now() at time zone 'UTC')::date end;
  mutating := p_action in ('add_payment','add_guest','edit_guest','check_in','check_out','cancel','move','room_action','user_create','user_update','user_delete','my_password');

  if p_action in ('user_list','user_create','user_update','user_delete','export') and u.role <> 'admin' then perform pms.err(403, 'Admins only'); end if;

  case p_action
    when 'version' then res := jsonb_build_object('version', (select version from pms.meta where id = 1));
    when 'me' then res := jsonb_build_object('user', pms.user_json(u), 'today', v_today, 'permissions', pms.perm_labels());
    when 'board' then res := pms.a_board(v_today);
    when 'room' then
      res := jsonb_build_object(
        'room', (select to_jsonb(r) from pms.rooms r where r.id = (a->>'id')::bigint),
        'stays', coalesce((select jsonb_agg(pms.stay_json(s) order by s.check_in_date) from pms.stays s where s.room_id = (a->>'id')::bigint and s.status in ('reserved','checked_in')), '[]'),
        'history', case when pms.can(u, 'history') then pms.a_history((a->>'id')::bigint, 20, 0)->'items' else '[]' end);
      if res->'room' = 'null'::jsonb then perform pms.err(404, 'Room not found'); end if;
    when 'arrivals' then
      res := pms.a_arrivals(case when a->>'date' ~ '^\d{4}-\d{2}-\d{2}$' then (a->>'date')::date else v_today end, v_today);
    when 'history' then
      perform pms.require(u, 'history');
      res := pms.a_history(nullif(a->>'roomId','')::bigint, coalesce((a->>'limit')::int, 50), coalesce((a->>'offset')::int, 0));
    when 'add_guest' then res := pms.a_add_guest(u, a, v_today);
    when 'edit_guest' then res := pms.a_edit_guest(u, (a->>'id')::bigint, a - 'id', v_today);
    when 'check_in' then res := pms.a_check_in(u, (a->>'id')::bigint, nullif(a->>'roomId','')::bigint, a->'payments', v_today);
    when 'add_payment' then res := pms.a_add_payment(u, (a->>'id')::bigint, a - 'id');
    when 'check_out' then res := pms.a_check_out(u, (a->>'id')::bigint);
    when 'cancel' then res := pms.a_cancel(u, (a->>'id')::bigint);
    when 'move' then res := pms.a_move(u, (a->>'id')::bigint, (a->>'roomId')::bigint, v_today);
    when 'room_action' then res := pms.a_room_action(u, (a->>'id')::bigint, a);
    when 'user_list' then res := coalesce((select jsonb_agg(pms.user_json(x) order by x.role, x.full_name) from pms.users x where not x.deleted), '[]');
    when 'user_create' then res := pms.a_user_create(u, a);
    when 'user_update' then res := pms.a_user_update(u, (a->>'id')::bigint, a - 'id');
    when 'user_delete' then res := pms.a_user_delete(u, (a->>'id')::bigint);
    when 'my_password' then
      if extensions.crypt(coalesce(a->>'currentPassword',''), u.password_hash) <> u.password_hash then
        perform pms.err(400, 'Current password is wrong', '{"currentPassword":"Wrong password"}'); end if;
      if length(coalesce(a->>'newPassword','')) < 6 then perform pms.err(400, 'New password must be at least 6 characters', '{"newPassword":"At least 6 characters"}'); end if;
      update pms.users set password_hash = extensions.crypt(a->>'newPassword', extensions.gen_salt('bf', 10)) where id = u.id;
      perform pms.log(u, null, null, 'user_update', u.full_name || ' changed their own password');
      res := '{"ok":true}';
    when 'export' then
      res := jsonb_build_object('exportedAt', now(),
        'rooms', (select jsonb_agg(to_jsonb(r)) from pms.rooms r),
        'payments', (select coalesce(jsonb_agg(to_jsonb(p)), '[]') from pms.payments p),
        'stays', (select coalesce(jsonb_agg(to_jsonb(s)), '[]') from pms.stays s),
        'history', (select coalesce(jsonb_agg(to_jsonb(h)), '[]') from pms.history h),
        'users', (select jsonb_agg(pms.user_json(x)) from pms.users x));
    else perform pms.err(404, 'Unknown action');
  end case;

  if mutating then perform pms.bump(); end if;
  return res;
end $$;


drop function if exists pms.a_check_in(pms.users, bigint, date);
