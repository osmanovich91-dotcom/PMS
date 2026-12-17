-- Hotel front desk on Supabase.
-- Tables live in the private "pms" schema (not exposed by the API).
-- The website talks only to public.pms_login / pms_logout / pms_call, which check a session token
-- and enforce every rule (permissions, room status, double-booking) inside the database.

create extension if not exists pgcrypto with schema extensions;
create schema if not exists pms;
revoke all on schema pms from public, anon, authenticated;

create table if not exists pms.users (
  id            bigint generated always as identity primary key,
  username      text not null,
  full_name     text not null,
  title         text not null default '',
  password_hash text not null,
  role          text not null check (role in ('admin','reception')),
  permissions   text[] not null default array['checkin','checkout','edit_guests','housekeeping','maintenance','history'],
  active        boolean not null default true,
  deleted       boolean not null default false,
  created_at    timestamptz not null default now()
);
create unique index if not exists users_username_lower on pms.users (lower(username));

create table if not exists pms.sessions (
  token_hash text primary key,
  user_id    bigint not null references pms.users(id) on delete cascade,
  expires_at timestamptz not null
);
create index if not exists sessions_user on pms.sessions(user_id);

create table if not exists pms.login_failures (
  username text primary key,
  failures int not null default 0,
  locked_until timestamptz
);

create table if not exists pms.rooms (
  id          bigint generated always as identity primary key,
  number      text not null unique,
  room_type   text not null default 'Double',
  status      text not null check (status in ('available','occupied','cleaning','maintenance')),
  status_note text,
  updated_at  timestamptz not null default now()
);

create table if not exists pms.stays (
  id             bigint generated always as identity primary key,
  room_id        bigint not null references pms.rooms(id),
  guest_name     text not null,
  phone          text not null default '',
  notes          text not null default '',
  check_in_date  date not null,
  check_out_date date not null,
  check_out_time text not null default '12:00',
  status         text not null check (status in ('reserved','checked_in','checked_out','cancelled')),
  checked_in_at  timestamptz,
  checked_out_at timestamptz,
  created_by     bigint references pms.users(id),
  created_at     timestamptz not null default now(),
  check (check_out_date > check_in_date)
);
create index if not exists stays_room_status on pms.stays(room_id, status);
create index if not exists stays_dates on pms.stays(check_in_date, check_out_date);
create index if not exists stays_created_by on pms.stays(created_by);

create table if not exists pms.history (
  id         bigint generated always as identity primary key,
  room_id    bigint references pms.rooms(id),
  stay_id    bigint references pms.stays(id),
  user_id    bigint references pms.users(id),
  action     text not null,
  details    text,
  created_at timestamptz not null default now()
);
create index if not exists history_room on pms.history(room_id, id desc);
create index if not exists history_stay on pms.history(stay_id);
create index if not exists history_user on pms.history(user_id);

create table if not exists pms.meta (id int primary key default 1 check (id = 1), version bigint not null default 0);
insert into pms.meta (id) values (1) on conflict do nothing;

-- Seed 20 rooms and the first admin (admin / admin123)
insert into pms.rooms (number, room_type, status)
select n::text, case when (i % 5) = 4 then 'Suite' when (i % 2) = 1 then 'Twin' else 'Double' end, 'available'
from (select n, row_number() over (order by n) - 1 as i
      from (select generate_series(101,110) as n union all select generate_series(201,210)) x) y
where not exists (select 1 from pms.rooms);

insert into pms.users (username, full_name, password_hash, role)
select 'admin', 'Hotel Owner', extensions.crypt('admin123', extensions.gen_salt('bf', 10)), 'admin'
where not exists (select 1 from pms.users);

alter table pms.users enable row level security;
alter table pms.sessions enable row level security;
alter table pms.login_failures enable row level security;
alter table pms.rooms enable row level security;
alter table pms.stays enable row level security;
alter table pms.history enable row level security;
alter table pms.meta enable row level security;

-- ===================== helpers =====================
create or replace function pms.err(p_status int, p_message text, p_fields jsonb default null)
returns void language plpgsql as $$
begin
  raise exception using errcode = 'P0001', message = p_message, hint = p_status::text, detail = coalesce(p_fields::text, '');
end $$;

