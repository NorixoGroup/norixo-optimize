#!/usr/bin/env bash
set -euo pipefail
umask 077
unset DATABASE_URL LOCAL_DB_URL PGHOST PGHOSTADDR PGSERVICE PGSERVICEFILE PGDATABASE PGUSER PGPORT PGPASSWORD PGPASSFILE PGOPTIONS PGSSLMODE
PG_BIN=/usr/local/opt/postgresql@16/bin
ROOT=$(cd "$(dirname "$0")/.." && pwd -P)
TASK_DIR=$(mktemp -d /private/tmp/norixo-writer.XXXXXXXX)
mkdir "$TASK_DIR/socket"
cleanup() {
  "$PG_BIN/pg_ctl" -D "$TASK_DIR/data" -m fast -w stop >/dev/null 2>&1 || true
  # keep the server log, then remove ONLY the directory this very run created (the disk is nearly full)
  [[ -f "$TASK_DIR/server.log" && -d "${WRITER_LOG_DIR:-/nonexistent}" ]] && cp "$TASK_DIR/server.log" "$WRITER_LOG_DIR/postgres-server.log" || true
  case "$TASK_DIR" in /private/tmp/norixo-writer.*) rm -rf "$TASK_DIR";; esac
}
trap cleanup EXIT
LOGS=${WRITER_LOG_DIR:?WRITER_LOG_DIR required}
"$PG_BIN/initdb" -D "$TASK_DIR/data" --auth=trust --no-instructions >/dev/null
"$PG_BIN/pg_ctl" -D "$TASK_DIR/data" -l "$TASK_DIR/server.log" -o "-p 55432 -k $TASK_DIR/socket -c listen_addresses=''" -w start >/dev/null
P=("$PG_BIN/psql" -X -q -v ON_ERROR_STOP=1 -h "$TASK_DIR/socket" -p 55432 -d postgres)
[[ $("${P[@]}" -Atc 'show data_directory') = "$TASK_DIR/data" && $("${P[@]}" -Atc 'show port') = 55432 && -z $("${P[@]}" -Atc 'show listen_addresses') ]] || exit 1
echo "PASS isolated $TASK_DIR/data port=55432 no TCP"
"${P[@]}" <<'SQL'
create role anon; create role authenticated; create role service_role; create role norixo_contact_eligibility_reader login;
create table backlink_domains(id uuid primary key,workspace_id uuid,archived_at timestamptz);
create table backlink_opportunities(id uuid primary key,workspace_id uuid,domain_id uuid,archived_at timestamptz);
create table backlink_contacts(id uuid primary key,workspace_id uuid,domain_id uuid,email_normalized text,contact_status text,archived_at timestamptz,do_not_contact_at timestamptz);
create table backlink_email_suppressions(workspace_id uuid,email_normalized text);
create table backlink_outreach(id uuid primary key,workspace_id uuid,contact_id uuid,opportunity_id uuid,current_attempt int,first_contact_at timestamptz,last_attempt_at timestamptz);
create table backlink_outreach_attempts(id uuid primary key,workspace_id uuid,outreach_id uuid,recipient text);
insert into backlink_domains values('10000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000001',null);
insert into backlink_opportunities values('20000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000001',null);
insert into backlink_contacts values('30000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000001','synthetic@fixture.test','unverified',null,null);
SQL
"${P[@]}" <<'SQL'
create role norixo_contact_snapshot_reader login nosuperuser nobypassrls; create role norixo_contact_selection_evaluator login nosuperuser nobypassrls; create role norixo_auto_contact_selection_writer login nosuperuser nobypassrls; create role norixo_auto_contact_decision_producer login nosuperuser nobypassrls;
create table public.workspaces(id uuid primary key);
insert into workspaces values('00000000-0000-4000-8000-000000000001'),('00000000-0000-4000-8000-000000000002');
alter table backlink_domains add column hostname text;
update backlink_domains set hostname='fixture.test';
alter table backlink_opportunities add column target_page_url text, add column page_type text, add column opportunity_type text;
update backlink_opportunities set target_page_url='https://fixture.test/article',page_type='Blog Article',opportunity_type='editorial';
create table automation_runs(id uuid primary key,workspace_id uuid,system text,run_kind text,status text);
create table automation_tasks(id uuid primary key,workspace_id uuid,run_id uuid,system text,task_kind text,status text,input jsonb,output jsonb,claimed_at timestamptz,lease_expires_at timestamptz);
create table backlink_promotion_applications(id uuid primary key,workspace_id uuid,domain_id uuid,opportunity_id uuid);
insert into backlink_promotion_applications values('50000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000001');
insert into automation_runs values('60000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000001','backlinks','backlinks.autonomy','completed');
insert into backlink_contacts values('30000000-0000-4000-8000-000000000002','00000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000001','editor2@fixture.test','unverified',null,null);
insert into automation_tasks values('40000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000001','60000000-0000-4000-8000-000000000001','backlinks','backlinks.contact_resolution','completed','{"promotionApplicationId":"50000000-0000-4000-8000-000000000001","domainId":"10000000-0000-4000-8000-000000000001","opportunityId":"20000000-0000-4000-8000-000000000001"}','{"createdContactIds":["30000000-0000-4000-8000-000000000001","30000000-0000-4000-8000-000000000002"],"existingContactIds":["30000000-0000-4000-8000-000000000001"]}',now()-interval '1 minute',now()+interval '5 minutes');
SQL
"${P[@]}" -f "$ROOT/supabase/migrations/20261202090000_add_backlink_contact_observations.sql"
"${P[@]}" -f "$ROOT/supabase/migrations/20261202200000_add_backlink_contact_observation_context.sql"
"${P[@]}" -f "$ROOT/supabase/migrations/20261202300000_add_canonical_contact_eligibility.sql"
"${P[@]}" -f "$ROOT/supabase/migrations/20261202400000_add_contact_selection_snapshot.sql"
# Actual downstream table migrations, with minimal auth/workspace dependencies for the isolated fixture schema.
"${P[@]}" <<'SQL'
create schema auth;
create table auth.users(id uuid primary key);
create table public.workspace_members(workspace_id uuid,user_id uuid);
create function auth.uid() returns uuid language sql stable as $$ select null::uuid $$;
create function public.is_workspace_member(uuid) returns boolean language sql stable as $$ select false $$;
create function public.is_workspace_admin_or_owner(uuid) returns boolean language sql stable as $$ select false $$;
create function public.is_norixo_private_admin() returns boolean language sql stable as $$ select false $$;
create function public.set_backlink_foundation_updated_at() returns trigger language plpgsql as $$ begin new.updated_at=now(); return new; end $$;
SQL
"${P[@]}" -f "$ROOT/supabase/migrations/20260728000400_create_backlink_campaigns.sql"
"${P[@]}" -f "$ROOT/supabase/migrations/20261110100000_add_backlink_contact_selection_decisions.sql"
"${P[@]}" -f "$ROOT/supabase/migrations/20261202100000_add_backlink_auto_contact_decisions.sql"
"${P[@]}" -f "$ROOT/supabase/migrations/20260828120000_add_backlink_outreach_approval_aware_initial_attempt_reservation.sql"
"${P[@]}" -f "$ROOT/supabase/migrations/20261202500000_close_unsafe_contact_selection_writer.sql"
# privilege baseline BEFORE the evaluator migration: it must not widen any grant (tables, columns, existing functions, service_role)
grants() { "${P[@]}" -Atc "select grantee||'|'||table_schema||'.'||table_name||'|'||privilege_type from information_schema.role_table_grants where table_schema='public' order by 1"; }
colgrants() { "${P[@]}" -Atc "select grantee||'|'||table_name||'|'||column_name||'|'||privilege_type from information_schema.column_privileges where table_schema='public' and grantee not in ('postgres') order by 1"; }
fnacl() { "${P[@]}" -Atc "select p.oid::regprocedure::text||'|'||coalesce(p.proacl::text,'')||'|'||pg_get_userbyid(p.proowner)||'|'||p.prosecdef::text from pg_proc p where p.pronamespace='public'::regnamespace order by 1"; }
grants > "$TASK_DIR/grants.before"; colgrants > "$TASK_DIR/colgrants.before"; fnacl > "$TASK_DIR/fnacl.before"
"${P[@]}" -f "$ROOT/supabase/migrations/20261202600000_add_contact_selection_authoritative_evaluator.sql"
grants > "$TASK_DIR/grants.after"; colgrants > "$TASK_DIR/colgrants.after"; fnacl > "$TASK_DIR/fnacl.after"
cmp -s "$TASK_DIR/grants.before" "$TASK_DIR/grants.after" || { echo 'FAIL the migration changed table grants'; diff "$TASK_DIR/grants.before" "$TASK_DIR/grants.after"; exit 1; }
cmp -s "$TASK_DIR/colgrants.before" "$TASK_DIR/colgrants.after" || { echo 'FAIL the migration changed column grants'; exit 1; }
[[ -z $(comm -23 <(sort "$TASK_DIR/fnacl.before") <(sort "$TASK_DIR/fnacl.after")) ]] || { echo 'FAIL the migration changed the ACL/owner/security of an existing function'; comm -23 <(sort "$TASK_DIR/fnacl.before") <(sort "$TASK_DIR/fnacl.after"); exit 1; }
[[ $(comm -13 <(sort "$TASK_DIR/fnacl.before") <(sort "$TASK_DIR/fnacl.after") | grep -c .) = 5 ]] || { echo 'FAIL unexpected number of new functions'; comm -13 <(sort "$TASK_DIR/fnacl.before") <(sort "$TASK_DIR/fnacl.after"); exit 1; }
fnacl > "$TASK_DIR/fnacl.before2"; grants > "$TASK_DIR/grants.before2"; colgrants > "$TASK_DIR/colgrants.before2"
"${P[@]}" -f "$ROOT/supabase/migrations/20261202700000_add_authoritative_auto_contact_decision_writer.sql"
fnacl > "$TASK_DIR/fnacl.after2"; grants > "$TASK_DIR/grants.after2"; colgrants > "$TASK_DIR/colgrants.after2"
cmp -s "$TASK_DIR/grants.before2" "$TASK_DIR/grants.after2" && cmp -s "$TASK_DIR/colgrants.before2" "$TASK_DIR/colgrants.after2" || { echo "FAIL the writer migration changed table/column grants"; exit 1; }
[[ -z $(comm -23 <(sort "$TASK_DIR/fnacl.before2") <(sort "$TASK_DIR/fnacl.after2")) ]] || { echo "FAIL the writer migration changed an existing function ACL/owner/security"; exit 1; }
[[ $(comm -13 <(sort "$TASK_DIR/fnacl.before2") <(sort "$TASK_DIR/fnacl.after2") | grep -c .) = 1 ]] || { echo "FAIL the writer migration must add exactly one function"; exit 1; }
echo "PASS the writer migration added exactly 1 function and changed NO table grant, NO column grant and NO existing function ACL/owner/security"
echo "PASS the evaluator migration added exactly 5 functions and changed NO table grant, NO column grant and NO ACL/owner/security of any existing function (no service_role widening, no RLS change)"

