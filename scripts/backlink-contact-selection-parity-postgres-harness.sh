#!/usr/bin/env bash
set -euo pipefail
umask 077
unset DATABASE_URL LOCAL_DB_URL PGHOST PGHOSTADDR PGSERVICE PGSERVICEFILE PGDATABASE PGUSER PGPORT PGPASSWORD PGPASSFILE PGOPTIONS PGSSLMODE
# a validation run never rewrites the parity lock and never shrinks the matrix
unset PARITY_LOCK_UPDATE PARITY_RANDOM PARITY_RANDOM_B
PG_BIN=/usr/local/opt/postgresql@16/bin
ROOT=$(cd "$(dirname "$0")/.." && pwd -P)
TASK_DIR=$(mktemp -d /private/tmp/norixo-parity.XXXXXXXX)
mkdir "$TASK_DIR/socket"
PARITY_DONE=no
cleanup() {
  local rc=$?
  "$PG_BIN/pg_ctl" -D "$TASK_DIR/data" -m fast -w stop >/dev/null 2>&1 || true
  # keep the server log, then remove ONLY the directory this very run created (the disk is nearly full)
  [[ -f "$TASK_DIR/server.log" && -d "${PARITY_LOG_DIR:-/nonexistent}" ]] && cp "$TASK_DIR/server.log" "$PARITY_LOG_DIR/postgres-server.log" || true
  case "$TASK_DIR" in /private/tmp/norixo-parity.*) rm -rf "$TASK_DIR";; esac
  # bash 3.2 can leave 0 after an unbound variable: an incomplete run never exits 0
  if [[ $rc -eq 0 && $PARITY_DONE != yes ]]; then echo 'FAIL parity harness incomplete'; rc=1; fi
  exit "$rc"
}
trap cleanup EXIT
LOGS=${PARITY_LOG_DIR:?PARITY_LOG_DIR required}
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
create role norixo_contact_snapshot_reader login nosuperuser nobypassrls; create role norixo_contact_selection_evaluator login nosuperuser nobypassrls;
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
echo "PASS the evaluator migration added exactly 5 functions and changed NO table grant, NO column grant and NO ACL/owner/security of any existing function (no service_role widening, no RLS change)"
# ALT-01-B: the real mailbox verification table, then the canonical undeliverable exclusion + registry (re-issued eligibility)
"${P[@]}" -f "$ROOT/supabase/migrations/20260924000000_add_backlink_contact_mailbox_verifications.sql" >/dev/null
"${P[@]}" -f "$ROOT/supabase/migrations/20261203000000_add_canonical_mailbox_undeliverable_exclusion.sql" >/dev/null
echo "PASS ALT-01-B canonical exclusion migration applied on top of the evaluator"

"${P[@]}" <<'SQL'
insert into backlink_contact_observations(id,workspace_id,domain_id,opportunity_id,contact_id,source_task_id,producer,source_url,observation_type,facts,contract_version,collected_at,fingerprint)
values('70000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000001','30000000-0000-4000-8000-000000000001','40000000-0000-4000-8000-000000000001','fixture','https://fixture.test/','mailto','{"value":"synthetic@fixture.test"}','contact-observation-sql-v1',now(),repeat('a',64));
insert into backlink_contact_observation_context(observation_id,role_title,context_text,extractor_version,content_fingerprint,context_fingerprint)
values('70000000-0000-4000-8000-000000000001','Editor','{"email":"synthetic@fixture.test","jobTitle":"Editor","organizationUrl":"https://fixture.test","subjectUrl":"https://fixture.test/article"}','contact-resolution-selection-v1',repeat('b',64),repeat('c',64));
insert into backlink_email_suppressions values('00000000-0000-4000-8000-000000000001','editor2@fixture.test');
SQL

echo "PASS fixtures + canonical migrations (incl. writer closure and the new evaluator) applied"
R=("${P[@]}" -U norixo_contact_snapshot_reader)
E=("${P[@]}" -U norixo_contact_selection_evaluator)
WS=00000000-0000-4000-8000-000000000001; TASK=40000000-0000-4000-8000-000000000001