create or replace function pms.perm_keys() returns text[] language sql immutable as
$$ select array['checkin','checkout','edit_guests','housekeeping','maintenance','history'] $$;

create or replace function pms.perm_labels() returns jsonb language sql immutable as $$
  select jsonb_build_object(
    'checkin','Add guests & check in',
    'checkout','Check guests out',
    'edit_guests','Edit guests, change rooms, cancel reservations',
    'housekeeping','Mark rooms clean / send to cleaning',
    'maintenance','Set and finish maintenance',
    'history','View room history')
$$;

create or replace function pms.perms_of(u pms.users) returns text[] language sql stable as $$
  select case when u.role = 'admin' then pms.perm_keys()
    else array(select p from unnest(u.permissions) p where p = any(pms.perm_keys())) end
$$;

create or replace function pms.can(u pms.users, p text) returns boolean language sql stable as
$$ select p = any(pms.perms_of(u)) $$;

create or replace function pms.require(u pms.users, p text) returns void language plpgsql as $$
begin
  if not pms.can(u, p) then
    perform pms.err(403, 'Your account is not allowed to: ' || lower(pms.perm_labels()->>p) || '. Ask the admin.');
  end if;
end $$;

create or replace function pms.user_json(u pms.users) returns jsonb language sql stable as $$
  select jsonb_build_object('id', u.id, 'username', u.username, 'fullName', u.full_name, 'title', u.title,
    'role', u.role, 'active', u.active, 'createdAt', u.created_at, 'permissions', to_jsonb(pms.perms_of(u)))
$$;

create or replace function pms.ts(t timestamptz) returns text language sql immutable as
$$ select to_char(t at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS') $$;

create or replace function pms.log(u pms.users, p_room bigint, p_stay bigint, p_action text, p_details text)
returns void language sql as $$
  insert into pms.history (room_id, stay_id, user_id, action, details) values (p_room, p_stay, u.id, p_action, p_details);
$$;

create or replace function pms.bump() returns void language sql as $$ update pms.meta set version = version + 1 where id = 1 $$;

create or replace function pms.room(p_id bigint) returns pms.rooms language plpgsql as $$
declare r pms.rooms;
begin
  select * into r from pms.rooms where id = p_id for update;
  if not found then perform pms.err(404, 'Room not found'); end if;
  return r;
end $$;

create or replace function pms.stay(p_id bigint) returns pms.stays language plpgsql as $$
declare s pms.stays;
begin
  select * into s from pms.stays where id = p_id for update;
  if not found then perform pms.err(404, 'Guest stay not found'); end if;
  return s;
end $$;

create or replace function pms.set_room(p_id bigint, p_status text, p_note text default null) returns void language sql as $$
  update pms.rooms set status = p_status, status_note = p_note, updated_at = now() where id = p_id
$$;

create or replace function pms.clash(p_room bigint, p_stay bigint, p_in date, p_out date) returns pms.stays language sql stable as $$
  select * from pms.stays where room_id = p_room and status in ('reserved','checked_in') and id <> coalesce(p_stay, 0)
    and check_in_date < p_out and p_in < check_out_date limit 1
$$;

create or replace function pms.check_overlap(p_room bigint, p_stay bigint, p_in date, p_out date, p_today date) returns void language plpgsql as $$
declare c pms.stays; r pms.rooms; ih pms.stays;
begin
  select * into r from pms.rooms where id = p_room;
  c := pms.clash(p_room, p_stay, p_in, p_out);
  if c.id is not null then
    perform pms.err(409, format('Room %s is already booked for %s (%s to %s)', r.number, c.guest_name, c.check_in_date, c.check_out_date));
  end if;
  select * into ih from pms.stays where room_id = p_room and status = 'checked_in' and id <> coalesce(p_stay, 0) limit 1;
  if ih.id is not null and p_in <= p_today then
    perform pms.err(409, format('Room %s is occupied by %s', r.number, ih.guest_name));
  end if;
end $$;

create or replace function pms.date_arg(a jsonb, k text) returns date language plpgsql as $$
begin
  if a->>k is null or a->>k !~ '^\d{4}-\d{2}-\d{2}$' then perform pms.err(400, 'Please check the highlighted fields', jsonb_build_object(k, 'Use a valid date')); end if;
  return (a->>k)::date;
exception when invalid_datetime_format or datetime_field_overflow then
  perform pms.err(400, 'Please check the highlighted fields', jsonb_build_object(k, 'Use a valid date'));
end $$;

create or replace function pms.time_arg(a jsonb, k text, dflt text) returns text language plpgsql as $$
declare v text := coalesce(nullif(a->>k, ''), dflt);
begin
  if v !~ '^([01]\d|2[0-3]):[0-5]\d$' then perform pms.err(400, 'Please check the highlighted fields', jsonb_build_object(k, 'Use HH:MM')); end if;
  return v;
end $$;

create or replace function pms.name_arg(a jsonb, k text) returns text language plpgsql as $$
declare v text := btrim(coalesce(a->>k, ''));
begin
  if length(v) < 2 then perform pms.err(400, 'Please check the highlighted fields', jsonb_build_object(k, 'Name is too short')); end if;
  if length(v) > 100 then perform pms.err(400, 'Please check the highlighted fields', jsonb_build_object(k, 'Too long')); end if;
  return v;
end $$;

create or replace function pms.stay_json(s pms.stays) returns jsonb language sql stable as $$
  select to_jsonb(s) - 'checked_in_at' - 'checked_out_at' - 'created_at'
    || jsonb_build_object('checked_in_at', pms.ts(s.checked_in_at), 'checked_out_at', pms.ts(s.checked_out_at), 'created_at', pms.ts(s.created_at))
$$;

-- ===================== reads =====================
create or replace function pms.a_board(p_today date) returns jsonb language sql stable as $$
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
    'arrivals', coalesce((select jsonb_agg(pms.stay_json(s) || jsonb_build_object('room_number', r.number, 'room_status', r.status) order by s.check_in_date, r.number)
        from pms.stays s join pms.rooms r on r.id = s.room_id where s.status = 'reserved' and s.check_in_date <= p_today), '[]'),
    'departures', coalesce((select jsonb_agg(pms.stay_json(s) || jsonb_build_object('room_number', r.number) order by s.check_out_date, s.check_out_time, r.number)
        from pms.stays s join pms.rooms r on r.id = s.room_id where s.status = 'checked_in' and s.check_out_date <= p_today), '[]')
  )
