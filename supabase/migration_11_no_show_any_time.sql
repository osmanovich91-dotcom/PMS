-- Staff may mark a no-show at any time from the check-in date (was: from 23:55). Automatic no-show at 23:59 is unchanged.
create or replace function pms.a_no_show(u pms.users, p_id bigint) returns jsonb language plpgsql set search_path = pms, public, extensions as $$
declare s pms.stays;
begin
  perform pms.require(u, 'checkin');
  s := pms.stay(p_id);
  if s.status <> 'reserved' then perform pms.err(409, 'This guest is not waiting to check in'); end if;
  if pms.local_now()::date < s.check_in_date then
    perform pms.err(400, 'No show can be marked from the check-in date'); end if;
  update pms.stays set status = 'no_show', no_show_at = now(), no_show_by = u.id where id = s.id returning * into s;
  perform pms.log(u, s.room_id, s.id, 'no_show', format('%s marked as no-show (expected %s)', s.guest_name, s.check_in_date));
  return pms.stay_json(s);
end $$;
