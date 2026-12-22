-- Rooms renamed in place (ids unchanged, so stays and history stay linked): ids 1–18 -> '1'..'18', 19 -> 'Superior Suite', 20 -> 'Family Suite' (type Suite).
-- pms.a_board and pms.a_arrivals now sort rooms by id instead of the room number text.
update pms.rooms set number = case when id <= 18 then id::text when id = 19 then 'Superior Suite' else 'Family Suite' end,
  room_type = case when id >= 19 then 'Suite' else room_type end where id between 1 and 20;
