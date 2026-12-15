#!/usr/bin/env bash
# A throwaway local database that mimics the parts of Supabase the app relies on (the "authenticated"/"anon" roles
# and an auth.users table), with every migration applied through scripts/migrate.mjs. Development and tests only.
#
#   scripts/localdb.sh [database-name]        default name: resale_dev. The database is dropped and recreated.
#   scripts/localdb.sh --drop name [name...]  drop databases (used by the test harness when a test file ends).
#
# Two ways to get a server:
#   1. Default: starts (once) its own Postgres 16 under /tmp/resale-pg on port 54329, reached over the /tmp socket.
#   2. Already-running server: set PGHOST (and optionally PGPORT, PGUSER, PGPASSWORD). Nothing is started or stopped.
#      This is what CI uses with its Postgres service container.
# The last line printed is the connection string for the new database.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DROP=""
if [ "${1:-}" = "--drop" ]; then DROP=yes; shift; [ $# -gt 0 ] || { echo "--drop needs at least one database name" >&2; exit 2; }; fi
DB="${1:-resale_dev}"
for n in "$DB" "$@"; do
  case "$n" in *[!a-zA-Z0-9_]*|"") echo "database name may only contain letters, numbers and _" >&2; exit 2;; esac
done

if [ -n "${PGHOST:-}" ]; then
  # an existing server, described by the standard libpq variables
  export PGHOST PGPORT="${PGPORT:-5432}" PGUSER="${PGUSER:-postgres}"
  if [ -n "${PGPASSWORD:-}" ]; then export PGPASSWORD; AUTH="$PGUSER:$PGPASSWORD"; else AUTH="$PGUSER"; fi
  case "$PGHOST" in
    /*) URL="postgres://$AUTH@localhost:$PGPORT/$DB?host=$PGHOST" ;;
    *)  URL="postgres://$AUTH@$PGHOST:$PGPORT/$DB" ;;
  esac
  P="psql -v ON_ERROR_STOP=1 -q"
else
  DATA="${PGDATA_DIR:-/tmp/resale-pg}"
  PORT="${PGPORT_LOCAL:-54329}"
  BIN="${PGBIN:-/usr/lib/postgresql/16/bin}"
  run() { if [ "$(id -u)" = 0 ]; then su postgres -c "$*"; else bash -c "$*"; fi; }
  if [ ! -d "$DATA" ]; then
    mkdir -p "$DATA"; [ "$(id -u)" = 0 ] && chown postgres "$DATA"
    run "$BIN/initdb -D $DATA -A trust -U postgres >/dev/null"
  fi
  run "$BIN/pg_ctl -D $DATA -o '-p $PORT -k /tmp' -l $DATA/log status >/dev/null 2>&1" || run "$BIN/pg_ctl -D $DATA -o '-p $PORT -k /tmp' -l $DATA/log -w start >/dev/null"
  P="psql -h /tmp -p $PORT -U postgres -v ON_ERROR_STOP=1 -q"
  URL="postgres://postgres@127.0.0.1:$PORT/$DB"
fi

if [ -n "$DROP" ]; then
  for n in "$@"; do $P -d postgres -c "drop database if exists $n with (force)"; done
  exit 0
fi

# Test files run in parallel and each one builds its own database. Postgres refuses "create database" for a moment
# while another one is being copied from the same template, so try a few times before giving up.
created=""
for attempt in 1 2 3 4 5 6; do
  if $P -d postgres -c "drop database if exists $DB" -c "create database $DB" 2>/tmp/localdb-$DB.err; then created=yes; break; fi
  sleep "0.$((RANDOM % 9 + 1))"
done
if [ -z "$created" ]; then cat "/tmp/localdb-$DB.err" >&2; exit 1; fi
rm -f "/tmp/localdb-$DB.err"
$P -d "$DB" -f "$ROOT/scripts/sql/local-auth-stub.sql"
# stdout must end with the connection string only (tests read the last line), so the migration report goes to stderr
DATABASE_URL="$URL" node "$ROOT/scripts/migrate.mjs" --quiet 1>&2
echo "$URL"