$$;

create or replace function pms.a_history(p_room bigint, p_limit int, p_offset int) returns jsonb language sql stable as $$
  select jsonb_build_object(
    'items', coalesce((select jsonb_agg(x order by (x->>'id')::bigint desc) from (
        select jsonb_build_object('id', h.id, 'room_id', h.room_id, 'stay_id', h.stay_id, 'user_id', h.user_id, 'action', h.action,
          'details', h.details, 'created_at', pms.ts(h.created_at), 'room_number', r.number, 'user_name', u.full_name, 'username', u.username) x
        from pms.history h left join pms.rooms r on r.id = h.room_id left join pms.users u on u.id = h.user_id
        where p_room is null or h.room_id = p_room
        order by h.id desc limit least(greatest(coalesce(p_limit, 50), 1), 200) offset greatest(coalesce(p_offset, 0), 0)) q), '[]'),
    'total', (select count(*) from pms.history where p_room is null or room_id = p_room),
    'limit', p_limit, 'offset', p_offset)
$$;

create or replace function pms.a_arrivals(p_date date, p_today date) returns jsonb language sql stable as $$
  select jsonb_build_object('date', p_date, 'today', p_today, 'items', coalesce((
    select jsonb_agg(pms.stay_json(s) || jsonb_build_object('room_number', r.number, 'room_type', r.room_type, 'room_status', r.status, 'created_by_name', u.full_name)
      order by case s.status when 'reserved' then 0 else 1 end, r.number)
    from pms.stays s join pms.rooms r on r.id = s.room_id left join pms.users u on u.id = s.created_by
    where (s.status = 'reserved' and (s.check_in_date = p_date or (p_date = p_today and s.check_in_date < p_date)))
       or (s.status in ('checked_in','checked_out') and s.check_in_date = p_date and s.checked_in_at is not null)), '[]'))
$$;

