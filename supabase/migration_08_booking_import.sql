alter table pms.stays add column if not exists booking_ref text;
create unique index if not exists stays_booking_ref on pms.stays (booking_ref) where booking_ref is not null;

-- rows: [{ref, guestName, checkInDate, checkOutDate, amountUsd, phone, notes}]
create or replace function pms.a_import(u pms.users, p_rows jsonb) returns jsonb language plpgsql set search_path = pms, public, extensions as $$
declare e jsonb; v_ref text; v_name text; v_in date; v_out date; v_amt numeric; added int := 0; skipped jsonb := '[]'; s pms.stays;
begin
  perform pms.require(u, 'checkin');
  if jsonb_typeof(p_rows) is distinct from 'array' then perform pms.err(400, 'Nothing to import'); end if;
  if jsonb_array_length(p_rows) > 500 then perform pms.err(400, 'Too many rows (500 max per import)'); end if;
  for e in select * from jsonb_array_elements(p_rows) loop
    v_ref := nullif(left(btrim(coalesce(e->>'ref','')), 40), '');
    v_name := left(btrim(coalesce(e->>'guestName','')), 100);
    begin
      v_in := (e->>'checkInDate')::date; v_out := (e->>'checkOutDate')::date;
    exception when others then
      skipped := skipped || jsonb_build_object('ref', v_ref, 'guest', v_name, 'reason', 'Dates not readable'); continue;
    end;
    if length(v_name) < 2 then skipped := skipped || jsonb_build_object('ref', v_ref, 'guest', v_name, 'reason', 'No guest name'); continue; end if;
    if v_in is null or v_out is null or v_out <= v_in then skipped := skipped || jsonb_build_object('ref', v_ref, 'guest', v_name, 'reason', 'Check-out is not after check-in'); continue; end if;
    if v_ref is not null and exists (select 1 from pms.stays where booking_ref = v_ref) then
      skipped := skipped || jsonb_build_object('ref', v_ref, 'guest', v_name, 'reason', 'Already imported'); continue; end if;
    if v_ref is null and exists (select 1 from pms.stays where lower(guest_name) = lower(v_name) and check_in_date = v_in and status <> 'cancelled') then
      skipped := skipped || jsonb_build_object('ref', v_ref, 'guest', v_name, 'reason', 'Already on the list'); continue; end if;
    begin v_amt := greatest(round(coalesce(nullif(e->>'amountUsd','')::numeric, 0), 2), 0);
    exception when others then v_amt := 0; end;
    insert into pms.stays (room_id, guest_name, phone, notes, check_in_date, check_out_date, check_out_time, status, created_by, amount_usd, booking_ref)
    values (null, v_name, left(btrim(coalesce(e->>'phone','')), 40), left(btrim(coalesce(e->>'notes','')), 500), v_in, v_out, '12:00', 'reserved', u.id, least(v_amt, 10000000), v_ref)
    returning * into s;
    perform pms.log(u, null, s.id, 'reservation', format('Imported from Booking.com%s: %s, %s to %s', case when v_ref is null then '' else ' #' || v_ref end, v_name, v_in, v_out)
      || case when v_amt > 0 then format(', total %s USD', to_char(v_amt, 'FM999999990.00')) else '' end);
    added := added + 1;
  end loop;
  return jsonb_build_object('added', added, 'skipped', skipped);
end $$;
-- public.pms_call gains: when 'import' then res := pms.a_import(u, a->'rows');  (and 'import' in the mutating list)
