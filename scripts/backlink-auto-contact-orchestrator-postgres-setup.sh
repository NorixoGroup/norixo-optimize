# Shared setup of the AUTO-CONTACT orchestrator PostgreSQL harnesses (ORCHESTRATOR-01 O01-O16, ORCHESTRATOR-02 R01-R16).
# SOURCED by them (never executed alone): disposable PostgreSQL 16, real migrations, fixture factory and helpers.
set -euo pipefail
umask 077
unset DATABASE_URL LOCAL_DB_URL PGHOST PGHOSTADDR PGSERVICE PGSERVICEFILE PGDATABASE PGUSER PGPORT PGPASSWORD PGPASSFILE PGOPTIONS PGSSLMODE
export LC_ALL=en_US.UTF-8
PG_BIN=/usr/local/opt/postgresql@16/bin
ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)
LOGS=${ORCH_LOG_DIR:?ORCH_LOG_DIR required}
TASK_DIR=$(mktemp -d /private/tmp/norixo-auto-orch.XXXXXXXX)
mkdir "$TASK_DIR/socket"
cleanup() {
  "$PG_BIN/pg_ctl" -D "$TASK_DIR/data" -m fast -w stop >/dev/null 2>&1 || true
  [[ -f "$TASK_DIR/server.log" && -d "$LOGS" ]] && cp "$TASK_DIR/server.log" "$LOGS/postgres-server.log" || true
  case "$TASK_DIR" in /private/tmp/norixo-auto-orch.*) rm -rf "$TASK_DIR";; esac
}
trap cleanup EXIT
"$PG_BIN/initdb" -D "$TASK_DIR/data" --auth=trust --no-instructions >/dev/null
"$PG_BIN/pg_ctl" -D "$TASK_DIR/data" -l "$TASK_DIR/server.log" -o "-p 55432 -k $TASK_DIR/socket -c listen_addresses=''" -w start >/dev/null
P=("$PG_BIN/psql" -X -q -v ON_ERROR_STOP=1 -h "$TASK_DIR/socket" -p 55432 -d postgres)
[[ $("${P[@]}" -Atc 'show data_directory') = "$TASK_DIR/data" && $("${P[@]}" -Atc 'show port') = 55432 && -z $("${P[@]}" -Atc 'show listen_addresses') ]] || exit 1
echo "PASS isolated $TASK_DIR/data port=55432 no TCP ($("${P[@]}" -Atc 'show server_version'))"
die() { echo "FAIL $*"; exit 1; }
M() { "${P[@]}" -f "$ROOT/supabase/migrations/$1" >/dev/null; }

# ---- minimal platform stubs (auth, workspaces), then the REAL automation tables ----
"${P[@]}" >/dev/null <<'SQL'
create role anon; create role authenticated; create role service_role;
create role norixo_contact_eligibility_reader login nosuperuser nobypassrls; create role norixo_contact_snapshot_reader login nosuperuser nobypassrls;
create role norixo_contact_selection_evaluator login nosuperuser nobypassrls; create role norixo_auto_contact_selection_writer login nosuperuser nobypassrls;
create role norixo_auto_contact_decision_producer login nosuperuser nobypassrls;
create schema auth; grant usage on schema auth to authenticated;
create table auth.users(id uuid primary key);
create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
create table public.workspaces(id uuid primary key);
create table public.workspace_members(workspace_id uuid, user_id uuid);
create function public.is_workspace_member(uuid) returns boolean language sql stable as $$ select false $$;
create function public.is_workspace_admin_or_owner(uuid) returns boolean language sql stable as $$ select auth.uid() = '0000aaaa-0000-4000-8000-00000000aaaa'::uuid $$;
create function public.is_norixo_private_admin() returns boolean language sql stable as $$ select auth.uid() = '0000aaaa-0000-4000-8000-00000000aaaa'::uuid $$;
create function public.set_backlink_foundation_updated_at() returns trigger language plpgsql as $$ begin new.updated_at = now(); return new; end $$;
create schema extensions; create extension pgcrypto schema extensions; grant usage on schema extensions to authenticated;
insert into auth.users values ('0000aaaa-0000-4000-8000-00000000aaaa');
insert into public.workspaces values ('00000000-0000-4000-8000-000000000001'), ('00000000-0000-4000-8000-000000000002');
SQL
M 20260803010000_create_automation_runs.sql
M 20260803020000_create_automation_tasks.sql
M 20260803030000_add_automation_task_dependencies.sql
M 20260816000000_remove_automation_workspace_controls_dry_run_only_true_check.sql
M 20260921000000_add_backlink_autonomy_workspace_control.sql
# SIMULATED Supabase default privileges: the service_role path the existing human resume already uses for runs/tasks/controls
"${P[@]}" -c "alter role service_role bypassrls; grant select, insert on public.automation_runs, public.automation_tasks, public.automation_workspace_controls to service_role" >/dev/null