echo "=== signature, ACL, identity ==="
[[ $("${P[@]}" -Atc "select count(*) from pg_proc where proname='evaluate_backlink_contact_selection' and pronargs=2 and pg_get_function_arguments(oid)='p_workspace uuid, p_task uuid'") = 1 ]] || { echo 'FAIL signature'; exit 1; }
[[ $("${P[@]}" -Atc "select prosecdef::text||'|'||provolatile::text||'|'||array_to_string(proconfig,',') from pg_proc where proname='evaluate_backlink_contact_selection'") = 'true|s|search_path=""' ]] || { echo 'FAIL security/volatility/search_path'; exit 1; }
for fn in 'public.evaluate_backlink_contact_selection(uuid,uuid)' 'public._backlink_contact_selection_evaluate_internal(uuid,uuid,timestamptz)' 'public._backlink_contact_selection_snapshot_internal(uuid,uuid,timestamptz)' 'public._backlink_contact_selection_policy_internal()' 'public._backlink_contact_selection_https_host(text)'; do
  for r in anon authenticated service_role norixo_contact_snapshot_reader; do
    [[ $("${P[@]}" -Atc "select has_function_privilege('$r','$fn','execute')") = f ]] || { echo "FAIL $r can execute $fn"; exit 1; }
  done
done
[[ $("${P[@]}" -Atc "select has_function_privilege('norixo_contact_selection_evaluator','public.evaluate_backlink_contact_selection(uuid,uuid)','execute')") = t ]] || { echo 'FAIL evaluator cannot execute its function'; exit 1; }
[[ $("${P[@]}" -Atc "select has_function_privilege('norixo_contact_selection_evaluator','public._backlink_contact_selection_evaluate_internal(uuid,uuid,timestamptz)','execute')") = f ]] || { echo 'FAIL evaluator reaches the internal core'; exit 1; }
# no global SELECT: the evaluator login owns no table privilege at all
[[ $("${P[@]}" -Atc "select count(*) from information_schema.role_table_grants where grantee='norixo_contact_selection_evaluator'") = 0 ]] || { echo 'FAIL table grants exist for the evaluator login'; exit 1; }
for tbl in backlink_contacts backlink_contact_observations backlink_contact_observation_context automation_tasks backlink_email_suppressions backlink_outreach; do
  [[ $("${P[@]}" -Atc "select has_table_privilege('norixo_contact_selection_evaluator','public.$tbl','select')") = f ]] || { echo "FAIL evaluator can SELECT $tbl"; exit 1; }
done
echo "PASS exactly one 2-argument signature (no score/margin/candidate parameter), SECURITY DEFINER, STABLE, search_path='', executable by the dedicated login only; internals executable by nobody; no table privilege for the evaluator login"

echo "=== legacy writer stays closed ==="
W='public.record_backlink_auto_contact_decision(uuid,uuid,uuid,uuid,uuid,text,text,integer,jsonb,uuid[],text,text)'
for r in anon authenticated service_role norixo_contact_snapshot_reader norixo_contact_selection_evaluator; do
  [[ $("${P[@]}" -Atc "select has_function_privilege('$r','$W','execute')") = f ]] || { echo "FAIL $r can execute the old writer"; exit 1; }
done
echo "PASS the old record_backlink_auto_contact_decision stays closed for every API/evaluator/snapshot role (R3-C closure intact; no new writer created)"

