#!/usr/bin/env bash
# LOCAL ONLY. Drops and recreates the local database, applies the Supabase stub and all
# migrations in order. With --seed also loads made-up demo data (scripts/seed-demo.sql).
# Never point this at a real Supabase project.
set -euo pipefail

DB="${BUSNA_DB:-busna_schools}"
HOST="${PGHOST:-127.0.0.1}"
PORT="${PGPORT:-5432}"
USER_NAME="${PGUSER:-postgres}"

case "$HOST" in
  127.0.0.1|localhost|::1) ;;
  *) echo "Refusing: db-reset only runs against a local Postgres (got host '$HOST')." >&2; exit 1 ;;
esac

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export PGOPTIONS="${PGOPTIONS:-} -c client_min_messages=warning"
PSQL=(psql -X -q -v ON_ERROR_STOP=1 -h "$HOST" -p "$PORT" -U "$USER_NAME")

echo "Resetting local database '$DB' on $HOST:$PORT"
"${PSQL[@]}" -d postgres -c "drop database if exists \"$DB\" with (force);"
"${PSQL[@]}" -d postgres -c "create database \"$DB\";"

echo "  stub   supabase/local/00_supabase_stub.sql"
"${PSQL[@]}" -d "$DB" -f "$ROOT/supabase/local/00_supabase_stub.sql"

for f in "$ROOT"/supabase/migrations/*.sql; do
  echo "  apply  supabase/migrations/$(basename "$f")"
  "${PSQL[@]}" -d "$DB" --single-transaction -f "$f"
done

if [[ "${1:-}" == "--seed" ]]; then
  echo "  seed   scripts/seed-demo.sql"
  "${PSQL[@]}" -d "$DB" --single-transaction -f "$ROOT/scripts/seed-demo.sql"
fi
echo "Done."