# ---- simplified backlink fact tables (same fixture shape as the R3-C1/R3-C2 harnesses) ----
"${P[@]}" >/dev/null <<'SQL'
create table backlink_domains(id uuid primary key, workspace_id uuid, archived_at timestamptz, hostname text);
create table backlink_opportunities(id uuid primary key, workspace_id uuid, domain_id uuid, archived_at timestamptz, target_page_url text, page_type text, opportunity_type text);
create table backlink_contacts(id uuid primary key, workspace_id uuid, domain_id uuid, email_normalized text, contact_status text, archived_at timestamptz, do_not_contact_at timestamptz);
create table backlink_email_suppressions(workspace_id uuid, email_normalized text);
create table backlink_outreach(id uuid primary key, workspace_id uuid, contact_id uuid, opportunity_id uuid, current_attempt int, first_contact_at timestamptz, last_attempt_at timestamptz);
create table backlink_outreach_attempts(id uuid primary key, workspace_id uuid, outreach_id uuid, recipient text);
create table backlink_promotion_applications(id uuid primary key, workspace_id uuid, domain_id uuid, opportunity_id uuid);
insert into backlink_domains values ('10000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000001',null,'fixture.test');
insert into backlink_opportunities values ('20000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000001',null,'https://fixture.test/article','Blog Article','editorial');
insert into backlink_promotion_applications values ('50000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000001');
SQL
M 20261202090000_add_backlink_contact_observations.sql
M 20261202200000_add_backlink_contact_observation_context.sql
M 20261202300000_add_canonical_contact_eligibility.sql
M 20261202400000_add_contact_selection_snapshot.sql
M 20260728000400_create_backlink_campaigns.sql
M 20261110100000_add_backlink_contact_selection_decisions.sql
M 20261202100000_add_backlink_auto_contact_decisions.sql
M 20260828120000_add_backlink_outreach_approval_aware_initial_attempt_reservation.sql
M 20261202500000_close_unsafe_contact_selection_writer.sql
M 20261202600000_add_contact_selection_authoritative_evaluator.sql
M 20261202700000_add_authoritative_auto_contact_decision_writer.sql
grants() { "${P[@]}" -Atc "select grantee||'|'||table_name||'|'||privilege_type from information_schema.role_table_grants where table_schema='public' and table_name<>'backlink_auto_contact_selection_attempts' order by 1"; }
fnacl() { "${P[@]}" -Atc "select p.oid::regprocedure::text||'|'||coalesce(p.proacl::text,'')||'|'||p.prosecdef::text from pg_proc p where p.pronamespace='public'::regnamespace order by 1"; }
grants > "$TASK_DIR/g0"; fnacl > "$TASK_DIR/f0"
M 20261202800000_add_auto_contact_selection_orchestration.sql
grants > "$TASK_DIR/g1"; fnacl > "$TASK_DIR/f1"
cmp -s "$TASK_DIR/g0" "$TASK_DIR/g1" || die "the orchestration migration changed an existing table grant"
[[ -z $(comm -23 <(sort "$TASK_DIR/f0") <(sort "$TASK_DIR/f1")) ]] || die "the orchestration migration changed an existing function ACL/security"
[[ $(comm -13 <(sort "$TASK_DIR/f0") <(sort "$TASK_DIR/f1") | grep -c .) = 5 ]] || die "the orchestration migration must add exactly 5 functions"
tg=$("${P[@]}" -Atc "select coalesce(string_agg(grantee||':'||privilege_type,','),'') from information_schema.role_table_grants where table_name='backlink_auto_contact_selection_attempts' and grantee<>current_user")
[[ -z $tg ]] || die "attempt table must not be granted: $tg"
echo "PASS real automation migrations + contact/decision/evaluator/writer migrations + orchestration migration applied (5 new functions, no existing grant/ACL changed, attempt table granted to nobody)"
grants2() { "${P[@]}" -Atc "select grantee||'|'||table_name||'|'||privilege_type from information_schema.role_table_grants where table_schema='public' and table_name not in ('backlink_auto_contact_selection_attempts','backlink_auto_contact_decision_resumes','backlink_auto_contact_decision_resume_events') order by 1"; }
grants2 > "$TASK_DIR/g2"; fnacl > "$TASK_DIR/f2"
M 20261202900000_add_auto_contact_decision_resume_lifecycle.sql
grants2 > "$TASK_DIR/g3"; fnacl > "$TASK_DIR/f3"
cmp -s "$TASK_DIR/g2" "$TASK_DIR/g3" || die "the lifecycle migration changed an existing table grant"
[[ -z $(comm -23 <(sort "$TASK_DIR/f2") <(sort "$TASK_DIR/f3")) ]] || die "the lifecycle migration changed an existing function ACL/security"
[[ $(comm -13 <(sort "$TASK_DIR/f2") <(sort "$TASK_DIR/f3") | grep -c .) = 7 ]] || die "the lifecycle migration must add exactly 7 functions"
tg=$("${P[@]}" -Atc "select coalesce(string_agg(grantee||':'||privilege_type,','),'') from information_schema.role_table_grants where table_name in ('backlink_auto_contact_decision_resumes','backlink_auto_contact_decision_resume_events') and grantee<>current_user")
[[ -z $tg ]] || die "lifecycle tables must not be granted: $tg"
echo "PASS lifecycle migration applied (7 new functions, no existing grant/ACL changed, lifecycle tables granted to nobody)"