"${P[@]}" <<'SQL'
insert into backlink_contact_observations(id,workspace_id,domain_id,opportunity_id,contact_id,source_task_id,producer,source_url,observation_type,facts,contract_version,collected_at,fingerprint)
values('70000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000001','30000000-0000-4000-8000-000000000001','40000000-0000-4000-8000-000000000001','fixture','https://fixture.test/','mailto','{"value":"synthetic@fixture.test"}','contact-observation-sql-v1',now(),repeat('a',64));
insert into backlink_contact_observation_context(observation_id,role_title,context_text,extractor_version,content_fingerprint,context_fingerprint)
values('70000000-0000-4000-8000-000000000001','Editor','{"email":"synthetic@fixture.test","jobTitle":"Editor","organizationUrl":"https://fixture.test","subjectUrl":"https://fixture.test/article"}','contact-resolution-selection-v1',repeat('b',64),repeat('c',64));
insert into backlink_email_suppressions values('00000000-0000-4000-8000-000000000001','editor2@fixture.test');
SQL

echo "PASS fixtures + canonical migrations (closure, evaluator, authoritative writer) applied"
WS=00000000-0000-4000-8000-000000000001; WS2=00000000-0000-4000-8000-000000000002; PROMO=50000000-0000-4000-8000-000000000001; ADMIN=0000aaaa-0000-4000-8000-00000000aaaa
W=("${P[@]}" -U norixo_auto_contact_selection_writer)
E=("${P[@]}" -U norixo_contact_selection_evaluator)
# --- SIMULATED support for the REAL human RPC (disposable database only): pgcrypto in 'extensions', an authenticated admin ---
"${P[@]}" <<'SQL' >/dev/null
create schema if not exists extensions; create extension if not exists pgcrypto schema extensions; grant usage on schema extensions to authenticated;
insert into auth.users values ('0000aaaa-0000-4000-8000-00000000aaaa');
create or replace function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
create or replace function public.is_norixo_private_admin() returns boolean language sql stable as $$ select auth.uid() = '0000aaaa-0000-4000-8000-00000000aaaa'::uuid $$;
create or replace function public.is_workspace_admin_or_owner(uuid) returns boolean language sql stable as $$ select auth.uid() = '0000aaaa-0000-4000-8000-00000000aaaa'::uuid $$;
grant usage on schema auth to authenticated;
-- scenario factory (test-only): a completed contact-resolution task with two candidates: A (editor, proven relevance -> 100) and B (editor -> 80)
create function public.__mk(p_n int, p_age interval default '1 hour') returns uuid language plpgsql as $$
declare t uuid := ('4e000000-0000-4000-8000-' || lpad(to_hex(p_n), 12, '0'))::uuid;
  a uuid := ('3e000000-0000-4000-8000-' || lpad(to_hex(p_n * 10 + 1), 12, '0'))::uuid;
  b uuid := ('3e000000-0000-4000-8000-' || lpad(to_hex(p_n * 10 + 2), 12, '0'))::uuid;
  ea text := 'w' || p_n || 'a@fixture.test'; eb text := 'w' || p_n || 'b@fixture.test';
