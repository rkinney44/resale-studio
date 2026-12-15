-- Live show planning: the price the owner hopes an item reaches in a show (separate from its starting bid).
-- Additive only. show_items already has row level security and grants from 0002.
alter table show_items add column if not exists planned_price_cents bigint check (planned_price_cents >= 0);