WS=00000000-0000-4000-8000-000000000001; WS2=00000000-0000-4000-8000-000000000002; PROMO=50000000-0000-4000-8000-000000000001; ADMIN=0000aaaa-0000-4000-8000-00000000aaaa
OPP=20000000-0000-4000-8000-000000000001
"${P[@]}" >/dev/null <<'SQL'
insert into automation_workspace_controls(workspace_id, backlinks_enabled, backlink_autonomy_enabled) values ('00000000-0000-4000-8000-000000000001', true, true), ('00000000-0000-4000-8000-000000000002', true, true);
-- scenario factory (test-only, superuser): a COMPLETED autonomy run whose COMPLETED contact-resolution task found contacts.
--   ok: A (editor, proven relevance -> 100) and B (editor -> 80); tie: two contacts like B (80/80); single: A only
create function public.__mk(p_n int, p_kind text default 'ok', p_age interval default '1 hour') returns uuid language plpgsql as $$
declare t uuid := ('4e000000-0000-4000-8000-' || lpad(to_hex(p_n), 12, '0'))::uuid;
  r uuid := ('6e000000-0000-4000-8000-' || lpad(to_hex(p_n), 12, '0'))::uuid;
  a uuid := ('3e000000-0000-4000-8000-' || lpad(to_hex(p_n * 10 + 1), 12, '0'))::uuid;
  b uuid := ('3e000000-0000-4000-8000-' || lpad(to_hex(p_n * 10 + 2), 12, '0'))::uuid;
  oa uuid := ('7e000000-0000-4000-8000-' || lpad(to_hex(p_n * 10 + 1), 12, '0'))::uuid;
  ob uuid := ('7e000000-0000-4000-8000-' || lpad(to_hex(p_n * 10 + 2), 12, '0'))::uuid;
  ea text := 'w' || p_n || 'a@fixture.test'; eb text := 'w' || p_n || 'b@fixture.test';
  ws uuid := '00000000-0000-4000-8000-000000000001'; d uuid := '10000000-0000-4000-8000-000000000001'; o uuid := '20000000-0000-4000-8000-000000000001';
  ids jsonb := case when p_kind = 'single' then jsonb_build_array(a) else jsonb_build_array(a, b) end;
begin
  insert into automation_runs(id, workspace_id, system, run_kind, idempotency_key, status, trigger_source, scheduled_at, started_at)
    values (r, ws, 'backlinks', 'backlinks.autonomy', 'fixture-source-' || p_n, 'running', 'internal', now(), now());
  insert into automation_tasks(id, workspace_id, run_id, system, task_kind, task_key, status, scheduled_at, available_at, started_at, completed_at, input, output)
    values (t, ws, r, 'backlinks', 'backlinks.contact_resolution', 'contact-resolution:' || p_n, 'completed', now(), now(), now(), now(),
      jsonb_build_object('promotionApplicationId','50000000-0000-4000-8000-000000000001','domainId',d,'opportunityId',o),
      jsonb_build_object('createdContactIds', ids, 'existingContactIds', '[]'::jsonb));
  update automation_runs set status = 'completed', completed_at = now() where id = r;
  insert into backlink_contacts values (a, ws, d, ea, 'unverified', null, null);
  insert into backlink_contact_observations(id,workspace_id,domain_id,opportunity_id,contact_id,source_task_id,producer,source_url,observation_type,facts,contract_version,collected_at,fingerprint)
    values (oa, ws, d, o, a, t, 'fixture', 'https://fixture.test/team', 'mailto', jsonb_build_object('value', ea), 'contact-observation-sql-v1', clock_timestamp() - p_age, lpad(to_hex(p_n * 10 + 1), 64, '0'));
  insert into backlink_contact_observation_context(observation_id,role_title,context_text,extractor_version,content_fingerprint,context_fingerprint)
    values (oa, 'Editor', case when p_kind = 'tie' then jsonb_build_object('email', ea, 'jobTitle', 'Editor')
      else jsonb_build_object('email', ea, 'jobTitle', 'Editor', 'organizationUrl', 'https://fixture.test', 'subjectUrl', 'https://fixture.test/article') end::text,
      'contact-resolution-selection-v1', repeat('b', 64), lpad(to_hex(p_n * 10 + 1), 64, '0'));
  if p_kind <> 'single' then
    insert into backlink_contacts values (b, ws, d, eb, 'unverified', null, null);
    insert into backlink_contact_observations(id,workspace_id,domain_id,opportunity_id,contact_id,source_task_id,producer,source_url,observation_type,facts,contract_version,collected_at,fingerprint)
      values (ob, ws, d, o, b, t, 'fixture', 'https://fixture.test/team', 'mailto', jsonb_build_object('value', eb), 'contact-observation-sql-v1', clock_timestamp() - interval '1 hour', lpad(to_hex(p_n * 10 + 2), 64, '0'));
    insert into backlink_contact_observation_context(observation_id,role_title,context_text,extractor_version,content_fingerprint,context_fingerprint)
      values (ob, 'Editor', jsonb_build_object('email', eb, 'jobTitle', 'Editor')::text, 'contact-resolution-selection-v1', repeat('b', 64), lpad(to_hex(p_n * 10 + 2), 64, '0'));
  end if;
  return t;
