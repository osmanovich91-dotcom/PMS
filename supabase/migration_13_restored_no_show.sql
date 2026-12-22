-- Restored no-shows can be marked as no-show again at any time.
alter table pms.stays add column if not exists restored boolean not null default false;
-- pms.a_no_show: allowed when s.restored, or from check_in_date + 23:55 (hotel time).
-- pms.a_restore_no_show: sets restored = true. (Full bodies as applied in pms_13_restored_no_show.)
