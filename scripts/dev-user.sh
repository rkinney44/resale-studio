#!/usr/bin/env bash
# Creates a local development sign-in. Usage: scripts/dev-user.sh email password [db]
set -euo pipefail
psql -h /tmp -p "${PGPORT_LOCAL:-54329}" -U postgres -d "${3:-resale_dev}" -q -v ON_ERROR_STOP=1 \
  -c "insert into auth.users(email, encrypted_password) values ('$1', crypt('$2', gen_salt('bf'))) on conflict (email) do update set encrypted_password = excluded.encrypted_password"
