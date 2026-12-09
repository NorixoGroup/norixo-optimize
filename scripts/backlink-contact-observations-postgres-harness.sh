#!/usr/bin/env bash
set -euo pipefail
umask 077
unset DATABASE_URL LOCAL_DB_URL PGHOST PGHOSTADDR PGSERVICE PGSERVICEFILE PGDATABASE PGUSER PGPORT PGPASSWORD PGPASSFILE PGOPTIONS PGSSLMODE
PG_BIN=/usr/local/opt/postgresql@16/bin
ROOT=$(cd "$(dirname "$0")/.." && pwd -P)
TASK_DIR=$(mktemp -d /private/tmp/norixo-observation-test.XXXXXXXX)
mkdir "$TASK_DIR/socket"
cleanup() { "$PG_BIN/pg_ctl" -D "$TASK_DIR/data" -m fast -w stop >/dev/null 2>&1 || true; }
trap cleanup EXIT
"$PG_BIN/initdb" -D "$TASK_DIR/data" --auth=trust --no-instructions >/dev/null
"$PG_BIN/pg_ctl" -D "$TASK_DIR/data" -l "$TASK_DIR/server.log" -o "-p 55432 -k $TASK_DIR/socket -c listen_addresses=''" -w start >/dev/null
PSQL=("$PG_BIN/psql" -X -q -v ON_ERROR_STOP=1 -h "$TASK_DIR/socket" -p 55432 -d postgres)
DATA=$("${PSQL[@]}" -Atc 'show data_directory')
PORT=$("${PSQL[@]}" -Atc 'show port')
LISTEN=$("${PSQL[@]}" -Atc 'show listen_addresses')
[[ "$DATA" = "$TASK_DIR/data" && "$PORT" = 55432 && -z "$LISTEN" ]] || { echo 'FAIL target isolation'; exit 1; }
echo "PASS target isolation data_directory=$DATA port=$PORT listen_addresses=empty"
"${PSQL[@]}" <<'SQL'
create role anon nologin; create role authenticated login; create role service_role login;
create role norixo_contact_observation_producer login nosuperuser nobypassrls;
create table public.workspaces(id uuid primary key);
create table public.backlink_domains(id uuid primary key,workspace_id uuid not null,hostname text not null);
create table public.backlink_opportunities(id uuid primary key,workspace_id uuid not null,domain_id uuid not null);
create table public.backlink_contacts(id uuid primary key,workspace_id uuid not null,domain_id uuid not null,email_normalized text);
create table public.automation_tasks(id uuid primary key,workspace_id uuid not null,system text,task_kind text,status text,input jsonb,claimed_at timestamptz,lease_expires_at timestamptz);
insert into workspaces values ('00000000-0000-4000-8000-000000000001'),('00000000-0000-4000-8000-000000000002');
insert into backlink_domains values ('10000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000001','example.test');
insert into backlink_opportunities values ('20000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000001'),('20000000-0000-4000-8000-000000000002','00000000-0000-4000-8000-000000000002','10000000-0000-4000-8000-000000000001');
insert into backlink_contacts values ('30000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000001','editor@example.test'),('30000000-0000-4000-8000-000000000002','00000000-0000-4000-8000-000000000002','10000000-0000-4000-8000-000000000001','editor@example.test');
insert into automation_tasks values ('40000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000001','backlinks','backlinks.contact_resolution','running','{"domainId":"10000000-0000-4000-8000-000000000001","opportunityId":"20000000-0000-4000-8000-000000000001"}',clock_timestamp()-interval '1 minute',clock_timestamp()+interval '5 minutes');
SQL
"${PSQL[@]}" -f "$ROOT/supabase/migrations/20261202090000_add_backlink_contact_observations.sql"
"${PSQL[@]}" -f "$ROOT/supabase/migrations/20261202200000_add_backlink_contact_observation_context.sql"
TEST_PG_SOCKET="$TASK_DIR/socket" TEST_PG_PORT=55432 node --import "$ROOT/node_modules/tsx/dist/loader.mjs" "$ROOT/scripts/backlink-contact-selection-persisted-integration.test.ts"
producer=("${PSQL[@]}" -U norixo_contact_observation_producer)
call="select public.record_backlink_contact_observation('00000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000001','30000000-0000-4000-8000-000000000001','40000000-0000-4000-8000-000000000001','https://example.test/contact','mailto','{\"value\":\"editor@example.test\"}',date_trunc('minute',clock_timestamp()));"
# Use a timestamp fixed once for replay; it is within the source task's claim.
timestamp=$("${PSQL[@]}" -Atc "select clock_timestamp()")
call=${call/"date_trunc('minute',clock_timestamp())"/"'$timestamp'::timestamptz"}
a=$("${producer[@]}" -Atc "$call")
b=$("${producer[@]}" -Atc "$call")
[[ -n "$a" && "$a" = "$b" ]] || { echo 'FAIL replay'; exit 1; }
echo 'PASS authorized creation and idempotent replay'
expect_fail() { if "$@" >"$TASK_DIR/failure.log" 2>&1; then echo 'FAIL unexpected success'; exit 1; fi; }
expect_fail "${PSQL[@]}" -U authenticated -c "$call"
expect_fail "${PSQL[@]}" -U service_role -c "$call"
"${PSQL[@]}" -c 'grant execute on function public.record_backlink_contact_observation(uuid,uuid,uuid,uuid,uuid,text,text,jsonb,timestamptz) to authenticated'
expect_fail "${PSQL[@]}" -U authenticated -c "$call"
expect_fail "${PSQL[@]}" -c 'update public.backlink_contact_observations set producer = $$forged$$'
expect_fail "${PSQL[@]}" -U authenticated -c 'select * from public.backlink_contact_observations'
expect_fail "${producer[@]}" -c "${call/30000000-0000-4000-8000-000000000001/30000000-0000-4000-8000-000000000002}"
expect_fail "${producer[@]}" -c "${call/20000000-0000-4000-8000-000000000001/20000000-0000-4000-8000-000000000002}"
expect_fail "${producer[@]}" -c "${call/40000000-0000-4000-8000-000000000001/40000000-0000-4000-8000-000000000002}"
expect_fail "${producer[@]}" -c "${call/\'$timestamp\'::timestamptz/clock_timestamp()+interval '1 day'}"
expect_fail "${producer[@]}" -c "${call/https:\/\/example.test\/contact/https:\/\/evil.test\/contact}"
echo 'PASS unauthorized access, producer spoof, immutability, scope, task, future time and origin'
echo 'ALL CONTACT OBSERVATION CHECKS PASSED'
