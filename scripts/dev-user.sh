#!/usr/bin/env bash
# Creates (or updates) a local development sign-in and puts it on the team.
#   scripts/dev-user.sh email password [database] [role]
# Signing in no longer makes anyone an owner, so this script does it explicitly:
#   - with no role given: the person becomes the owner if the database has no active owner yet (through
#     app.provision_owner, the same function the real provisioning script uses); otherwise only the sign-in is made.
#   - with a role (owner, partner, inventory_assistant, photographer, fulfillment_assistant, accountant): that role.
# Local databases made by scripts/localdb.sh only. Never used against Supabase.
set -euo pipefail
EMAIL="$1"; PASS="$2"; DB="${3:-resale_dev}"; ROLE="${4:-}"
if [ -n "${PGHOST:-}" ]; then P="psql -v ON_ERROR_STOP=1 -q"; else P="psql -h /tmp -p ${PGPORT_LOCAL:-54329} -U postgres -v ON_ERROR_STOP=1 -q"; fi
$P -d "$DB" -v email="$EMAIL" -v pass="$PASS" -v role="$ROLE" <<'SQL'
insert into auth.users (email, encrypted_password) values (lower(:'email'), crypt(:'pass', gen_salt('bf')))
  on conflict (email) do update set encrypted_password = excluded.encrypted_password, banned_until = null;
select set_config('dev.email', lower(:'email'), false), set_config('dev.role', :'role', false) \gset _
do $$
declare uid uuid := (select id from auth.users where email = current_setting('dev.email'));
        r text := current_setting('dev.role');
begin
  if r = '' and not exists (select 1 from profiles where role = 'owner' and active) then
    perform app.provision_owner(uid, current_setting('dev.email'), '');
    raise notice 'made the owner (no owner existed)';
  elsif r <> '' then
    insert into profiles (user_id, email, display_name, role, can_view_financials, active)
    values (uid, current_setting('dev.email'), split_part(current_setting('dev.email'), '@', 1), r, r in ('owner', 'accountant'), true)
    on conflict (user_id) do update set role = excluded.role, can_view_financials = excluded.can_view_financials, active = true;
    raise notice 'on the team as %', r;
  else
    raise notice 'sign-in created; not added to the team (an owner already exists). Pass a role as the 4th argument to add them.';
  end if;
end $$;
SQL
