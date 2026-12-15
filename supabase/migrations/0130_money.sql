-- Money module additions (additive only).
-- Items the owner chose to leave as "still unknown" in the cost reconciliation queue, so they stop
-- reappearing at the top. The cost itself stays unknown (NULL); this only remembers the decision to set it aside.
create table if not exists cost_review_skips (
  item_id uuid primary key references items(id) on delete cascade,
  skipped_by uuid,
  skipped_at timestamptz not null default now()
);

alter table cost_review_skips enable row level security;
drop policy if exists cost_review_skips_read on cost_review_skips;
drop policy if exists cost_review_skips_ins on cost_review_skips;
drop policy if exists cost_review_skips_upd on cost_review_skips;
drop policy if exists cost_review_skips_del on cost_review_skips;
create policy cost_review_skips_read on cost_review_skips for select to authenticated using (app.can_fin());
create policy cost_review_skips_ins on cost_review_skips for insert to authenticated with check (app.can_fin_write());
create policy cost_review_skips_upd on cost_review_skips for update to authenticated using (app.can_fin_write()) with check (app.can_fin_write());
create policy cost_review_skips_del on cost_review_skips for delete to authenticated using (app.can_fin_write());

grant select, insert, update, delete on cost_review_skips to authenticated;
revoke all on cost_review_skips from anon;