begin
  insert into backlink_contacts values (a,'00000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000001',ea,'unverified',null,null),
                                       (b,'00000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000001',eb,'unverified',null,null);
  insert into automation_tasks select t,workspace_id,run_id,system,task_kind,status,input,jsonb_build_object('createdContactIds',jsonb_build_array(a,b),'existingContactIds','[]'::jsonb),claimed_at,lease_expires_at from automation_tasks where id='40000000-0000-4000-8000-000000000001';
  insert into backlink_contact_observations(id,workspace_id,domain_id,opportunity_id,contact_id,source_task_id,producer,source_url,observation_type,facts,contract_version,collected_at,fingerprint) values
    (('7e000000-0000-4000-8000-' || lpad(to_hex(p_n * 10 + 1), 12, '0'))::uuid,'00000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000001',a,t,'fixture','https://fixture.test/team','mailto',jsonb_build_object('value',ea),'contact-observation-sql-v1',clock_timestamp()-p_age,lpad(to_hex(p_n * 10 + 1),64,'0')),
    (('7e000000-0000-4000-8000-' || lpad(to_hex(p_n * 10 + 2), 12, '0'))::uuid,'00000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000001',b,t,'fixture','https://fixture.test/team','mailto',jsonb_build_object('value',eb),'contact-observation-sql-v1',clock_timestamp()-interval '1 hour',lpad(to_hex(p_n * 10 + 2),64,'0'));
  insert into backlink_contact_observation_context(observation_id,role_title,context_text,extractor_version,content_fingerprint,context_fingerprint) values
    (('7e000000-0000-4000-8000-' || lpad(to_hex(p_n * 10 + 1), 12, '0'))::uuid,'Editor',jsonb_build_object('email',ea,'jobTitle','Editor','organizationUrl','https://fixture.test','subjectUrl','https://fixture.test/article')::text,'contact-resolution-selection-v1',repeat('b',64),lpad(to_hex(p_n * 10 + 1),64,'0')),
    (('7e000000-0000-4000-8000-' || lpad(to_hex(p_n * 10 + 2), 12, '0'))::uuid,'Editor',jsonb_build_object('email',eb,'jobTitle','Editor')::text,'contact-resolution-selection-v1',repeat('b',64),lpad(to_hex(p_n * 10 + 2),64,'0'));
  return t;