-- ===================== guest operations =====================
create or replace function pms.a_add_guest(u pms.users, a jsonb, p_today date) returns jsonb language plpgsql as $$
declare r pms.rooms; s pms.stays; v_name text; v_in date; v_out date; v_time text; v_now boolean := coalesce((a->>'checkInNow')::boolean, true);
begin
  perform pms.require(u, 'checkin');
  v_name := pms.name_arg(a, 'guestName');
  v_in := pms.date_arg(a, 'checkInDate'); v_out := pms.date_arg(a, 'checkOutDate');
  v_time := pms.time_arg(a, 'checkOutTime', '12:00');
  if v_out <= v_in then perform pms.err(400, 'Check-out date must be after check-in date', '{"checkOutDate":"Must be after check-in"}'); end if;
  r := pms.room((a->>'roomId')::bigint);
  if v_now then
    if v_in > p_today then perform pms.err(400, 'Cannot check in before the check-in date. Save as a reservation instead.', '{"checkInDate":"Is in the future"}'); end if;
    if r.status <> 'available' then perform pms.err(409, format('Room %s is not available (%s)', r.number, r.status)); end if;
  end if;
  perform pms.check_overlap(r.id, null, v_in, v_out, p_today);
  insert into pms.stays (room_id, guest_name, phone, notes, check_in_date, check_out_date, check_out_time, status, checked_in_at, created_by)
  values (r.id, v_name, left(btrim(coalesce(a->>'phone','')), 40), left(btrim(coalesce(a->>'notes','')), 500), v_in, v_out, v_time,
          case when v_now then 'checked_in' else 'reserved' end, case when v_now then now() end, u.id)
  returning * into s;
  if v_now then
    perform pms.set_room(r.id, 'occupied');
    perform pms.log(u, r.id, s.id, 'check_in', format('%s checked in to room %s (until %s %s)', v_name, r.number, v_out, v_time));
  else
    perform pms.log(u, r.id, s.id, 'reservation', format('Reservation for %s in room %s, %s to %s', v_name, r.number, v_in, v_out));
  end if;
  return pms.stay_json(s);
end $$;

create or replace function pms.a_check_in(u pms.users, p_id bigint, p_today date) returns jsonb language plpgsql as $$
declare s pms.stays; r pms.rooms; v_in date;
begin
  perform pms.require(u, 'checkin');
  s := pms.stay(p_id);
  if s.status <> 'reserved' then perform pms.err(409, 'This guest is not waiting to check in'); end if;
  if s.check_in_date > p_today then perform pms.err(400, 'Check-in date is ' || s.check_in_date); end if;
  r := pms.room(s.room_id);
  if r.status <> 'available' then perform pms.err(409, format('Room %s is not ready (%s). Change the room or mark it clean first.', r.number, r.status)); end if;
  v_in := greatest(s.check_in_date, p_today);
  if s.check_out_date <= v_in then perform pms.err(400, 'Check-out date has passed. Edit the dates first.'); end if;
  update pms.stays set status = 'checked_in', checked_in_at = now(), check_in_date = v_in where id = s.id returning * into s;
  perform pms.set_room(r.id, 'occupied');
  perform pms.log(u, r.id, s.id, 'check_in', format('%s checked in to room %s', s.guest_name, r.number));
  return pms.stay_json(s);
end $$;

create or replace function pms.a_check_out(u pms.users, p_id bigint) returns jsonb language plpgsql as $$
declare s pms.stays; r pms.rooms;
begin
  perform pms.require(u, 'checkout');
  s := pms.stay(p_id);
  if s.status <> 'checked_in' then perform pms.err(409, 'This guest is not checked in'); end if;
  r := pms.room(s.room_id);
  update pms.stays set status = 'checked_out', checked_out_at = now() where id = s.id returning * into s;
  perform pms.set_room(r.id, 'cleaning');
  perform pms.log(u, r.id, s.id, 'check_out', format('%s checked out of room %s. Room sent to cleaning.', s.guest_name, r.number));
  return pms.stay_json(s);
end $$;

