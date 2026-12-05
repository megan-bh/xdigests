#!/usr/bin/env bash
# End-to-end categorization + eviction test against a REAL Postgres + PostgREST.
#
#   scripts/category-db-e2e.sh
#
# Spins up a throwaway Postgres cluster and the real PostgREST binary, loads the
# production-shaped schema (tests/fixtures/category-db-e2e-schema.sql) plus
# supabase/archive/20261110000000_category_source.sql verbatim, runs
# tests/integration/category-source-db-e2e.test.ts against it, and tears
# everything down. Only the LLM call is mocked; every query the app builds goes
# through supabase-js -> PostgREST -> Postgres with RLS enforced.
#
# Never touches any other Postgres: the cluster lives under $CATEGORY_DB_E2E_DIR
# (default $TMPDIR/xdigests-category-db-e2e), listens on 127.0.0.1 only, and
# the script refuses to start if either port is already taken.
#
# Env overrides:
#   CATEGORY_DB_E2E_DIR        work dir (cluster, logs, PostgREST download cache)
#   CATEGORY_DB_E2E_PG_PORT    Postgres port   (default 55432)
#   CATEGORY_DB_E2E_REST_PORT  PostgREST port  (default 55433)
#   PG_BIN                     dir with initdb/pg_ctl/psql (default Homebrew postgresql@16)
#   POSTGREST_BIN              use this PostgREST binary instead of downloading
#   CATEGORY_DB_E2E_KEEP=1     leave the stack running after the test (debugging)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORK="${CATEGORY_DB_E2E_DIR:-${TMPDIR:-/tmp}/xdigests-category-db-e2e}"
WORK="${WORK%/}"
PG_BIN="${PG_BIN:-/opt/homebrew/opt/postgresql@16/bin}"
PG_PORT="${CATEGORY_DB_E2E_PG_PORT:-55432}"
REST_PORT="${CATEGORY_DB_E2E_REST_PORT:-55433}"
DB_NAME="xdigests_e2e"

# Production runs PostgREST v14.1 (supabase/.temp/rest-version). The digest is
# the sha256 GitHub publishes for the release asset.
POSTGREST_VERSION="v14.1"
POSTGREST_ASSET="postgrest-${POSTGREST_VERSION}-macos-aarch64.tar.xz"
POSTGREST_SHA256="23895fb042cd7fe842df832f4347116915a90b4b8ba65181370a0932578c0ddf"

DATA="$WORK/data"
LOGS="$WORK/logs"
PGRST_PID=""

log() { printf '[category-db-e2e] %s\n' "$*"; }
die() { printf '[category-db-e2e] ERROR: %s\n' "$*" >&2; exit 1; }

port_busy() { lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1; }

teardown() {
  local code=$?
  if [[ "${CATEGORY_DB_E2E_KEEP:-}" == "1" ]]; then
    log "KEEP=1: leaving PostgREST (pid ${PGRST_PID:-?}) and Postgres ($DATA) running"
    exit "$code"
  fi
  if [[ -n "$PGRST_PID" ]] && kill -0 "$PGRST_PID" 2>/dev/null; then
    kill "$PGRST_PID" 2>/dev/null || true
    wait "$PGRST_PID" 2>/dev/null || true
  fi
  if [[ -f "$DATA/postmaster.pid" ]]; then
    "$PG_BIN/pg_ctl" -D "$DATA" -m fast -w stop >/dev/null 2>&1 || true
  fi
  rm -rf "$DATA" "$WORK/postgrest.conf"
  exit "$code"
}

# ------------------------------------------------------------------ checks ---
[[ -x "$PG_BIN/initdb" && -x "$PG_BIN/pg_ctl" && -x "$PG_BIN/psql" ]] \
  || die "Postgres binaries not found in $PG_BIN (set PG_BIN)"
port_busy "$PG_PORT" && die "port $PG_PORT already in use (set CATEGORY_DB_E2E_PG_PORT)"
port_busy "$REST_PORT" && die "port $REST_PORT already in use (set CATEGORY_DB_E2E_REST_PORT)"
[[ -e "$DATA" ]] && die "$DATA already exists — a previous run is still up? (stop it, or remove the dir)"

mkdir -p "$WORK" "$LOGS"
trap teardown EXIT INT TERM