end $$;
create function public.__a(p_n int) returns uuid language sql as $$ select ('3e000000-0000-4000-8000-' || lpad(to_hex(p_n * 10 + 1), 12, '0'))::uuid $$;
create function public.__b(p_n int) returns uuid language sql as $$ select ('3e000000-0000-4000-8000-' || lpad(to_hex(p_n * 10 + 2), 12, '0'))::uuid $$;
create function public.__humanfp(p_task uuid) returns text language sql as $$
  select encode(extensions.digest('backlink-contact-selection-v1|workspace=00000000-0000-4000-8000-000000000001|promotion=50000000-0000-4000-8000-000000000001|task=' || p_task::text || '|candidates=' ||
    (select string_agg(v, ',' order by v::uuid) from jsonb_array_elements_text((select output->'createdContactIds' from automation_tasks where id=p_task)) x(v)), 'sha256'), 'hex') $$;
SQL
mk() { "${P[@]}" -Atc "select public.__mk($1${2:+,$2})"; }
A() { "${P[@]}" -Atc "select public.__a($1)"; }
call() { # TASK KEY [DIGEST] -> id|disposition|outcome|digest
  local d="null"; [[ -n "${3:-}" ]] && d="'$3'"
  "${W[@]}" -Atc "select coalesce(decision_id::text,'')||'|'||disposition||'|'||coalesce(outcome,'')||'|'||coalesce(snapshot_digest,'') from public.record_authoritative_backlink_auto_contact_decision('$WS','$1','$2',$d)" 2>&1 || true
}
proposal() { "${E[@]}" -Atc "select public.evaluate_backlink_contact_selection('$WS','$1')->>'snapshotDigest'"; }
human_sql() { local fp; fp=$("${P[@]}" -Atc "select public.__humanfp('$1')"); echo "set role authenticated; select set_config('request.jwt.claim.sub','$ADMIN',false); select decision_id||'|'||disposition from public.record_backlink_contact_selection_decision('$WS','$PROMO','$1','$2','$fp','human-key-$1-0000','HUMAN_REVIEW_SELECTED',true);"; }
decisions() { "${P[@]}" -Atc "select count(*) from backlink_auto_contact_decisions where source_resolution_task_id='$1'"; }
holding() { for _ in $(seq 1 300); do [[ $("${P[@]}" -Atc "select count(*) from pg_stat_activity where application_name='$1' and wait_event='PgSleep'") = 1 ]] && return 0; sleep 0.05; done; echo "FAIL $1 never reached its barrier"; exit 1; }
blocked() { for _ in $(seq 1 300); do [[ $("${P[@]}" -Atc "select count(*) from pg_stat_activity where application_name='$1' and wait_event_type='Lock'") = 1 ]] && return 0; sleep 0.05; done; echo "FAIL $1 never blocked on a lock"; exit 1; }
retrying() { for _ in $(seq 1 300); do [[ $("${P[@]}" -Atc "select count(*) from pg_stat_activity where application_name='$1' and wait_event='PgSleep'") = 1 ]] && return 0; sleep 0.02; done; echo "FAIL $1 is not in its bounded NOWAIT retry"; exit 1; }
bg_p() { ( export PGAPPNAME="$1"; "${P[@]}" -Atc "$2" >"$3" 2>&1 ) & }
bg_w() { ( export PGAPPNAME="$1"; "${W[@]}" -Atc "$2" >"$3" 2>&1 ) & }
wcall_sql() { echo "select coalesce(decision_id::text,'')||'|'||disposition||'|'||coalesce(outcome,'') from public.record_authoritative_backlink_auto_contact_decision('$WS','$1','$2',null)"; }
nodeadlock() { ! grep -qi "deadlock" "$@"; }
die() { echo "FAIL $*"; exit 1; }