create or replace function pms.a_cancel(u pms.users, p_id bigint) returns jsonb language plpgsql as $$
declare s pms.stays; r pms.rooms;
begin
  perform pms.require(u, 'edit_guests');
  s := pms.stay(p_id);
  if s.status <> 'reserved' then perform pms.err(409, 'Only reservations that have not checked in can be cancelled'); end if;
  update pms.stays set status = 'cancelled' where id = s.id returning * into s;
  select * into r from pms.rooms where id = s.room_id;
  perform pms.log(u, r.id, s.id, 'cancel', format('Reservation for %s in room %s cancelled', s.guest_name, r.number));
  return pms.stay_json(s);
end $$;

create or replace function pms.a_edit_guest(u pms.users, p_id bigint, a jsonb, p_today date) returns jsonb language plpgsql as $$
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
  if n.check_out_date <= n.check_in_date then perform pms.err(400, 'Check-out date must be after check-in date', '{"checkOutDate":"Must be after check-in"}'); end if;
  if s.status = 'checked_in' and n.check_in_date > p_today then perform pms.err(400, 'A checked-in guest cannot have a future check-in date'); end if;
  c := pms.clash(s.room_id, s.id, n.check_in_date, n.check_out_date);
  if c.id is not null then perform pms.err(409, format('Those dates clash with %s (%s to %s)', c.guest_name, c.check_in_date, c.check_out_date)); end if;
  if n.guest_name is distinct from s.guest_name then changes := changes || format('guest name: %s → %s', s.guest_name, n.guest_name); end if;
  if n.phone is distinct from s.phone then changes := changes || format('phone: %s → %s', coalesce(nullif(s.phone,''),'-'), coalesce(nullif(n.phone,''),'-')); end if;
  if n.notes is distinct from s.notes then changes := changes || format('notes: %s → %s', coalesce(nullif(s.notes,''),'-'), coalesce(nullif(n.notes,''),'-')); end if;
  if n.check_in_date is distinct from s.check_in_date then changes := changes || format('check in date: %s → %s', s.check_in_date, n.check_in_date); end if;
  if n.check_out_date is distinct from s.check_out_date then changes := changes || format('check out date: %s → %s', s.check_out_date, n.check_out_date); end if;
  if n.check_out_time is distinct from s.check_out_time then changes := changes || format('check out time: %s → %s', s.check_out_time, n.check_out_time); end if;
  if cardinality(changes) = 0 then return pms.stay_json(s); end if;
  update pms.stays set guest_name = n.guest_name, phone = n.phone, notes = n.notes, check_in_date = n.check_in_date,
    check_out_date = n.check_out_date, check_out_time = n.check_out_time where id = s.id returning * into s;
  select * into r from pms.rooms where id = s.room_id;
  perform pms.log(u, r.id, s.id, 'edit_guest', format('Room %s, %s: %s', r.number, s.guest_name, array_to_string(changes, '; ')));
  return pms.stay_json(s);
end $$;

create or replace function pms.a_move(u pms.users, p_id bigint, p_room bigint, p_today date) returns jsonb language plpgsql as $$
declare s pms.stays; f pms.rooms; t pms.rooms; c pms.stays;
begin
  perform pms.require(u, 'edit_guests');
  s := pms.stay(p_id);
  if s.status not in ('reserved','checked_in') then perform pms.err(409, 'This stay is closed'); end if;
  f := pms.room(s.room_id); t := pms.room(p_room);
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
    perform pms.log(u, f.id, s.id, 'room_change', format('Reservation for %s moved from room %s to %s', s.guest_name, f.number, t.number));
    perform pms.log(u, t.id, s.id, 'room_change', format('Reservation for %s moved in from room %s', s.guest_name, f.number));
  end if;
  return pms.stay_json(s);
end $$;

