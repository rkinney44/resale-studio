#!/usr/bin/env bash
# Starts a throwaway local Postgres that mimics the parts of Supabase the app relies on
# (the "authenticated"/"anon" roles and auth.uid()). For development and tests only.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DATA="${PGDATA_DIR:-/tmp/resale-pg}"
PORT="${PGPORT_LOCAL:-54329}"
BIN=/usr/lib/postgresql/16/bin
run() { if [ "$(id -u)" = 0 ]; then su postgres -c "$*"; else bash -c "$*"; fi; }
if [ ! -d "$DATA" ]; then
  mkdir -p "$DATA"; [ "$(id -u)" = 0 ] && chown postgres "$DATA"
  run "$BIN/initdb -D $DATA -A trust -U postgres >/dev/null"
fi
run "$BIN/pg_ctl -D $DATA -o '-p $PORT -k /tmp' -l $DATA/log status >/dev/null 2>&1" || run "$BIN/pg_ctl -D $DATA -o '-p $PORT -k /tmp' -l $DATA/log -w start >/dev/null"
DB="${1:-resale_dev}"
P="psql -h /tmp -p $PORT -U postgres -v ON_ERROR_STOP=1 -q"
$P -d postgres -c "drop database if exists $DB" -c "create database $DB"
$P -d "$DB" <<SQL
do \$\$ begin
  if not exists (select 1 from pg_roles where rolname='authenticated') then create role authenticated nologin; end if;
  if not exists (select 1 from pg_roles where rolname='anon') then create role anon nologin; end if;
end \$\$;
create schema if not exists auth;
create table if not exists auth.users (id uuid primary key default gen_random_uuid(), email text unique, encrypted_password text, created_at timestamptz default now());
SQL
for f in "$ROOT"/supabase/migrations/*.sql; do $P -d "$DB" -f "$f"; done
echo "postgres://postgres@127.0.0.1:$PORT/$DB"