echo "=== public function: identity checks and behaviour ==="
fail() { if "$@" >"$LOGS/negative.log" 2>&1; then echo 'FAIL expected refusal'; exit 1; fi; }
CALL="select public.evaluate_backlink_contact_selection('$WS','$TASK')"
fail "${P[@]}" -Atc "$CALL"                              # superuser session_user is not the dedicated login
fail "${P[@]}" -U authenticated -Atc "$CALL"
fail "${P[@]}" -U anon -Atc "$CALL"
fail "${P[@]}" -U service_role -Atc "$CALL"
fail "${R[@]}" -Atc "$CALL"                              # the snapshot reader login cannot evaluate either
fail "${E[@]}" -Atc "select public.read_backlink_contact_selection_snapshot('$WS','$TASK')"   # nor does the evaluator read raw snapshots
fail "${E[@]}" -Atc "select public._backlink_contact_selection_evaluate_internal('$WS','$TASK',now())"
fail "${E[@]}" -Atc "select public.evaluate_backlink_contact_selection(null,'$TASK')"
out=$("${E[@]}" -Atc "$CALL")
python3 - "$out" <<'PYTEST'
import json,sys,datetime
x=json.loads(sys.argv[1])
assert x['outcome']=='AUTO_SELECTED' and x['policyVersion']=='auto-contact-selection-v1', x
assert x['selectedContactId']=='30000000-0000-4000-8000-000000000001', x
a={r['contactId']:r for r in x['assessments']}
assert a['30000000-0000-4000-8000-000000000001']['score']==100 and a['30000000-0000-4000-8000-000000000002']['reasons']==['CONTACT_INELIGIBLE'], x
assert x['minScore']==85 and x['minMargin']==20 and x['maxEvidenceAgeDays']==30 and len(x['snapshotDigest'])==64, x
ref=datetime.datetime.fromisoformat(x['referenceTime'].replace('Z','+00:00')); now=datetime.datetime.now(datetime.timezone.utc)
assert abs((now-ref).total_seconds())<120, 'reference time must be the statement time'
PYTEST
echo "PASS only the dedicated login evaluates; other roles, the snapshot reader, null input and the internal core are refused; the answer is audit-complete (policy version, thresholds, scores, reasons, digest, statement-time reference)"
[[ $("${E[@]}" -Atc "select public.evaluate_backlink_contact_selection('00000000-0000-4000-8000-000000000002','$TASK')::jsonb->'reasonCodes'->>0") = CANONICAL_READ_FAILED ]] || { echo 'FAIL cross-workspace must defer'; exit 1; }
echo "PASS cross-workspace / wrong-scope request returns DEFERRED CANONICAL_READ_FAILED"

echo "=== differential bench: PostgreSQL versus TypeScript R1 on identical canonical data and reference time ==="
# ALT-01-C: the matrix evaluates the EFFECTIVE functions. The checks below read the catalogue of this instance, never the files.
# The ALT-01-C harness derives a copy of this file that installs C just before the line above: then only the checks apply.
if [[ $("${P[@]}" -Atc "select to_regclass('public.backlink_auto_contact_continuations') is null") = t ]]; then
  "${P[@]}" -c "create role norixo_auto_contact_selection_writer login nosuperuser nobypassrls; create table public.automation_workspace_controls(workspace_id uuid,backlinks_enabled boolean,backlink_autonomy_enabled boolean,disabled_reason text)" >/dev/null
  for migration in 20261202800000_add_auto_contact_selection_orchestration.sql 20261202900000_add_auto_contact_decision_resume_lifecycle.sql 20261203100000_refine_auto_contact_resume_classification.sql 20261203200000_add_auto_contact_continuation.sql; do
    "${P[@]}" -f "$ROOT/supabase/migrations/$migration" >/dev/null || { echo "FAIL ALT-01-C installation: $migration"; exit 1; }
    echo "PASS applied $migration"
  done
else
  echo "INFO ALT-01-C objects already present before this step"