create or replace function pms.a_room_action(u pms.users, p_id bigint, a jsonb) returns jsonb language plpgsql as $$
declare r pms.rooms; v_act text := a->>'action'; v_note text := left(btrim(coalesce(a->>'note','')), 200); v_next text;
begin
  if v_act is null or v_act not in ('mark_clean','needs_cleaning','start_maintenance','end_maintenance') then perform pms.err(400, 'Unknown action'); end if;
  perform pms.require(u, case when v_act like '%maintenance' then 'maintenance' else 'housekeeping' end);
  r := pms.room(p_id);
  if v_act = 'mark_clean' then
    if r.status <> 'cleaning' then perform pms.err(409, format('Room %s is not waiting for cleaning', r.number)); end if;
    perform pms.set_room(r.id, 'available'); perform pms.log(u, r.id, null, 'mark_clean', format('Room %s marked clean and available', r.number));
  elsif v_act = 'needs_cleaning' then
    if r.status <> 'available' then perform pms.err(409, 'Only available rooms can be sent to cleaning'); end if;
    perform pms.set_room(r.id, 'cleaning'); perform pms.log(u, r.id, null, 'needs_cleaning', format('Room %s sent to cleaning', r.number));
  elsif v_act = 'start_maintenance' then
    if r.status = 'occupied' then perform pms.err(409, format('Room %s is occupied. Move or check out the guest first.', r.number)); end if;
    if r.status = 'maintenance' then perform pms.err(409, format('Room %s is already under maintenance', r.number)); end if;
    perform pms.set_room(r.id, 'maintenance', nullif(v_note, ''));
    perform pms.log(u, r.id, null, 'maintenance_start', format('Room %s set to maintenance', r.number) || case when v_note <> '' then ': ' || v_note else '' end);
  else
    if r.status <> 'maintenance' then perform pms.err(409, format('Room %s is not under maintenance', r.number)); end if;
    v_next := case when a->>'next' = 'cleaning' then 'cleaning' else 'available' end;
    perform pms.set_room(r.id, v_next);
    perform pms.log(u, r.id, null, 'maintenance_end', format('Room %s maintenance finished, now %s', r.number, case when v_next = 'available' then 'available' else 'waiting for cleaning' end));
  end if;
  select * into r from pms.rooms where id = p_id;
  return to_jsonb(r);
end $$;

-- ===================== staff =====================
create or replace function pms.active_admins() returns int language sql stable as
$$ select count(*)::int from pms.users where role = 'admin' and active and not deleted $$;

create or replace function pms.perms_arg(a jsonb) returns text[] language plpgsql as $$
declare v text[];
begin
  if jsonb_typeof(a->'permissions') is distinct from 'array' then perform pms.err(400, 'Invalid permissions'); end if;
  select coalesce(array_agg(distinct p order by p), '{}') into v from jsonb_array_elements_text(a->'permissions') p;
  if exists (select 1 from unnest(v) p where not p = any(pms.perm_keys())) then perform pms.err(400, 'Invalid permissions'); end if;
  return v;
end $$;

create or replace function pms.username_arg(a jsonb) returns text language plpgsql as $$
declare v text := btrim(coalesce(a->>'username',''));
begin
  if v !~ '^[A-Za-z0-9._-]{3,30}$' then perform pms.err(400, 'Please check the highlighted fields', '{"username":"3–30 letters, numbers, . _ -"}'); end if;
  return v;
end $$;

create or replace function pms.a_user_create(admin pms.users, a jsonb) returns jsonb language plpgsql as $$
declare v_user text; v_name text; nu pms.users; v_role text := a->>'role';
begin
  v_user := pms.username_arg(a);
  v_name := pms.name_arg(a, 'fullName');
  if length(coalesce(a->>'password','')) < 6 then perform pms.err(400, 'Please check the highlighted fields', '{"password":"At least 6 characters"}'); end if;
  if v_role is null or v_role not in ('admin','reception') then perform pms.err(400, 'Choose a role', '{"role":"Choose a role"}'); end if;
  if exists (select 1 from pms.users where lower(username) = lower(v_user)) then perform pms.err(409, 'That username is taken', '{"username":"Already taken"}'); end if;
  insert into pms.users (username, full_name, title, password_hash, role, permissions)
  values (v_user, v_name, left(btrim(coalesce(a->>'title','')), 60), extensions.crypt(a->>'password', extensions.gen_salt('bf', 10)), v_role,
          case when a ? 'permissions' then pms.perms_arg(a) else pms.perm_keys() end)
  returning * into nu;
  perform pms.log(admin, null, null, 'user_create', format('Created %s account "%s" (%s)', v_role, v_user, v_name));
  return pms.user_json(nu);
end $$;

