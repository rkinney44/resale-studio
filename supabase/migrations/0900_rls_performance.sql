-- Performance: evaluate the "who is asking" checks once per query instead of once per row.
-- Wrapping a stable function call in (select ...) lets Postgres compute it a single time (an initplan).
-- Runs last so it also covers policies added by later module migrations. Safe to run repeatedly.
do $$
declare p record; q text; c text;
begin
  for p in select schemaname, tablename, policyname, qual, with_check from pg_policies where schemaname = 'public' loop
    q := p.qual; c := p.with_check;
    if q is not null and q !~ 'SELECT app\.' then
      q := regexp_replace(q, '(app\.[a-z_]+\([^()]*\))', '(select \1)', 'g');
      execute format('alter policy %I on %I.%I using (%s)', p.policyname, p.schemaname, p.tablename, q);
    end if;
    if c is not null and c !~ 'SELECT app\.' then
      c := regexp_replace(c, '(app\.[a-z_]+\([^()]*\))', '(select \1)', 'g');
      execute format('alter policy %I on %I.%I with check (%s)', p.policyname, p.schemaname, p.tablename, c);
    end if;
  end loop;
end $$;