fi
effective() { [[ $("${P[@]}" -Atc "$2") = t ]] || { echo "FAIL ALT-01-C not effective: $1"; exit 1; }; echo "PASS ALT-01-C effective: $1"; }
effective 'continuation registry, lineage columns and lineage guard' "select to_regclass('public.backlink_auto_contact_continuations') is not null and (select count(*) from pg_attribute where attrelid='public.backlink_auto_contact_decisions'::regclass and attname in ('supersedes_decision_id','chain_depth') and not attisdropped)=2 and exists(select 1 from pg_trigger where tgrelid='public.backlink_auto_contact_decisions'::regclass and tgname='trg_backlink_auto_contact_lineage_guard' and tgenabled='O')"
effective 'anchored four-argument functions and context helpers' "select to_regprocedure('public._backlink_contact_selection_snapshot_internal(uuid,uuid,timestamptz,uuid)') is not null and to_regprocedure('public._backlink_contact_selection_evaluate_internal(uuid,uuid,timestamptz,uuid)') is not null and to_regprocedure('public._backlink_contact_selection_context_internal(uuid,uuid,uuid)') is not null and to_regprocedure('public._backlink_contact_selection_resume_anchor_internal(uuid,uuid)') is not null"
effective 'historical three-argument entry points are wrappers over the anchored forms' "select count(*)=2 from pg_proc p join pg_language l on l.oid=p.prolang where l.lanname='sql' and ((p.oid=to_regprocedure('public._backlink_contact_selection_snapshot_internal(uuid,uuid,timestamptz)') and strpos(p.prosrc,'public._backlink_contact_selection_snapshot_internal(p_workspace,p_task,p_now,NULL::uuid)')>0) or (p.oid=to_regprocedure('public._backlink_contact_selection_evaluate_internal(uuid,uuid,timestamptz)') and strpos(p.prosrc,'public._backlink_contact_selection_evaluate_internal(p_workspace,p_task,p_now,NULL::uuid)')>0))"
effective 'public signatures preserved' "select to_regprocedure('public.evaluate_backlink_contact_selection(uuid,uuid)') is not null and to_regprocedure('public.read_backlink_contact_selection_snapshot(uuid,uuid)') is not null"
effective 'renamed internal writer, no truncated former name' "select to_regprocedure('public._record_authoritative_auto_contact_continuation_internal(uuid,uuid)') is not null and not exists(select 1 from pg_proc where proname like '\_record\_authoritative\_backlink\_auto\_contact\_continuation%')"
effective 'ACL inventory 53 = 42 functions, 8 tables, 3 sequences, 18 writer RPCs' "select count(*)=53 and count(*) filter (where object_kind='function')=42 and count(*) filter (where object_kind='table')=8 and count(*) filter (where object_kind='sequence')=3 and count(*) filter (where writer_rpc)=18 from public._backlink_auto_contact_continuation_expected_objects()"
effective 'every inventoried object found in the catalogue' "select (select count(*) from public._backlink_auto_contact_continuation_protected_objects())=53 and not exists(select 1 from public._backlink_auto_contact_continuation_expected_objects() e where not exists(select 1 from public._backlink_auto_contact_continuation_protected_objects() o where o.object_kind=e.object_kind and o.object_name=e.object_identity))"
"${P[@]}" -Atc 'select public._backlink_auto_contact_continuation_assert_acl()' >/dev/null || { echo 'FAIL ALT-01-C not effective: ACL assertion'; exit 1; }
echo "PASS ALT-01-C effective: existing ACL assertion"
# AUTO-CONTACT: re-issued canonical eligibility (a contact without any address is ineligible), on top of ALT-01-C.
"${P[@]}" -f "$ROOT/supabase/migrations/20261211090000_treat_email_less_contact_candidates_as_ineligible.sql" >/dev/null
"${P[@]}" -Atc 'select public._backlink_auto_contact_continuation_assert_acl()' >/dev/null || { echo 'FAIL ACL assertion after the e-mail-less migration'; exit 1; }
echo "PASS e-mail-less eligibility migration applied, ACL assertion green"
# runtime proof: count the calls that reach the anchored evaluator while the matrix runs
"${P[@]}" -c "alter database postgres set track_functions = 'pl'" >/dev/null
anchored_calls() { "${P[@]}" -Atc "select pg_sleep(0.5)" >/dev/null; "${P[@]}" -Atc "select coalesce(pg_stat_get_function_calls(to_regprocedure('public._backlink_contact_selection_evaluate_internal(uuid,uuid,timestamptz,uuid)')),0)"; }
calls_before=$(anchored_calls)
TEST_PG_SOCKET="$TASK_DIR/socket" TEST_PG_PORT=55432 node --import "$ROOT/node_modules/tsx/dist/loader.mjs" "$ROOT/scripts/backlink-contact-selection-parity.test.ts" 2>&1 | tee "$LOGS/parity-bench.log"
[[ ${PIPESTATUS[0]} = 0 ]] || { echo 'FAIL parity bench'; exit 1; }
for expected in 'BENCH-HISTORICAL total=282 identical=282 declaredConservative=0 permissive=0 different=0' 'BENCH total=364 identical=364 declaredConservative=0 permissive=0 different=0'; do
  grep -qxF "$expected" "$LOGS/parity-bench.log" || { echo "FAIL expected bench result missing: $expected"; exit 1; }