create or replace function pms.a_user_update(admin pms.users, p_id bigint, a jsonb) returns jsonb language plpgsql as $$
declare t pms.users; changes text[] := '{}'; v text; vp text[];
begin
  select * into t from pms.users where id = p_id and not deleted for update;
  if not found then perform pms.err(404, 'User not found'); end if;
  if t.role = 'admin' and t.active and ((a->>'role' is not null and a->>'role' <> 'admin') or (a->>'active')::boolean is false) and pms.active_admins() <= 1 then
    perform pms.err(409, 'There must be at least one active admin'); end if;
  if t.id = admin.id and (a->>'active')::boolean is false then perform pms.err(409, 'You cannot disable your own account'); end if;
  if t.id = admin.id and a->>'role' is not null and a->>'role' <> 'admin' then perform pms.err(409, 'You cannot remove your own admin role'); end if;
  if a ? 'username' then
    v := pms.username_arg(a);
    if lower(v) <> lower(t.username) then
      if exists (select 1 from pms.users where lower(username) = lower(v) and id <> t.id) then perform pms.err(409, 'That username is taken', '{"username":"Already taken"}'); end if;
      update pms.users set username = v where id = t.id; changes := changes || ('username → ' || v);
    end if;
  end if;
  if a ? 'fullName' then
    v := pms.name_arg(a, 'fullName');
    if v <> t.full_name then update pms.users set full_name = v where id = t.id; changes := changes || ('name → ' || v); end if;
  end if;
  if a ? 'title' then
    v := left(btrim(coalesce(a->>'title','')), 60);
    if v <> t.title then update pms.users set title = v where id = t.id; changes := changes || ('job title → ' || coalesce(nullif(v,''),'-')); end if;
  end if;
  if a->>'role' in ('admin','reception') and a->>'role' <> t.role then
    update pms.users set role = a->>'role' where id = t.id; changes := changes || ('role → ' || (a->>'role'));
  end if;
  if a ? 'permissions' then
    vp := pms.perms_arg(a);
    if vp is distinct from (select coalesce(array_agg(p order by p), '{}') from unnest(t.permissions) p) then
      update pms.users set permissions = vp where id = t.id; changes := changes || 'permissions updated'::text;
    end if;
  end if;
  if a ? 'active' and jsonb_typeof(a->'active') = 'boolean' and (a->>'active')::boolean is distinct from t.active then
    update pms.users set active = (a->>'active')::boolean where id = t.id;
    if not (a->>'active')::boolean then delete from pms.sessions where user_id = t.id; end if;
    changes := changes || (case when (a->>'active')::boolean then 'enabled' else 'disabled' end);
  end if;
  if coalesce(a->>'password','') <> '' then
    if length(a->>'password') < 6 then perform pms.err(400, 'Please check the highlighted fields', '{"password":"At least 6 characters"}'); end if;
    update pms.users set password_hash = extensions.crypt(a->>'password', extensions.gen_salt('bf', 10)) where id = t.id;
    if t.id <> admin.id then delete from pms.sessions where user_id = t.id; end if;
    changes := changes || 'password reset'::text;
  end if;
  if cardinality(changes) > 0 then
    perform pms.log(admin, null, null, 'user_update', format('Account "%s": %s', t.username, array_to_string(changes, ', ')));
  end if;
  select * into t from pms.users where id = p_id;
  return pms.user_json(t);
end $$;

create or replace function pms.a_user_delete(admin pms.users, p_id bigint) returns jsonb language plpgsql as $$
declare t pms.users;
begin
  select * into t from pms.users where id = p_id and not deleted for update;
  if not found then perform pms.err(404, 'User not found'); end if;
  if t.id = admin.id then perform pms.err(409, 'You cannot remove your own account'); end if;
  if t.role = 'admin' and t.active and pms.active_admins() <= 1 then perform pms.err(409, 'There must be at least one active admin'); end if;
  update pms.users set deleted = true, active = false, username = username || '#deleted-' || id where id = t.id;
  delete from pms.sessions where user_id = t.id;
  perform pms.log(admin, null, null, 'user_delete', format('Removed account "%s" (%s)', t.username, t.full_name));
  return '{"ok":true}';
end $$;