end $$;
create function public.__a(p_n int) returns uuid language sql as $$ select ('3e000000-0000-4000-8000-' || lpad(to_hex(p_n * 10 + 1), 12, '0'))::uuid $$;
create function public.__b(p_n int) returns uuid language sql as $$ select ('3e000000-0000-4000-8000-' || lpad(to_hex(p_n * 10 + 2), 12, '0'))::uuid $$;
create function public.__humanfp(p_task uuid) returns text language sql as $$
  select encode(extensions.digest('backlink-contact-selection-v1|workspace=00000000-0000-4000-8000-000000000001|promotion=50000000-0000-4000-8000-000000000001|task=' || p_task::text || '|candidates=' ||
    (select string_agg(v, ',' order by v::uuid) from jsonb_array_elements_text((select output->'createdContactIds' from automation_tasks where id = p_task)) x(v)), 'sha256'), 'hex') $$;
SQL
W=("${P[@]}" -U norixo_auto_contact_selection_writer)
q() { "${P[@]}" -Atc "$1"; }
mk() { q "select public.__mk($1${2:+,'$2'}${3:+,$3})"; }
A() { q "select public.__a($1)"; }
B() { q "select public.__b($1)"; }
D() { ( cd "$ROOT" && AUTO_ORCH_SOCKET="$TASK_DIR/socket" AUTO_ORCH_PORT=55432 NEXT_PUBLIC_SUPABASE_URL=https://norixo-test.invalid SUPABASE_SERVICE_ROLE_KEY=synthetic-test-key-not-a-secret \
  "$ROOT/node_modules/.bin/tsx" scripts/backlink-auto-contact-orchestrator-postgres-driver.ts "$@" 2>>"$LOGS/driver-stderr.log" ) || true; }
human() { local fp; fp=$(q "select public.__humanfp('$1')")
  "${P[@]}" -Atc "set role authenticated; select set_config('request.jwt.claim.sub','$ADMIN',false); select decision_id||'|'||disposition from public.record_backlink_contact_selection_decision('$WS','$PROMO','$1','$2','$fp','human-key-$1-0000','HUMAN_REVIEW_SELECTED',true);" | tail -n 1; }
auto_dec() { q "select count(*) from backlink_auto_contact_decisions where source_resolution_task_id='$1'"; }
attempt() { q "select coalesce((select state||'|'||category||'|'||attempt_count||'|'||consecutive_count||'|'||last_disposition||'|'||coalesce(last_outcome,'')||'|'||last_reason_codes::text from backlink_auto_contact_selection_attempts where source_resolution_task_id='$1'),'NONE')"; }
resume_runs() { q "select count(*) from automation_runs where idempotency_key like 'backlinks-autonomy:auto-contact-selection-resume:%'"; }
snapshot_db() { q "select (select count(*) from backlink_auto_contact_decisions)||'|'||(select count(*) from backlink_auto_contact_decision_events)||'|'||(select count(*) from backlink_auto_contact_selection_attempts)||'|'||(select count(*) from automation_runs)||'|'||(select count(*) from automation_tasks)"; }
holding() { for _ in $(seq 1 300); do [[ $(q "select count(*) from pg_stat_activity where application_name='$1' and wait_event='PgSleep'") = 1 ]] && return 0; sleep 0.05; done; die "$1 never reached its barrier"; }
bg_p() { ( export PGAPPNAME="$1"; "${P[@]}" -Atc "$2" >"$3" 2>&1 ) & }