echo "=== C01 positive write with decision and audit ==="
T1=$(mk 1); D1=$(proposal $T1); [[ ${#D1} = 64 ]] || die "proposal digest"
r=$(call $T1 key-c01-0000000001 $D1); IFS='|' read -r ID1 DISP OUT DG <<<"$r"
[[ $DISP = created && $OUT = AUTO_SELECTED && $DG = $D1 ]] || die "C01: $r"
[[ $("${P[@]}" -Atc "select selected_contact_id||'|'||score||'|'||outcome||'|'||policy_version||'|'||facts_fingerprint||'|'||cardinality(observation_ids)||'|'||producer from backlink_auto_contact_decisions where id='$ID1'") = "$(A 1)|100|AUTO_SELECTED|auto-contact-selection-v1|$D1|1|norixo_auto_contact_selection_writer" ]] || die "C01 decision row"
[[ $("${P[@]}" -Atc "select count(*) from backlink_auto_contact_decision_events where decision_id='$ID1' and event_type='RECORDED' and producer='norixo_auto_contact_selection_writer'") = 1 ]] || die "C01 audit"
echo "PASS C01 the writer records ONE AUTO_SELECTED decision chosen by PostgreSQL (contact A, score 100, policy v1, SQL digest, observation ids) and its RECORDED audit event"

echo "=== C02 identical replay ==="
r=$(call $T1 key-c01-0000000001 $D1); [[ $r = "$ID1|replayed|AUTO_SELECTED|$D1" ]] || die "C02: $r"
r=$(call $T1 key-c01-0000000001); [[ $r = "$ID1|replayed|AUTO_SELECTED|$D1" ]] || die "C02 without precondition: $r"
[[ $(decisions $T1) = 1 && $("${P[@]}" -Atc "select count(*) from backlink_auto_contact_decision_events where decision_id='$ID1'") = 1 ]] || die "C02 duplicates"
echo "PASS C02 identical replays return the same decision; no second decision, no second event"

echo "=== C03 contradictory replay ==="
T2=$(mk 2)
[[ $(call $T2 key-c01-0000000001) = "|IDEMPOTENCY_CONFLICT||" ]] || die "C03 key reused for another task"
[[ $(call $T1 key-c01-0000000001 $(printf 'f%.0s' $(seq 1 64))) = "|IDEMPOTENCY_CONFLICT||" ]] || die "C03 key reused with another precondition"
[[ $("${P[@]}" -Atc "select count(*) from backlink_auto_contact_decision_refusals where reason='IDEMPOTENCY_CONFLICT'") = 2 && $(decisions $T2) = 0 ]] || die "C03 refusals"
echo "PASS C03 a key replayed for another task or with another precondition is refused (IDEMPOTENCY_CONFLICT, refusal audited, nothing decided)"

echo "=== C04 pre-existing human decision ==="
T3=$(mk 3); h=$("${P[@]}" -Atc "$(human_sql $T3 $(A 3))" | tail -1); [[ $h = *"|created" ]] || die "C04 human: $h"
[[ $(call $T3 key-c04-0000000001) = "|SOURCE_ALREADY_DECIDED||" && $(decisions $T3) = 0 ]] || die "C04"
echo "PASS C04 a source already decided by a human (REAL human RPC) is refused: SOURCE_ALREADY_DECIDED, no automatic decision"

echo "=== C05 human/automatic concurrency, both orders, real simultaneous transactions ==="
# (a) human transaction first, still open; the writer must WAIT (advisory 'source' lock) and then refuse
T4=$(mk 4); fa=$(mktemp); fb=$(mktemp)
bg_p HUMAN_A "begin; $(human_sql $T4 $(A 4)) select pg_sleep(2); commit;" "$fa"; holding HUMAN_A
bg_w AUTO_A "$(wcall_sql $T4 key-c05a-000000001)" "$fb"; blocked AUTO_A
wait || true
grep -q "|created" "$fa" && grep -q "|SOURCE_ALREADY_DECIDED|" "$fb" && nodeadlock "$fa" "$fb" || die "C05a: human=$(cat $fa) auto=$(cat $fb)"
[[ $(decisions $T4) = 0 ]] || die "C05a final state"
# (b) automatic transaction first, still open; the human RPC must WAIT and then fail
T5=$(mk 5); fa=$(mktemp); fb=$(mktemp)
bg_w AUTO_B "begin; $(wcall_sql $T5 key-c05b-000000001); select pg_sleep(2); commit;" "$fa"; holding AUTO_B
bg_p HUMAN_B "$(human_sql $T5 $(A 5))" "$fb"; blocked HUMAN_B
wait || true
grep -q "|created|AUTO_SELECTED" "$fa" && grep -q "ALREADY_DECIDED" "$fb" && nodeadlock "$fa" "$fb" || die "C05b: auto=$(cat $fa) human=$(cat $fb)"
[[ $(decisions $T5) = 1 && $("${P[@]}" -Atc "select count(*) from backlink_contact_selection_decisions where source_resolution_task_id='$T5'") = 0 ]] || die "C05b final state"
echo "PASS C05 both orders with REAL concurrent transactions: the second party is PROVEN blocked on the shared 'source' lock, then refused; exactly one decision (human in a, automatic in b); no deadlock"

echo "=== C06 concurrent email suppression ==="
T6=$(mk 6); D6=$(proposal $T6)
"${P[@]}" -c "insert into backlink_email_suppressions values ('$WS','w6a@fixture.test')" >/dev/null
r=$(call $T6 key-c06-0000000001 $D6); [[ $r = "|PRECONDITION_FAILED|"* ]] || die "C06 stale precondition: $r"
r=$(call $T6 key-c06-0000000002); [[ $r = "|NOT_SELECTED|DEFERRED|"* && $(decisions $T6) = 0 ]] || die "C06 recomputation: $r"
# in-flight writer: the suppression is not committed yet when the writer starts; the writer must not decide on the old state
T7=$(mk 7); fa=$(mktemp); fb=$(mktemp)
bg_p SUPP "begin; insert into backlink_email_suppressions values ('$WS','w7a@fixture.test'); select pg_sleep(1.5); commit;" "$fa"; holding SUPP
bg_w AUTO_S "$(wcall_sql $T7 key-c06-0000000003)" "$fb"; retrying AUTO_S
holding SUPP   # the suppression writer still holds its uncommitted insert while the writer retries
wait || true
grep -q "|NOT_SELECTED|DEFERRED" "$fb" && [[ $(decisions $T7) = 0 ]] && nodeadlock "$fa" "$fb" || die "C06 in-flight: $(cat $fb)"
echo "PASS C06 a suppression committed after the proposal makes the stale precondition fail and the recomputation DEFER; an UNCOMMITTED concurrent suppression makes the writer wait (bounded NOWAIT retries, proven) and then DEFER - never an AUTO_SELECTED on the old state"

echo "=== C07 concurrent solicitation / attempt insertion ==="
T8=$(mk 8); fa=$(mktemp); fb=$(mktemp)
bg_p ATT "begin; insert into backlink_outreach_attempts values ('8e000000-0000-4000-8000-000000000001','$WS','8e000000-0000-4000-8000-000000000099','w8a@fixture.test'); select pg_sleep(1.5); commit;" "$fa"; holding ATT
bg_w AUTO_T "$(wcall_sql $T8 key-c07-0000000001)" "$fb"; retrying AUTO_T; wait || true
grep -q "|NOT_SELECTED|DEFERRED" "$fb" && [[ $(decisions $T8) = 0 ]] || die "C07 attempt: $(cat $fb)"
T9=$(mk 9); fa=$(mktemp); fb=$(mktemp)
bg_p OUT "begin; insert into backlink_outreach values ('8e000000-0000-4000-8000-000000000002','$WS','$(A 9)','20000000-0000-4000-8000-000000000001',1,now(),now()); select pg_sleep(1.5); commit;" "$fa"; holding OUT
bg_w AUTO_O "$(wcall_sql $T9 key-c07-0000000002)" "$fb"; retrying AUTO_O; wait || true
grep -q "|NOT_SELECTED|DEFERRED" "$fb" && [[ $(decisions $T9) = 0 ]] || die "C07 outreach: $(cat $fb)"
echo "PASS C07 concurrent NEW rows (an outreach attempt to A's address, a prior solicitation of A) inserted during the decision are waited for and exclude A: DEFERRED, no decision"

echo "=== C08 concurrent contact modification ==="
for mode in archive dnc email; do
  n=$((30 + $(echo "archive dnc email" | tr ' ' '\n' | grep -n "^$mode$" | cut -d: -f1))); T=$(mk $n); fa=$(mktemp); fb=$(mktemp)
  case $mode in
    archive) up="update backlink_contacts set archived_at=now(), contact_status='archived' where id='$(A $n)'";;
    dnc) up="update backlink_contacts set do_not_contact_at=now(), contact_status='do_not_contact' where id='$(A $n)'";;
    email) up="update backlink_contacts set email_normalized='changed$n@fixture.test' where id='$(A $n)'";;
  esac
  bg_p "UPD_$mode" "begin; $up; select pg_sleep(1.5); commit;" "$fa"; holding "UPD_$mode"
  bg_w "AUTO_$mode" "$(wcall_sql $T key-c08-$mode-00000001)" "$fb"; retrying "AUTO_$mode"; wait || true
  grep -q "|NOT_SELECTED|" "$fb" && [[ $(decisions $T) = 0 ]] || die "C08 $mode: $(cat $fb)"
