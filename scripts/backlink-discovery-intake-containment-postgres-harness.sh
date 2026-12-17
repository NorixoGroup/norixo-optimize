#!/usr/bin/env bash
# DISCOVERY-SECURITY-HOTFIX-01 R3 qualification: containment migration, on a DISPOSABLE local PostgreSQL (private socket, no TCP) with synthetic data.
# Replays ALL repository migrations on the repository bootstrap schema. Never reads .env, never uses a connection URL.  PG_BIN selects the version.
set -euo pipefail
umask 077
unset DATABASE_URL LOCAL_DB_URL PGHOST PGHOSTADDR PGSERVICE PGSERVICEFILE PGDATABASE PGUSER PGPORT PGPASSWORD PGPASSFILE PGOPTIONS PGSSLMODE
export LC_ALL="${HARNESS_LOCALE:-en_US.UTF-8}"
ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)
PG_BIN=${PG_BIN:-/usr/local/opt/postgresql@16/bin}
MIG="$ROOT/supabase/migrations"
TARGET_MIG="$MIG/20261214210000_contain_backlink_discovery_intake_execute.sql"
ASSERT="$ROOT/scripts/backlink-discovery-intake-containment-assert.sql"
STATIC="$ROOT/scripts/backlink-discovery-intake-containment-smoke.mjs"
FN="public.record_backlink_discovery_intake_application(uuid,uuid,text,uuid,uuid)"
# Migrations that cannot replay from the repository alone, unrelated to Discovery. Each is tolerated ONLY with its known first error:
#   20260318120000  a policy uses a column "created_by" that the bootstrap tables do not have
#   20260422120100 / 20260424120000  the base table public.billing_payments is created outside the repository
#   20261028160000  deliberate guard: refuses without a provisioned private admin who is a workspace member
# The replay is therefore NOT a complete reconstruction.
KNOWN_GAP_REASON() {
  case "$1" in
    20260318120000_enable_workspace_rls.sql) echo 'ERROR:  column "created_by" does not exist';;
    20260422120100_billing_payments_stripe_session_unique.sql) echo 'ERROR:  relation "public.billing_payments" does not exist';;
    20260424120000_billing_payments_webhook_insert_columns.sql) echo 'ERROR:  relation "public.billing_payments" does not exist';;
    20261028160000_restrict_marketing_studio_tables_to_private_admins_policies.sql) echo 'ERROR:  Refusing to activate Marketing Studio private-admin RLS policies: no row in norixo_private_admins has a matching workspace_members membership.';;
    *) echo '';;
  esac
}
# optional: HARNESS_LOG_DIR keeps the applied-migration lists and the raw error of every tolerated gap
LOG_DIR=${HARNESS_LOG_DIR:-}
TASK=$(mktemp -d "${TMPDIR:-/tmp}/disc-r3.XXXXXX"); SOCK=$(mktemp -d /tmp/disc-r3s.XXXXXX)
cleanup() { if [[ -n "${HARNESS_LOG_DIR:-}" && -f "$TASK/server.log" ]]; then cp "$TASK/server.log" "$HARNESS_LOG_DIR/postgres-server-last-cluster.log"; fi; "$PG_BIN/pg_ctl" -D "$TASK/data" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$TASK" "$SOCK"; }
trap cleanup EXIT
"$PG_BIN/initdb" -D "$TASK/data" --auth=trust -U postgres >/dev/null
"$PG_BIN/pg_ctl" -D "$TASK/data" -l "$TASK/server.log" -o "-p 55435 -k $SOCK -c listen_addresses=''" -w start >/dev/null
PSQL=("$PG_BIN/psql" -X -q -v ON_ERROR_STOP=1 -h "$SOCK" -p 55435 -U postgres)
DB=postgres
q() { "${PSQL[@]}" -d "$DB" -At -c "$1"; }
die() { echo "FAIL $*"; exit 1; }
pass() { echo "PASS $*"; }
eq() { [[ "$2" == "$3" ]] || die "$1: got '$2' want '$3'"; pass "$1: $2"; }
[[ $(q "show data_directory") == *disc-r3*/data && -z $(q "show listen_addresses") ]] || die "not the disposable local server"
echo "INFO PostgreSQL $(q 'show server_version') disposable, socket only"

# ---- platform bootstrap (from the repository RLS harnesses, without their database-name guard) ----
H="$ROOT/scripts/backlinks-g4-m5-rls-test-harness"
awk '/^create schema if not exists extensions/{p=1} p' "$H/01_bootstrap_auth_and_roles.sql" > "$TASK/b1.sql"
awk '/^create table if not exists public.workspaces/{p=1} p' "$H/02_bootstrap_pre_migration_schema.sql" > "$TASK/b2.sql"
awk '/^create table if not exists public.subscriptions/{p=1} p' "$ROOT/scripts/audit-entitlement-test-harness/02_bootstrap_pre_migration_schema.sql" > "$TASK/b3.sql"
BOOT() {
  "${PSQL[@]}" -d "$DB" -f "$TASK/b1.sql" >/dev/null 2>&1
  q "alter table auth.users add column if not exists email_confirmed_at timestamptz; grant usage on schema public, auth to anon, authenticated, service_role;
     alter default privileges in schema public grant execute on functions to anon, authenticated, service_role" >/dev/null
  "${PSQL[@]}" -d "$DB" -f "$TASK/b2.sql" >/dev/null 2>&1; "${PSQL[@]}" -d "$DB" -f "$TASK/b3.sql" >/dev/null 2>&1
}
REPLAY() { # $1=label  $2=stop before this migration name ('' = apply all)
  local m b reason first gaps="" expected=0 applied=0 list="$TASK/applied-$1.txt"
  : > "$list"
  for m in "$MIG"/*.sql; do
    b=$(basename "$m")
    [[ -n "$2" && ! "$b" < "$2" ]] && continue
    expected=$((expected+1))
    if "${PSQL[@]}" -d "$DB" -f "$m" >/dev/null 2>"$TASK/mig.err"; then
      applied=$((applied+1)); echo "APPLIED $b" >> "$list"
    else
      reason=$(KNOWN_GAP_REASON "$b"); first=$(grep -m1 -o 'ERROR:.*' "$TASK/mig.err" || true)
      [[ -n "$reason" ]] || { cat "$TASK/mig.err"; die "migration $b failed and is not a known gap"; }
      [[ "$first" == "$reason"* ]] || { cat "$TASK/mig.err"; die "migration $b failed for an UNEXPECTED reason: $first"; }
      gaps="$gaps $b"; echo "GAP     $b :: $first" >> "$list"
      if [[ -n "$LOG_DIR" ]]; then cp "$TASK/mig.err" "$LOG_DIR/$1-gap-${b%.sql}.err.log"; fi
    fi
  done
  if [[ -n "$LOG_DIR" ]]; then cp "$list" "$LOG_DIR/$1-applied-migrations.txt"; fi
  eq "[$1] every selected migration was applied or is a verified known gap (applied/gaps/selected)" "$applied+$(echo $gaps | wc -w | tr -d ' ')=$expected" "$applied+$((expected-applied))=$expected"
  REPLAYED_GAPS=$gaps
}
STATE() { q "select md5(prosrc) || '|' || pg_get_userbyid(proowner) || '|' || prosecdef::text || '|' || provolatile::text || '|' || coalesce(proconfig::text,'') || '|' || coalesce((select string_agg(x::text, ',' order by x::text) from unnest(proacl) x),'NULL') from pg_proc where oid = to_regprocedure('$FN')"; }
EFF() { q "select concat_ws('/', has_function_privilege('anon','$FN','execute'), has_function_privilege('authenticated','$FN','execute'), has_function_privilege('service_role','$FN','execute'), has_function_privilege('postgres','$FN','execute'))"; }
APPLY() { if "${PSQL[@]}" -d "$DB" "$@" -f "$TARGET_MIG" >"$TASK/apply.log" 2>&1; then echo OK; else grep -m1 -o 'ERROR:.*' "$TASK/apply.log" | sed 's/^ERROR:  *//'; fi; }
CHECK() { if "${PSQL[@]}" -d "$DB" -At -f "$ASSERT" >"$TASK/assert.log" 2>&1; then echo OK; else grep -m1 -o 'DISCOVERY_CONTAINMENT_BREACH:.*' "$TASK/assert.log"; fi; }
SNAP_RLS() { q "select md5(coalesce((select string_agg(c.oid::regclass::text || c.relrowsecurity::text || c.relforcerowsecurity::text || coalesce(c.relacl::text,''), '|' order by c.oid::regclass::text) from pg_class c where c.relnamespace='public'::regnamespace and c.relkind='r'),'') || coalesce((select string_agg(concat_ws(':', tablename, policyname, cmd, roles::text, qual, with_check), '|' order by tablename, policyname) from pg_policies where schemaname='public'),''))"; }
SNAP_TRG() { q "select md5(coalesce((select string_agg(pg_get_triggerdef(oid) || tgenabled::text, '|' order by oid) from pg_trigger where not tgisinternal),'') || coalesce((select string_agg(conname || pg_get_constraintdef(oid) || convalidated::text, '|' order by oid) from pg_constraint where connamespace='public'::regnamespace),''))"; }
SNAP_FN() { q "select md5(string_agg(oid::regprocedure::text || md5(prosrc) || prosecdef::text || proowner::text || coalesce(proacl::text,'') || coalesce(proconfig::text,''), '|' order by oid::regprocedure::text)) from pg_proc where pronamespace='public'::regnamespace and oid <> to_regprocedure('$FN')"; }
DATA() { q "select md5(coalesce(string_agg(a::text, '|' order by a.id),'')) || ':' || count(*) from public.backlink_discovery_intake_applications a"; }
RES="public.resolve_backlink_domain_opportunity(uuid,text,uuid,text,text,text,text,text)"
SNAP_RES() { q "select md5(prosrc) || coalesce(proacl::text,'') from pg_proc where oid = '$RES'::regprocedure"; }

# ===== SEQUENCE 1 (existing database): replay EVERY migration that precedes the containment migration, then qualify it =====
echo "INFO SEQUENCE 1"
BOOT; REPLAY sequence1 "$(basename "$TARGET_MIG")"
echo "INFO [sequence1] replay gaps:$REPLAYED_GAPS"
echo "INFO [sequence1] last applied: $(grep '^APPLIED' "$TASK/applied-sequence1.txt" | tail -3 | awk '{print $2}' | tr '\n' ' ')"

# synthetic fixtures
W=11111111-1111-4111-8111-111111111111; U=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa
q "insert into auth.users (id, email) values ('$U','a@example.invalid')" >/dev/null
q "insert into public.workspaces (id, owner_user_id) values ('$W','$U')" >/dev/null 2>&1 || q "insert into public.workspaces (id, owner_user_id, name) values ('$W','$U','w')" >/dev/null
q "insert into public.workspace_members (workspace_id, user_id, role) values ('$W','$U','owner')" >/dev/null
ASSET=$(q "insert into public.backlink_assets (workspace_id, asset_key, display_name, asset_type, lifecycle_status) values ('$W','a1','Asset','other','active') returning id")
RUN=$(q "insert into public.automation_runs (workspace_id, system, run_kind, idempotency_key, trigger_source, scheduled_at) values ('$W','backlinks','backlinks.discovery','r1','manual',now()) returning id")
TASKID=$(q "insert into public.automation_tasks (workspace_id, run_id, system, task_kind, task_key, scheduled_at, available_at) values ('$W','$RUN','backlinks','backlinks.discovery.preview','k1',now(),now()) returning id")
OPP=$(q "select opportunity_id from public.resolve_backlink_domain_opportunity('$W','seed.example','$ASSET','https://seed.example/p','Seed','Resource Page','Resource Page','seed')")
CALL() { "${PSQL[@]}" -d "$DB" -At -c "begin; set local role $1; select 'CALLED' from public.record_backlink_discovery_intake_application('$W','$TASKID','$2','$ASSET','$OPP'); ${3:-rollback};" 2>&1 | grep -E -o "CALLED|permission denied for [a-z]+|violates row-level security" | head -1; }

eq "T01 original function is exposed before the migration (replayed ACL)" "$(EFF)" "t/t/t/t"
eq "T01b anonymous call succeeds before (one synthetic row kept)" "$(CALL anon seed commit)" "CALLED"
eq "T24a assertion detects the exposed state" "$(CHECK | grep -c BREACH)" "1"
S0=$(STATE); D0=$(DATA); R0=$(SNAP_RLS); G0=$(SNAP_TRG); F0=$(SNAP_FN); RS0=$(SNAP_RES)

# ===== refusals: unexpected states must fail and change nothing =====
DEF=$(q "select pg_get_functiondef('$FN'::regprocedure)")
RESTORE() { q "set client_min_messages = warning; drop function if exists public.record_backlink_discovery_intake_application(uuid,uuid,text,uuid,uuid,integer); drop function if exists $FN" >/dev/null; q "$DEF" >/dev/null; }
REFUSE() { # $1=label $2=expected substring $3=mutation [$4=undo]
  q "$3" >/dev/null
  local before out; before="$(STATE)#$(EFF 2>/dev/null || true)"
  out=$(APPLY)
  [[ "$out" == *"$2"* ]] || die "$1: got '$out'"
  [[ "$(STATE)#$(EFF 2>/dev/null || true)" == "$before" ]] || die "$1: state changed by a refused run"
  if [[ -n "${4:-}" ]]; then q "$4" >/dev/null; fi
  RESTORE; [[ "$(STATE)" == "$S0" ]] || die "$1: fixture not restored"
  pass "$1: $out"
}
q "drop function $FN" >/dev/null
eq "T17 function absent: explicit failure" "$(APPLY)" "DISCOVERY_CONTAINMENT_REFUSED: the function is missing, has another signature or has an overload"
RESTORE
q "drop function $FN; create function public.record_backlink_discovery_intake_application(uuid) returns int language sql as 'select 1'" >/dev/null
eq "T18 other signature: explicit failure" "$(APPLY)" "DISCOVERY_CONTAINMENT_REFUSED: the function is missing, has another signature or has an overload"
q "drop function public.record_backlink_discovery_intake_application(uuid)" >/dev/null; RESTORE
REFUSE "T18b overload" "overload" "create function public.record_backlink_discovery_intake_application(uuid,uuid,text,uuid,uuid,integer) returns int language sql as 'select 1'"
REFUSE "T19 unexpected body" "unexpected body md5" "do \$d\$ begin execute replace(pg_get_functiondef('$FN'::regprocedure), 'declare existing_application', 'declare /* drift */ existing_application'); end \$d\$"
REFUSE "T20 unexpected owner" "unexpected owner" "alter function $FN owner to service_role"
REFUSE "T20b SECURITY INVOKER" "unexpected attributes" "alter function $FN security invoker"
REFUSE "T20c other search_path" "unexpected attributes" "alter function $FN set search_path = public, pg_temp"
REFUSE "T21 privilege inherited through an intermediate role" "unexpected grantee" "create role intermediate; grant execute on function $FN to intermediate; grant intermediate to anon" "revoke execute on function $FN from intermediate; revoke intermediate from anon; drop role intermediate"
REFUSE "T21b API role member of the owner" "member of the function owner" "grant postgres to authenticated" "revoke postgres from authenticated"
REFUSE "T21c grant option" "unexpected grantee or grant option" "grant execute on function $FN to authenticated with grant option"
q "create role migrator login nosuperuser; grant usage on schema public to migrator" >/dev/null
eq "T21d migration run by a role that may not revoke: explicit failure, not a silent warning" "$(APPLY -c "set role migrator")" "DISCOVERY_CONTAINMENT_FAILED: a non-owner grant remains"
eq "T21e ... nothing changed" "$(STATE)" "$S0"

# ===== apply =====
eq "T02 containment migration applies" "$(APPLY)" "OK"
eq "T03 no PUBLIC entry, no other non-owner entry" "$(q "select count(*) from pg_proc p, aclexplode(p.proacl) a where p.oid='$FN'::regprocedure and a.grantee <> p.proowner")" "0"
IFS=/ read -r e_anon e_auth e_srv e_pg <<<"$(EFF)"
eq "T04 anon effective EXECUTE" "$e_anon" "f"
eq "T05 authenticated effective EXECUTE" "$e_auth" "f"
eq "T06 service_role effective EXECUTE" "$e_srv" "f"
eq "T07 postgres keeps EXECUTE" "$e_pg" "t"
eq "T04b-T06b real calls refused" "$(CALL anon x)|$(CALL authenticated x)|$(CALL service_role x)" "permission denied for function|permission denied for function|permission denied for function"
eq "T08 original body md5" "$(STATE | cut -d'|' -f1)" "ac468dd2209fabea2395a38feb34cdd8"
eq "T09 SECURITY DEFINER / volatility / search_path unchanged" "$(STATE | cut -d'|' -f3-5)" "true|v|{search_path=public}"
eq "T10 owner unchanged" "$(STATE | cut -d'|' -f2)" "postgres"
eq "T11 existing data preserved" "$(DATA)" "$D0"
eq "T12 RLS flags, table ACL and policies unchanged" "$(SNAP_RLS)" "$R0"
eq "T13 triggers and constraints unchanged" "$(SNAP_TRG)" "$G0"
eq "T22 no other function changed (ACL, body, attributes)" "$(SNAP_FN)" "$F0"
eq "T23 resolve_backlink_domain_opportunity unchanged" "$(SNAP_RES)" "$RS0"
S1=$(STATE)
eq "T14 second run is accepted" "$(APPLY)" "OK"
eq "T14b ... same state, still closed" "$(STATE)" "$S1"
eq "T24b assertion passes on the contained state" "$(CHECK)" "OK"

# ===== already contained by hand (R2) =====
RESTORE
q "revoke all on function $FN from public, anon, authenticated, service_role" >/dev/null
if [[ -n "${R2_CLOSE_SQL:-}" ]]; then
  RESTORE; sed "s/'REPLACE_WITH_THE_PROJECT_REF_YOU_SEE', true/'uhdpuxhiexkwwrnhmjra', true/" "$R2_CLOSE_SQL" > "$TASK/r2.sql"
  "${PSQL[@]}" -d "$DB" -f "$TASK/r2.sql" >/dev/null 2>&1 || die "R2 script did not apply"
  echo "INFO state produced by the real R2 closure script"
fi
S2=$(STATE)
eq "T15 applies on a state already contained by R2" "$(APPLY)" "OK"
eq "T15b ... unchanged" "$(STATE)" "$S2"

# ===== indirect paths =====
eq "T25a no function, view, rule or policy of the replayed schema names the target except itself" "$(q "select (select count(*) from pg_proc where prosrc ilike '%record_backlink_discovery_intake_application%' and oid <> '$FN'::regprocedure) + (select count(*) from pg_views where definition ilike '%record_backlink_discovery_intake_application%') + (select count(*) from pg_rules where definition ilike '%record_backlink_discovery_intake_application%') + (select count(*) from pg_policies where concat(qual, with_check) ilike '%record_backlink_discovery_intake_application%')")" "0"
eq "T25b anon cannot write the table directly (RLS)" "$("${PSQL[@]}" -d "$DB" -At -c "begin; set local role anon; insert into public.backlink_discovery_intake_applications (workspace_id, discovery_task_id, candidate_key, asset_id, opportunity_id) values ('$W','$TASKID','direct','$ASSET','$OPP'); rollback;" 2>&1 | grep -E -o 'row-level security|permission denied for [a-z]+' | head -1)" "row-level security"
q "create function public.sim_wrapper(uuid,uuid,uuid,uuid) returns void language plpgsql security definer set search_path = public as \$f\$ begin perform public.record_backlink_discovery_intake_application(\$1,\$2,'viawrapper',\$3,\$4); end \$f\$" >/dev/null
eq "T25c a SECURITY DEFINER wrapper WOULD bypass the revocation (simulated)" "$("${PSQL[@]}" -d "$DB" -At -c "begin; set local role anon; select 'CALLED' from public.sim_wrapper('$W','$TASKID','$ASSET','$OPP'); rollback;" 2>&1 | grep -o CALLED)" "CALLED"
eq "T25d ... and the assertion detects it" "$(CHECK | grep -c 'callable SECURITY DEFINER wrapper')" "1"
q "drop function public.sim_wrapper(uuid,uuid,uuid,uuid)" >/dev/null

# ===== assertion: one targeted negative test per control, starting from the contained state =====
eq "[assert] contained state passes" "$(APPLY) $(CHECK)" "OK OK"
CDEF=$(q "select pg_get_functiondef('$FN'::regprocedure)")
RECONTAIN() { q "set client_min_messages = warning; drop function if exists $FN" >/dev/null; q "$CDEF" >/dev/null; q "revoke all on function $FN from public, anon, authenticated, service_role" >/dev/null; }
NEG() { # $1=label $2=expected fragment $3=mutation $4=undo ('' = recreate the function)
  q "set client_min_messages = warning; $3" >/dev/null
  local out; out=$(CHECK)
  [[ "$out" == DISCOVERY_CONTAINMENT_BREACH:* && "$out" == *"$2"* ]] || die "[assert] $1: got '$out' want *$2*"
  if [[ -n "$4" ]]; then q "set client_min_messages = warning; $4" >/dev/null; else RECONTAIN; fi
  [[ "$(CHECK)" == OK ]] || die "[assert] $1: not restored: $(CHECK)"
  pass "[assert] $1: detected ($2)"
}
ARGS="p_workspace_id uuid, p_discovery_task_id uuid, p_candidate_key text, p_asset_id uuid, p_opportunity_id uuid"
NEG "function missing" "function missing" "drop function $FN" ""
NEG "other signature" "other signature" "drop function $FN; create function public.record_backlink_discovery_intake_application(uuid) returns int language sql as 'select 1'" "drop function public.record_backlink_discovery_intake_application(uuid); $CDEF; revoke all on function $FN from public, anon, authenticated, service_role"
NEG "overload in public" "overload" "create function public.record_backlink_discovery_intake_application(int) returns int language sql as 'select 1'" "drop function public.record_backlink_discovery_intake_application(int)"
NEG "homonym outside public" "outside public" "create schema other; create function other.record_backlink_discovery_intake_application() returns int language sql as 'select 1'" "drop schema other cascade"
NEG "argument names" "unexpected argument names" "do \$d\$ begin drop function $FN; execute replace(replace(\$x\$$CDEF\$x\$, 'p_candidate_key text', 'p_key text'), 'p_candidate_key', 'p_key'); end \$d\$" ""
NEG "result type" "unexpected result" "drop function $FN; create function public.record_backlink_discovery_intake_application($ARGS) returns void language plpgsql security definer set search_path=public as 'begin end'; revoke all on function $FN from public, anon, authenticated, service_role" ""
NEG "body md5" "unexpected body md5" "do \$d\$ begin execute replace(pg_get_functiondef('$FN'::regprocedure), 'declare existing_application', 'declare /* drift */ existing_application'); end \$d\$" ""
NEG "owner" "owner is not postgres" "alter function $FN owner to service_role" ""
NEG "SECURITY INVOKER" "not SECURITY DEFINER" "alter function $FN security invoker" "alter function $FN security definer"
NEG "volatility" "unexpected volatility" "alter function $FN stable" "alter function $FN volatile"
NEG "language" "unexpected language sql" "drop function $FN; create function public.record_backlink_discovery_intake_application($ARGS) returns table(application_id uuid, opportunity_id uuid) language sql security definer set search_path=public as 'select null::uuid, null::uuid'; revoke all on function $FN from public, anon, authenticated, service_role" ""
NEG "search_path" "unexpected configuration" "alter function $FN set search_path = public, pg_temp" "alter function $FN set search_path = public"
NEG "expected role missing" "expected role is missing: service_role" "alter role service_role rename to service_role_away" "alter role service_role_away rename to service_role"
NEG "direct grant to an unrelated role" "direct grant to bystander" "create role bystander; grant execute on function $FN to bystander" "revoke execute on function $FN from bystander; drop role bystander"
NEG "owner's direct entry removed" "no direct EXECUTE entry for postgres" "revoke execute on function $FN from postgres" "grant execute on function $FN to postgres"
NEG "API role member of the owner" "authenticated is a member of the function owner" "grant postgres to authenticated" "revoke postgres from authenticated"
if grep -qE '^(insert|update|delete|create|alter|drop|grant|revoke|truncate)' "$ASSERT" || ! grep -q '^begin read only;' "$ASSERT" || ! grep -q '^rollback;' "$ASSERT"; then die "[assert] not read only"; fi
pass "[assert] read only by construction (begin read only / rollback, no write statement)"

# ===== re-introduction is detected at run time =====
for r in public anon authenticated service_role; do
  q "grant execute on function $FN to $r" >/dev/null
  eq "T24c assertion detects a grant to $r" "$(CHECK | grep -c BREACH)" "1"
  q "revoke execute on function $FN from $r" >/dev/null
done
q "create role hidden_group; grant execute on function $FN to hidden_group; grant hidden_group to authenticated" >/dev/null
eq "T24d assertion detects an inherited privilege" "$(CHECK | grep -c 'authenticated can execute')" "1"
q "revoke execute on function $FN from hidden_group; revoke hidden_group from authenticated; drop role hidden_group" >/dev/null
RESTORE
eq "T24e recreation with default privileges reopens the function" "$(EFF)" "t/t/t/t"
eq "T24f ... and the assertion detects it" "$(CHECK | grep -c BREACH)" "1"
eq "T24g ... and re-running the containment migration closes it" "$(APPLY) $(EFF)" "OK f/f/f/t"

# ===== static guard =====
node "$STATIC" "$MIG" >/dev/null || die "static guard fails on the repository"
pass "T24h static guard passes on the repository"
STAT() { # $1=label $2=file name $3=content (appended)  -> the guard must fail
  rm -rf "$TASK/m"; cp -R "$MIG" "$TASK/m"; printf '%s\n' "$3" >> "$TASK/m/$2"
  if node "$STATIC" "$TASK/m" >/dev/null 2>&1; then die "static guard missed: $1"; fi
  pass "T24 static guard rejects $1"
}
N=20261299000000_later.sql
STAT "a duplicated migration version" 20261214210000_other_with_same_version.sql "select 1;"
STAT "the former file name left next to the renamed one" 20261216210000_contain_backlink_discovery_intake_execute.sql "revoke all on function $FN from public;"
for r in PUBLIC anon authenticated service_role; do STAT "a later grant to $r" $N "grant execute on function $FN to $r;"; done
STAT "a later grant on all functions" $N "GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO authenticated;"
STAT "a later recreation" $N "create or replace function public.record_backlink_discovery_intake_application(a uuid) returns int language sql as 'select 1';"
STAT "a later drop" $N "drop function $FN;"
STAT "an edited containment migration" "$(basename "$TARGET_MIG")" "grant execute on function $FN to anon;"
STAT "a back-dated migration" 20261201999999_backdated.sql "grant execute on function $FN to anon;"
STAT "a grant hidden behind a comment marker inside a string" $N "select '--'; grant execute on function $FN to anon;"
STAT "a grant between comment markers inside strings" $N "select '/*'; grant execute on function $FN to anon; select '*/';"
rm -rf "$TASK/m"; cp -R "$MIG" "$TASK/m"; printf -- '-- record_backlink_discovery_intake_application: comment only\nselect 1;\n' > "$TASK/m/$N"
node "$STATIC" "$TASK/m" >/dev/null 2>&1 && pass "T24 static guard accepts a comment-only mention" || die "static guard false positive"

# ===== SEQUENCE 1b (same existing database): migrations published AFTER the containment migration =====
echo "INFO SEQUENCE 1b"
LATER=0
for m in "$MIG"/*.sql; do
  [[ "$(basename "$m")" > "$(basename "$TARGET_MIG")" ]] || continue
  "${PSQL[@]}" -d "$DB" -f "$m" >/dev/null 2>"$TASK/mig.err" || { cat "$TASK/mig.err"; die "[sequence1b] later migration $(basename "$m")"; }
  echo "INFO [sequence1b] applied after containment: $(basename "$m")"; LATER=$((LATER+1))
done
eq "[sequence1b] $LATER later migration(s) applied, function still closed (effective anon/authenticated/service_role/postgres)" "$(EFF)" "f/f/f/t"
eq "[sequence1b] assertion (direct and effective privileges) passes" "$(CHECK)" "OK"
for o in ${HARNESS_REQUIRE_OBJECTS:-}; do eq "[sequence1b] required later object exists: $o" "$(q "select to_regclass('$o') is not null")" "t"; done

# ===== second, brand new cluster: full rebuild including the containment migration =====
"$PG_BIN/pg_ctl" -D "$TASK/data" -m fast -w stop >/dev/null; rm -rf "$TASK/data"
"$PG_BIN/initdb" -D "$TASK/data" --auth=trust -U postgres >/dev/null
"$PG_BIN/pg_ctl" -D "$TASK/data" -l "$TASK/server.log" -o "-p 55435 -k $SOCK -c listen_addresses=''" -w start >/dev/null
echo "INFO SEQUENCE 2 (full rebuild)"
BOOT; REPLAY sequence2 ""
eq "T16 full rebuild ends contained" "$(EFF)" "f/f/f/t"
eq "T16b ... original body" "$(STATE | cut -d'|' -f1)" "ac468dd2209fabea2395a38feb34cdd8"
eq "T16c ... assertion passes" "$(CHECK)" "OK"
echo "INFO [sequence2] replay gaps:$REPLAYED_GAPS"
# ===== third cluster: postgres is NOT a superuser (as on Supabase), so its effective privilege can really be false =====
"$PG_BIN/pg_ctl" -D "$TASK/data" -m fast -w stop >/dev/null; rm -rf "$TASK/data"
"$PG_BIN/initdb" -D "$TASK/data" --auth=trust -U bootadmin >/dev/null
"$PG_BIN/pg_ctl" -D "$TASK/data" -l "$TASK/server.log" -o "-p 55435 -k $SOCK -c listen_addresses=''" -w start >/dev/null
ADM=("$PG_BIN/psql" -X -q -v ON_ERROR_STOP=1 -h "$SOCK" -p 55435 -U bootadmin -d postgres)
"${ADM[@]}" -c "create role postgres login nosuperuser; create role anon; create role authenticated; create role service_role; grant usage, create on schema public to postgres" >/dev/null
"${ADM[@]}" -c "set check_function_bodies = off; set role postgres; $CDEF; revoke all on function $FN from public, anon, authenticated, service_role" >/dev/null
ADMCHECK() { if "${ADM[@]}" -At -f "$ASSERT" >"$TASK/assert.log" 2>&1; then echo OK; else grep -m1 -o 'DISCOVERY_CONTAINMENT_BREACH:.*' "$TASK/assert.log"; fi; }
eq "[assert non-superuser] contained state passes" "$(ADMCHECK)" "OK"
"${ADM[@]}" -c "revoke execute on function $FN from postgres" >/dev/null
[[ $(ADMCHECK) == *"postgres cannot execute"* ]] || die "[assert non-superuser] effective privilege not detected: $(ADMCHECK)"
pass "[assert non-superuser] postgres effective EXECUTE = false is detected"

echo "ALL DISCOVERY CONTAINMENT PASS"