done
anchored=$(( $(anchored_calls) - calls_before ))
[[ $anchored -ge 364 ]] || { echo "FAIL only $anchored calls reached the ALT-01-C evaluator during the matrix"; exit 1; }
"${P[@]}" -Atc 'select public._backlink_auto_contact_continuation_assert_acl()' >/dev/null || { echo 'FAIL ACL assertion after the matrix'; exit 1; }
echo "PASS 364/364 identical (282 historical, 82 ALT-01-B and e-mail-less) evaluated with ALT-01-C installed: $anchored calls reached the anchored evaluator"

echo "=== no side effect: the evaluator never records anything ==="
SNAP="select md5(coalesce((select jsonb_agg(to_jsonb(t) order by to_jsonb(t)::text)::text from automation_runs t),'')||coalesce((select jsonb_agg(to_jsonb(t) order by to_jsonb(t)::text)::text from automation_tasks t),'')||coalesce((select jsonb_agg(to_jsonb(t) order by to_jsonb(t)::text)::text from backlink_campaigns t),'')||coalesce((select jsonb_agg(to_jsonb(t) order by to_jsonb(t)::text)::text from backlink_outreach t),'')||coalesce((select jsonb_agg(to_jsonb(t) order by to_jsonb(t)::text)::text from backlink_outreach_attempts t),'')||coalesce((select jsonb_agg(to_jsonb(t) order by to_jsonb(t)::text)::text from backlink_contact_selection_decisions t),'')||coalesce((select jsonb_agg(to_jsonb(t) order by to_jsonb(t)::text)::text from backlink_contact_selection_events t),'')||coalesce((select jsonb_agg(to_jsonb(t) order by to_jsonb(t)::text)::text from backlink_auto_contact_decisions t),'')||coalesce((select jsonb_agg(to_jsonb(t) order by to_jsonb(t)::text)::text from backlink_auto_contact_decision_events t),'')||coalesce((select jsonb_agg(to_jsonb(t) order by to_jsonb(t)::text)::text from backlink_auto_contact_decision_refusals t),'')||coalesce((select jsonb_agg(to_jsonb(t) order by to_jsonb(t)::text)::text from backlink_contacts t),'')||coalesce((select jsonb_agg(to_jsonb(t) order by to_jsonb(t)::text)::text from backlink_contact_observations t),''))"
COUNTS="select (select count(*) from backlink_contact_selection_decisions)||'|'||(select count(*) from backlink_auto_contact_decisions)||'|'||(select count(*) from automation_runs)||'|'||(select count(*) from backlink_campaigns)||'|'||(select count(*) from backlink_outreach_attempts)"
before=$("${P[@]}" -Atc "$SNAP"); counts_before=$("${P[@]}" -Atc "$COUNTS")
for i in $(seq 1 25); do "${E[@]}" -Atc "$CALL" >/dev/null; done
for t in $("${P[@]}" -Atc "select id from automation_tasks where id::text like '4f%' order by id limit 15"); do "${E[@]}" -Atc "select public.evaluate_backlink_contact_selection('$WS','$t')" >/dev/null; done
[[ $("${P[@]}" -Atc "$SNAP") = "$before" ]] || { echo 'FAIL evaluation changed canonical data'; exit 1; }
[[ $("${P[@]}" -Atc "$COUNTS") = "$counts_before" ]] || { echo 'FAIL downstream counts changed'; exit 1; }
echo "PASS 40 evaluations changed nothing; counts decisions|auto_decisions|runs|campaigns|attempts = $counts_before (no decision, run, task, campaign, reservation or attempt created)"
echo "=== non-regression lock (evaluator sources and policy constants) ==="
node --import "$ROOT/node_modules/tsx/dist/loader.mjs" "$ROOT/scripts/backlink-contact-selection-parity-lock.test.ts" 2>&1 | tee "$LOGS/parity-lock.log"
[[ ${PIPESTATUS[0]} = 0 ]] || { echo 'FAIL parity lock'; exit 1; }
PARITY_DONE=yes
echo 'ALL R3-C1 PARITY TESTS PASSED'