done
echo "PASS C08 concurrent archival, opposition (do-not-contact) and address change of the would-be winner: waited for, never an AUTO_SELECTED on the old contact state"

echo "=== C09 contradictory observation / evidence expiring while waiting ==="
T13=$(mk 13); fa=$(mktemp); fb=$(mktemp)
bg_p OBS "begin; insert into backlink_contact_observations(id,workspace_id,domain_id,opportunity_id,contact_id,source_task_id,producer,source_url,observation_type,facts,contract_version,collected_at,fingerprint) values ('7e000000-0000-4000-8000-0000000009a1','$WS','10000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000001','$(A 13)','$T13','fixture','https://fixture.test/x','mailto','{\"value\":\"w13a@fixture.test\"}','contact-observation-sql-v1',now(),lpad('9a1',64,'0')); insert into backlink_contact_observation_context(observation_id,role_title,context_text,extractor_version,content_fingerprint,context_fingerprint) values ('7e000000-0000-4000-8000-0000000009a1','Marketing Manager','{\"email\":\"w13a@fixture.test\",\"jobTitle\":\"Marketing Manager\"}','contact-resolution-selection-v1',repeat('b',64),lpad('9a1',64,'0')); select pg_sleep(1.5); commit;" "$fa"; holding OBS
bg_w AUTO_C "$(wcall_sql $T13 key-c09-0000000001)" "$fb"; retrying AUTO_C; wait || true
grep -q "|NOT_SELECTED|DEFERRED" "$fb" && [[ $(decisions $T13) = 0 ]] || die "C09 contradictory observation: $(cat $fb) $(cat $fa)"
# evidence fresh at proposal time, expired once the protections are acquired (freshness recomputed with clock_timestamp AFTER the locks)
T14=$(mk 14 "interval '30 days' - interval '2 seconds'"); [[ $("${E[@]}" -Atc "select public.evaluate_backlink_contact_selection('$WS','$T14')->>'outcome'") = AUTO_SELECTED ]] || die "C09 precondition: must be fresh at proposal time"
fa=$(mktemp); fb=$(mktemp)
bg_p HOLD_EXP "begin; insert into backlink_email_suppressions values ('$WS','unrelated-c09@fixture.test'); select pg_sleep(2.6); commit;" "$fa"; holding HOLD_EXP
bg_w AUTO_E "$(wcall_sql $T14 key-c09-0000000002)" "$fb"; retrying AUTO_E; wait || true
grep -q "|NOT_SELECTED|DEFERRED" "$fb" && [[ $(decisions $T14) = 0 ]] || die "C09 expiry during the wait: $(cat $fb)"
echo "PASS C09 a contradictory observation inserted concurrently, and evidence that crosses the 30-day limit while the writer waits, both lead to DEFERRED (freshness recomputed with clock_timestamp() after the locks)"