# ------------------------------------------------------------- PostgREST ----
if [[ -z "${POSTGREST_BIN:-}" ]]; then
  [[ "$(uname -s)-$(uname -m)" == "Darwin-arm64" ]] \
    || die "pinned PostgREST asset is macOS arm64; set POSTGREST_BIN on this platform"
  POSTGREST_BIN="$WORK/bin/$POSTGREST_VERSION/postgrest"
  if [[ ! -x "$POSTGREST_BIN" ]]; then
    log "downloading PostgREST $POSTGREST_VERSION"
    dl="$WORK/download-$POSTGREST_VERSION"
    rm -rf "$dl" && mkdir -p "$dl"
    curl -fsSL -o "$dl/$POSTGREST_ASSET" \
      "https://github.com/PostgREST/postgrest/releases/download/$POSTGREST_VERSION/$POSTGREST_ASSET"
    actual="$(shasum -a 256 "$dl/$POSTGREST_ASSET" | awk '{print $1}')"
    [[ "$actual" == "$POSTGREST_SHA256" ]] || die "checksum mismatch for $POSTGREST_ASSET: $actual"
    mkdir -p "$(dirname "$POSTGREST_BIN")"
    tar -xJf "$dl/$POSTGREST_ASSET" -C "$(dirname "$POSTGREST_BIN")" postgrest
    rm -rf "$dl"
  fi
fi
# The macOS build links Homebrew's libpq; fall back to the server's libdir.
export DYLD_FALLBACK_LIBRARY_PATH="$("$PG_BIN/pg_config" --libdir 2>/dev/null || true):/opt/homebrew/opt/libpq/lib${DYLD_FALLBACK_LIBRARY_PATH:+:$DYLD_FALLBACK_LIBRARY_PATH}"
log "$("$POSTGREST_BIN" --version 2>&1 | head -1), $("$PG_BIN/postgres" --version)"

# -------------------------------------------------------------- Postgres ----
log "initdb $DATA (port $PG_PORT)"
"$PG_BIN/initdb" -D "$DATA" -U postgres --auth=trust -E UTF8 --locale=C --no-sync >"$LOGS/initdb.log" 2>&1 \
  || { cat "$LOGS/initdb.log" >&2; die "initdb failed"; }
# TCP on loopback only; no unix socket (long tmp paths overflow sun_path).
"$PG_BIN/pg_ctl" -D "$DATA" -w -l "$LOGS/postgres.log" \
  -o "-p $PG_PORT -c listen_addresses=127.0.0.1 -c unix_socket_directories= -c fsync=off" start >/dev/null \
  || { tail -20 "$LOGS/postgres.log" >&2; die "postgres failed to start"; }

PSQL=("$PG_BIN/psql" -X -q -v ON_ERROR_STOP=1 -h 127.0.0.1 -p "$PG_PORT" -U postgres)
"${PSQL[@]}" -d postgres -c "CREATE DATABASE $DB_NAME"
log "loading production-shaped schema + migration 20261110000000_category_source.sql"
"${PSQL[@]}" -d "$DB_NAME" -f "$ROOT/tests/fixtures/category-db-e2e-schema.sql"
"${PSQL[@]}" -d "$DB_NAME" -f "$ROOT/supabase/archive/20261110000000_category_source.sql"

# ------------------------------------------------------------ PostgREST ----
JWT_SECRET="$(openssl rand -hex 32)"
cat >"$WORK/postgrest.conf" <<EOF
db-uri = "postgres://authenticator@127.0.0.1:$PG_PORT/$DB_NAME"
db-schemas = "public"
db-extra-search-path = "public, extensions"
db-anon-role = "anon"
db-pool = 10
jwt-secret = "$JWT_SECRET"
server-host = "127.0.0.1"
server-port = $REST_PORT
log-level = "warn"
EOF
"$POSTGREST_BIN" "$WORK/postgrest.conf" >"$LOGS/postgrest.log" 2>&1 &
PGRST_PID=$!
for _ in $(seq 1 100); do
  curl -fsS -o /dev/null "http://127.0.0.1:$REST_PORT/" 2>/dev/null && break
  kill -0 "$PGRST_PID" 2>/dev/null || { cat "$LOGS/postgrest.log" >&2; die "PostgREST exited"; }
  sleep 0.1
done
curl -fsS -o /dev/null "http://127.0.0.1:$REST_PORT/" || { cat "$LOGS/postgrest.log" >&2; die "PostgREST not ready"; }
log "PostgREST up on :$REST_PORT (pid $PGRST_PID)"

# ------------------------------------------------------------------ test ----
cd "$ROOT"
set +e
CATEGORY_DB_E2E_URL="http://127.0.0.1:$REST_PORT" \
CATEGORY_DB_E2E_JWT_SECRET="$JWT_SECRET" \
CATEGORY_DB_E2E_PG="postgres://postgres@127.0.0.1:$PG_PORT/$DB_NAME" \
CATEGORY_DB_E2E_PSQL="$PG_BIN/psql" \
  npx vitest run tests/integration/category-source-db-e2e.test.ts "$@"
status=$?
set -e
if [[ $status -ne 0 ]]; then
  log "test failed (exit $status); PostgREST log tail:"
  tail -20 "$LOGS/postgrest.log" >&2 || true
fi
exit $status
