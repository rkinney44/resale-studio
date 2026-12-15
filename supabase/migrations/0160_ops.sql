-- Ops module (home, work sessions, aging, planning, notifications). Additive only.
-- Tasks can carry a small structured payload, used for price-change proposals that wait for the owner's approval
-- (the old and new price live here so nothing has to be parsed back out of display text).
alter table tasks add column if not exists data jsonb;