echo "=== C10 falsification attempts ==="
[[ $("${P[@]}" -Atc "select pg_get_function_identity_arguments('public.record_authoritative_backlink_auto_contact_decision(uuid,uuid,text,text)'::regprocedure)") = "p_workspace uuid, p_task uuid, p_idempotency_key text, p_expected_snapshot_digest text" ]] || die "C10 signature"
[[ $("${P[@]}" -Atc "select count(*) from pg_proc where proname='record_authoritative_backlink_auto_contact_decision'") = 1 ]] || die "C10 overloads"
T15=$(mk 15)
r=$(call $T15 key-c10-0000000001 $(printf 'a%.0s' $(seq 1 64))); [[ $r = "|PRECONDITION_FAILED|AUTO_SELECTED|"* && $(decisions $T15) = 0 ]] || die "C10 forged precondition: $r"
r=$(call $T15 key-c10-0000000002 "not-a-digest"); [[ $r = *AUTO_CONTACT_WRITER_INVALID_INPUT* ]] || die "C10 malformed precondition: $r"
r=$(call $T15 key-c10-0000000003); IFS='|' read -r ID15 DISP OUT _ <<<"$r"; [[ $DISP = created ]] || die "C10 honest call: $r"
[[ $("${P[@]}" -Atc "select selected_contact_id||'|'||score from backlink_auto_contact_decisions where id='$ID15'") = "$(A 15)|100" ]] || die "C10 values must be PostgreSQL's"
echo "PASS C10 no score, margin or candidate parameter exists (single 4-argument signature, no overload); a forged precondition digest is refused (PRECONDITION_FAILED, nothing written), a malformed one is rejected; the recorded contact/score are PostgreSQL's"

echo "=== C11 permissions, cross-workspace, unauthorised identity, direct writes ==="
FN='public.record_authoritative_backlink_auto_contact_decision(uuid,uuid,text,text)'
for r in anon authenticated service_role norixo_contact_snapshot_reader norixo_contact_selection_evaluator norixo_auto_contact_decision_producer; do
  [[ $("${P[@]}" -Atc "select has_function_privilege('$r','$FN','execute')") = f ]] || die "C11 $r can execute the writer"
done
[[ $("${P[@]}" -Atc "select has_function_privilege('norixo_auto_contact_selection_writer','$FN','execute')") = t ]] || die "C11 writer login"
[[ $("${P[@]}" -Atc "select count(*) from information_schema.role_table_grants where grantee='norixo_auto_contact_selection_writer'") = 0 ]] || die "C11 writer table grants"
fail() { if "$@" >"$LOGS/negative.log" 2>&1; then die "expected refusal: $*"; fi; }
T16=$(mk 16)
fail "${P[@]}" -Atc "select * from public.record_authoritative_backlink_auto_contact_decision('$WS','$T16','key-c11-0000000001',null)"                 # superuser session_user
fail "${P[@]}" -U norixo_contact_selection_evaluator -Atc "select * from public.record_authoritative_backlink_auto_contact_decision('$WS','$T16','key-c11-0000000002',null)"
fail "${P[@]}" -U norixo_auto_contact_decision_producer -Atc "select * from public.record_authoritative_backlink_auto_contact_decision('$WS','$T16','key-c11-0000000003',null)"
fail "${W[@]}" -Atc "select * from public.record_authoritative_backlink_auto_contact_decision('$WS2','$T16','key-c11-0000000004',null)"
fail "${W[@]}" -Atc "insert into public.backlink_auto_contact_decisions(workspace_id) values ('$WS')"
fail "${W[@]}" -Atc "select count(*) from public.backlink_auto_contact_decisions"
fail "${W[@]}" -Atc "select public._backlink_contact_selection_evaluate_internal('$WS','$T16',now())"
fail "${W[@]}" -Atc "begin isolation level repeatable read; select * from public.record_authoritative_backlink_auto_contact_decision('$WS','$T16','key-c11-0000000005',null); commit;"
grep -q AUTO_CONTACT_WRITER_ISOLATION_UNSUPPORTED "$LOGS/negative.log" || die "C11 isolation refusal reason"
[[ $(decisions $T16) = 0 ]] || die "C11 something was written"
echo "PASS C11 only the dedicated writer login may call it (superuser, evaluator, old producer, API roles refused); cross-workspace refused; the writer has no table privilege (no direct read/insert), cannot reach the internal evaluator, and REPEATABLE READ / SERIALIZABLE callers are refused (snapshot would predate the locks)"

echo "=== C12 forced audit failure: full rollback ==="
T17=$(mk 17)
"${P[@]}" -c "create function public.__fail_audit() returns trigger language plpgsql as \$\$ begin raise exception 'SIMULATED_AUDIT_FAILURE'; end \$\$; create trigger __fail_audit before insert on backlink_auto_contact_decision_events for each row execute function public.__fail_audit();" >/dev/null
r=$(call $T17 key-c12-0000000001); [[ $r = *SIMULATED_AUDIT_FAILURE* ]] || die "C12 expected the audit failure: $r"
[[ $(decisions $T17) = 0 ]] || die "C12 NOT atomic: a decision survived the audit failure"
"${P[@]}" -c "drop trigger __fail_audit on backlink_auto_contact_decision_events; drop function public.__fail_audit();" >/dev/null
r=$(call $T17 key-c12-0000000001); [[ $r = *"|created|AUTO_SELECTED|"* && $(decisions $T17) = 1 ]] || die "C12 retry after repair: $r"
echo "PASS C12 an audit insert failure rolls back the decision entirely; the same key then succeeds once"