-- ===================== public API =====================
create or replace function public.pms_login(p_username text, p_password text)
returns jsonb language plpgsql security definer set search_path = pms, public, extensions as $$
declare u pms.users; f pms.login_failures; v_token text; v_key text := lower(btrim(coalesce(p_username, '')));
begin
  select * into f from pms.login_failures where username = v_key;
  if f.locked_until is not null and f.locked_until > now() then
    return jsonb_build_object('error', 'Too many attempts. Try again in a minute.', 'status', 429);
  end if;
  select * into u from pms.users where lower(username) = v_key and active and not deleted;
  if u.id is null or extensions.crypt(coalesce(p_password, ''), u.password_hash) <> u.password_hash then
    insert into pms.login_failures (username, failures) values (v_key, 1)
    on conflict (username) do update set failures = case when pms.login_failures.failures >= 4 then 0 else pms.login_failures.failures + 1 end,
      locked_until = case when pms.login_failures.failures >= 4 then now() + interval '1 minute' else null end;
    -- A raised error would roll back the counter, so return the failure instead.
    return jsonb_build_object('error', 'Wrong username or password', 'status', 401);
  end if;
  delete from pms.login_failures where username = v_key;
  delete from pms.sessions where expires_at < now();
  v_token := encode(extensions.gen_random_bytes(32), 'hex');
  insert into pms.sessions (token_hash, user_id, expires_at) values (encode(extensions.digest(v_token, 'sha256'), 'hex'), u.id, now() + interval '14 days');
  return jsonb_build_object('token', v_token, 'user', pms.user_json(u));
end $$;

create or replace function public.pms_logout(p_token text)
returns jsonb language sql security definer set search_path = pms, public, extensions as $$
  delete from pms.sessions where token_hash = encode(extensions.digest(coalesce(p_token, ''), 'sha256'), 'hex');
  select '{"ok":true}'::jsonb;
$$;

-- One entry point for everything else. p_today is the hotel's local date from the front-desk browser.
create or replace function public.pms_call(p_token text, p_action text, p_args jsonb default '{}', p_today date default null)
returns jsonb language plpgsql security definer set search_path = pms, public, extensions as $$
declare u pms.users; a jsonb := coalesce(p_args, '{}'); v_today date; res jsonb; mutating boolean;
begin
  select usr.* into u from pms.sessions s join pms.users usr on usr.id = s.user_id
   where s.token_hash = encode(extensions.digest(coalesce(p_token, ''), 'sha256'), 'hex') and s.expires_at > now() and usr.active and not usr.deleted;
  if u.id is null then perform pms.err(401, 'Please sign in'); end if;
  -- Trust the desk's local date only within a day of the server's date.
  v_today := case when p_today between (now() at time zone 'UTC')::date - 1 and (now() at time zone 'UTC')::date + 1 then p_today else (now() at time zone 'UTC')::date end;
  mutating := p_action in ('add_guest','edit_guest','check_in','check_out','cancel','move','room_action','user_create','user_update','user_delete','my_password');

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
    when 'check_in' then res := pms.a_check_in(u, (a->>'id')::bigint, v_today);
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
        'stays', (select coalesce(jsonb_agg(to_jsonb(s)), '[]') from pms.stays s),
        'history', (select coalesce(jsonb_agg(to_jsonb(h)), '[]') from pms.history h),
        'users', (select jsonb_agg(pms.user_json(x)) from pms.users x));
    else perform pms.err(404, 'Unknown action');
  end case;

  if mutating then perform pms.bump(); end if;
  return res;
end $$;

revoke all on function public.pms_login(text, text) from public;
revoke all on function public.pms_logout(text) from public;
revoke all on function public.pms_call(text, text, jsonb, date) from public;
grant execute on function public.pms_login(text, text) to anon, authenticated;
grant execute on function public.pms_logout(text) to anon, authenticated;
grant execute on function public.pms_call(text, text, jsonb, date) to anon, authenticated;

-- Pin search_path on every internal function.
do $$
declare f record;
begin
  for f in select p.oid::regprocedure as sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'pms' loop
    execute format('alter function %s set search_path = pms, public, extensions', f.sig);
  end loop;
end $$;

-- ===== v2: reservation amounts, unassigned reservations, payments =====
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

-- ===== v3: Booking.com import (booking_ref + pms.a_import, 'import' action in pms_call) =====
-- Applied as migration pms_08_booking_import; see supabase/migration_08_booking_import.sql
