#!/usr/bin/env bash
# Fresh seeded dev database for the e2e scripts, plus an empty one for the first-run check in flow3.
#   e2e/reseed.sh      then start: PORT=3111 npx next start   and (for flow3 A) the empty-studio server:
#   DATABASE_URL=postgres://postgres@127.0.0.1:54329/resale_empty LOCAL_STORAGE_DIR=/tmp/resale-storage-empty PORT=3112 npx next start
set -euo pipefail
cd "$(dirname "$0")/.."
npm run -s db:local >/dev/null
./scripts/dev-user.sh owner@example.test devpass >/dev/null
./scripts/dev-user.sh inv@example.test devpass resale_dev inventory_assistant >/dev/null
rm -rf "${LOCAL_STORAGE_DIR:-/tmp/resale-storage}"/photos
npx tsx e2e/seed.ts >/dev/null
npx tsx --conditions=react-server e2e/inbox-seed.ts >/dev/null
scripts/localdb.sh resale_empty >/dev/null
./scripts/dev-user.sh owner@example.test devpass resale_empty >/dev/null
rm -rf /tmp/resale-storage-empty
echo "reseeded: resale_dev (ids in e2e/.seed.json) and resale_empty"