echo "=== C13 two concurrent automatic writes ==="
T18=$(mk 18); fa=$(mktemp); fb=$(mktemp)
bg_w AUTO_1 "begin; $(wcall_sql $T18 key-c13-0000000001); select pg_sleep(1.5); commit;" "$fa"; holding AUTO_1
bg_w AUTO_2 "$(wcall_sql $T18 key-c13-0000000002)" "$fb"; blocked AUTO_2; wait || true
grep -q "|created|AUTO_SELECTED" "$fa" && grep -q "|SOURCE_ALREADY_DECIDED|" "$fb" && nodeadlock "$fa" "$fb" || die "C13 different keys: $(cat $fa) / $(cat $fb)"
T19=$(mk 19); fa=$(mktemp); fb=$(mktemp)
bg_w AUTO_3 "begin; $(wcall_sql $T19 key-c13-0000000003); select pg_sleep(1.5); commit;" "$fa"; holding AUTO_3
bg_w AUTO_4 "$(wcall_sql $T19 key-c13-0000000003)" "$fb"; blocked AUTO_4; wait || true
id_a=$(cut -d'|' -f1 "$fa"); grep -q "^$id_a|replayed|AUTO_SELECTED" "$fb" || die "C13 same key: $(cat $fa) / $(cat $fb)"
[[ $(decisions $T18) = 1 && $(decisions $T19) = 1 ]] || die "C13 exactly one decision each"
echo "PASS C13 two concurrent automatic writers: the second is PROVEN blocked, then refused (different key) or given the same decision (same key); exactly one effective decision per source"

echo "=== C14 the old RPC stays closed ==="
OLD='public.record_backlink_auto_contact_decision(uuid,uuid,uuid,uuid,uuid,text,text,integer,jsonb,uuid[],text,text)'
for r in anon authenticated service_role norixo_auto_contact_decision_producer norixo_auto_contact_selection_writer norixo_contact_selection_evaluator norixo_contact_snapshot_reader; do
  [[ $("${P[@]}" -Atc "select has_function_privilege('$r','$OLD','execute')") = f ]] || die "C14 $r can execute the old writer"
done
fail "${P[@]}" -U norixo_auto_contact_decision_producer -Atc "select * from public.record_backlink_auto_contact_decision('$WS','$PROMO','20000000-0000-4000-8000-000000000001','$T16','$(A 16)','AUTO_SELECTED','auto-contact-selection-v1',100,'[]','{}','$(printf 'a%.0s' $(seq 1 64))','key-c14-0000000001')"
grep -qi "permission denied" "$LOGS/negative.log" || die "C14 refusal reason"
echo "PASS C14 the old caller-scored RPC is still not executable by any application role (including the old producer and the new writer): permission denied"

echo "=== bounded waits: controlled timeouts and no deadlock ==="
T20=$(mk 20); fa=$(mktemp); fb=$(mktemp)
bg_p ADV "begin; select pg_advisory_xact_lock(hashtextextended('backlink_contact_selection:source:$WS:$T20',0)); select pg_sleep(7); commit;" "$fa"; holding ADV
r=$(call $T20 key-tmo-0000000001); [[ $r = "|LOCK_TIMEOUT||" && $(decisions $T20) = 0 ]] || die "advisory wait must end in a controlled LOCK_TIMEOUT: $r"
wait || true
T21=$(mk 21); fa=$(mktemp)
bg_p ROWX "begin; insert into backlink_email_suppressions values ('$WS','unrelated-rowx@fixture.test'); select pg_sleep(4.5); commit;" "$fa"; holding ROWX
r=$(call $T21 key-tmo-0000000002); [[ $r = "|RETRY_LATER||" && $(decisions $T21) = 0 ]] || die "a busy fact table must end in RETRY_LATER: $r"
wait || true
# cycle attempt: T holds a fact-table write and then wants the writer's 'source' lock; the writer never waits for a table lock while holding
T22=$(mk 22); fa=$(mktemp); fb=$(mktemp)
bg_p CYCLE "begin; insert into backlink_email_suppressions values ('$WS','unrelated-cycle@fixture.test'); select pg_sleep(1); select pg_advisory_xact_lock(hashtextextended('backlink_contact_selection:source:$WS:$T22',0)); commit;" "$fa"; holding CYCLE
bg_w AUTO_CY "$(wcall_sql $T22 key-cyc-0000000001)" "$fb"; retrying AUTO_CY
wait || true
nodeadlock "$fa" "$fb" || die "deadlock reported: $(cat $fa) / $(cat $fb)"
grep -qE "\|(RETRY_LATER|created|NOT_SELECTED)\|" "$fb" || die "cycle attempt: unexpected writer result $(cat $fb)"
[[ $("${P[@]}" -Atc "select count(*) from backlink_email_suppressions where email_normalized='unrelated-cycle@fixture.test'") = 1 ]] || die "the other transaction must have completed"
echo "PASS controlled waits: a held 'source' lock ends in LOCK_TIMEOUT (lock_timeout 5 s, nothing written), a long-busy fact table ends in RETRY_LATER (bounded NOWAIT retries, nothing written), and a crossing lock order completes WITHOUT any deadlock (the writer never waits for a table lock while holding one)"

echo "=== no downstream effect ==="
[[ $("${P[@]}" -Atc "select (select count(*) from automation_runs)||'|'||(select count(*) from backlink_campaigns)||'|'||(select count(*) from backlink_contact_selection_events where decision_id in (select id from backlink_contact_selection_decisions where decided_by<>'$ADMIN'))") = "1|0|0" ]] || die "downstream objects created"
[[ $("${P[@]}" -Atc "select count(*) from automation_tasks where task_kind<>'backlinks.contact_resolution'") = 0 ]] || die "a downstream task was created"
echo "PASS no run, no downstream task, no campaign; outreach/attempt rows exist only where the tests inserted them as concurrent facts"
echo 'ALL R3-C2 WRITER TESTS PASSED'
