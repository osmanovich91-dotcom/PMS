-- No-shows: manual from 23:55 on the check-in date, automatic at 23:59 hotel time.
alter table pms.stays drop constraint if exists stays_status_check;
alter table pms.stays add constraint stays_status_check check (status in ('reserved','checked_in','checked_out','cancelled','no_show'));
alter table pms.stays drop constraint if exists stays_room_required;
alter table pms.stays add constraint stays_room_required check (room_id is not null or status in ('reserved','cancelled','no_show'));
alter table pms.stays add column if not exists no_show_at timestamptz;
alter table pms.stays add column if not exists no_show_by bigint references pms.users(id);
create index if not exists stays_no_show_by on pms.stays(no_show_by);
create index if not exists stays_status_checkin on pms.stays(status, check_in_date);
alter table pms.meta add column if not exists tz text not null default 'Africa/Cairo';

create or replace function pms.local_now() returns timestamp language sql stable set search_path = pms, public, extensions as
$$ select now() at time zone (select tz from pms.meta where id = 1) $$;

-- Marks every reservation still waiting at 23:59 (hotel time) on its check-in date. Returns how many.
create or replace function pms.mark_no_shows() returns int language plpgsql set search_path = pms, public, extensions as $$
declare s record; n int := 0;
begin
  for s in
    update pms.stays set status = 'no_show', no_show_at = now(), no_show_by = null
     where status = 'reserved' and (check_in_date + time '23:59') <= pms.local_now()
    returning id, room_id, guest_name, check_in_date
  loop
    insert into pms.history (room_id, stay_id, user_id, action, details)
    values (s.room_id, s.id, null, 'no_show', format('%s did not arrive on %s. Marked as no-show automatically.', s.guest_name, s.check_in_date));
    n := n + 1;
  end loop;
  if n > 0 then perform pms.bump(); end if;
  return n;
end $$;

create or replace function pms.a_no_show(u pms.users, p_id bigint) returns jsonb language plpgsql set search_path = pms, public, extensions as $$
declare s pms.stays;
begin
  perform pms.require(u, 'checkin');
  s := pms.stay(p_id);
  if s.status <> 'reserved' then perform pms.err(409, 'This guest is not waiting to check in'); end if;
  if pms.local_now() < s.check_in_date + time '23:55' then
    perform pms.err(400, 'No show can be marked from 23:55 on the check-in date'); end if;
  update pms.stays set status = 'no_show', no_show_at = now(), no_show_by = u.id where id = s.id returning * into s;
  perform pms.log(u, s.room_id, s.id, 'no_show', format('%s marked as no-show (expected %s)', s.guest_name, s.check_in_date));
  return pms.stay_json(s);
end $$;

-- Put a no-show back on today's check-in list (e.g. the guest arrived late).
create or replace function pms.a_restore_no_show(u pms.users, p_id bigint) returns jsonb language plpgsql set search_path = pms, public, extensions as $$
declare s pms.stays; v_today date := pms.local_now()::date; c pms.stays;
begin
  perform pms.require(u, 'edit_guests');
  s := pms.stay(p_id);
  if s.status <> 'no_show' then perform pms.err(409, 'This reservation is not a no-show'); end if;
  if s.check_out_date <= v_today then perform pms.err(400, 'The stay dates have passed. Add the guest again with new dates.'); end if;
  if s.room_id is not null then
    c := pms.clash(s.room_id, s.id, v_today, s.check_out_date);
    if c.id is not null then update pms.stays set room_id = null where id = s.id; end if;
  end if;
  update pms.stays set status = 'reserved', check_in_date = greatest(check_in_date, v_today), no_show_at = null, no_show_by = null
   where id = s.id returning * into s;
  perform pms.log(u, s.room_id, s.id, 'restore', format('%s moved back to the check-in list for %s', s.guest_name, s.check_in_date));
  return pms.stay_json(s);
end $$;

create or replace function pms.a_no_shows(p_from date, p_to date) returns jsonb language sql stable set search_path = pms, public, extensions as $$
  select jsonb_build_object('from', p_from, 'to', p_to, 'items', coalesce((
    select jsonb_agg(pms.stay_json(s) || jsonb_build_object('room_number', r.number, 'room_type', r.room_type,
        'no_show_at', pms.ts(s.no_show_at), 'no_show_by_name', u.full_name)
      order by s.check_in_date desc, s.guest_name)
    from pms.stays s left join pms.rooms r on r.id = s.room_id left join pms.users u on u.id = s.no_show_by
    where s.status = 'no_show' and s.check_in_date between p_from and p_to), '[]'))
$$;

create extension if not exists pg_cron;
select cron.unschedule(jobid) from cron.job where jobname = 'pms-no-shows';
select cron.schedule('pms-no-shows', '* * * * *', 'select pms.mark_no_shows()');
