#!/usr/bin/env bash
set -euo pipefail
umask 077
unset DATABASE_URL PGHOST PGPORT PGUSER PGDATABASE PGPASSWORD PGSERVICE PGSERVICEFILE PGPASSFILE PGOPTIONS
PG_BIN=/usr/local/opt/postgresql@16/bin
TASK_DIR=$(mktemp -d /private/tmp/norixo-resume-rpc.XXXXXXXX)
mkdir "$TASK_DIR/socket"
cleanup() { "$PG_BIN/pg_ctl" -D "$TASK_DIR/data" -m fast -w stop >/dev/null 2>&1 || true; }
trap cleanup EXIT
"$PG_BIN/initdb" -D "$TASK_DIR/data" --auth=trust --no-instructions >/dev/null
"$PG_BIN/pg_ctl" -D "$TASK_DIR/data" -l "$TASK_DIR/server.log" -o "-p 55432 -k $TASK_DIR/socket -c listen_addresses=''" -w start >/dev/null
P=("$PG_BIN/psql" -X -q -v ON_ERROR_STOP=1 -h "$TASK_DIR/socket" -p 55432 -d postgres)
[[ $("${P[@]}" -Atc 'show data_directory') = "$TASK_DIR/data" && $("${P[@]}" -Atc 'show port') = 55432 && -z $("${P[@]}" -Atc 'show listen_addresses') ]] || exit 1
echo "PASS isolated PostgreSQL $TASK_DIR/data port 55432 without TCP"
"${P[@]}" -c 'create role anon; create role authenticated; create role service_role bypassrls;'
PG_BIN="$PG_BIN" PGSOCKET_DIR="$TASK_DIR/socket" PGPORT_NUM=55432 bash "$(dirname "$0")/backlink-contact-selection-resume-rpc-postgres-harness.sh"
# Exercise actual automation schema and its task-integrity triggers in a second throwaway database.
"${P[@]}" -c 'create database resume_real_schema'
Q=("$PG_BIN/psql" -X -q -v ON_ERROR_STOP=1 -h "$TASK_DIR/socket" -p 55432 -d resume_real_schema)
"${Q[@]}" <<'SQL'
create schema auth;
create table auth.users(id uuid primary key);
create function auth.uid() returns uuid language sql stable as $$ select null::uuid $$;
create table public.workspaces(id uuid primary key);
create function public.is_workspace_member(uuid) returns boolean language sql as $$ select true $$;
create function public.is_workspace_admin_or_owner(uuid) returns boolean language sql as $$ select true $$;
SQL
for prefix in 20260803010000 20260803020000 20260803030000 20260921000000; do
  file=$(find "$(dirname "$0")/../supabase/migrations" -name "${prefix}_*.sql" -print)
  "${Q[@]}" -f "$file" >/dev/null
done
"${Q[@]}" <<'SQL'
create schema extensions; create extension pgcrypto schema extensions;
create or replace function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
create table public.backlink_domains(id uuid primary key,workspace_id uuid not null references public.workspaces(id));
create table public.backlink_opportunities(id uuid primary key,workspace_id uuid not null references public.workspaces(id),domain_id uuid not null references public.backlink_domains(id));
create table public.backlink_promotion_applications(id uuid primary key,workspace_id uuid not null references public.workspaces(id),domain_id uuid not null references public.backlink_domains(id),opportunity_id uuid not null references public.backlink_opportunities(id));
create table public.backlink_contacts(id uuid primary key,workspace_id uuid not null references public.workspaces(id),domain_id uuid not null references public.backlink_domains(id),contact_status text not null,archived_at timestamptz,do_not_contact_at timestamptz);
grant usage on schema public to service_role;
grant select,insert on public.automation_runs,public.automation_tasks to service_role;
grant select on public.automation_workspace_controls to service_role;
SQL
"${Q[@]}" -f "$(dirname "$0")/../supabase/migrations/20261028150000_create_norixo_private_admins_registry.sql" >/dev/null
"${Q[@]}" -f "$(dirname "$0")/../supabase/migrations/20261110100000_add_backlink_contact_selection_decisions.sql" >/dev/null
"${Q[@]}" -f "$(dirname "$0")/../supabase/migrations/20261130120000_add_contact_selection_resume_read_rpc.sql" >/dev/null
"${Q[@]}" <<'SQL'
insert into public.workspaces values('10000000-0000-4000-8000-000000000001');
insert into auth.users values('00000000-0000-4000-8000-000000000001');
insert into public.norixo_private_admins(user_id,email) values('00000000-0000-4000-8000-000000000001','fixture@invalid');
insert into public.automation_workspace_controls(workspace_id,backlinks_enabled,backlink_autonomy_enabled) values('10000000-0000-4000-8000-000000000001',true,true);
insert into public.backlink_domains values('20000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000001');
insert into public.backlink_opportunities values('30000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000001');
insert into public.backlink_promotion_applications values('50000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000001','30000000-0000-4000-8000-000000000001');
insert into public.backlink_contacts values('60000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000001','unverified',null,null),('60000000-0000-4000-8000-000000000002','10000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000001','unverified',null,null);
insert into public.automation_runs(id,workspace_id,system,run_kind,idempotency_key,mode,trigger_source,requested_by,scheduled_at)
values('40000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000001','backlinks','backlinks.autonomy','fixture-source-run-key','dry_run','internal','00000000-0000-4000-8000-000000000001',now());
insert into public.automation_tasks(id,workspace_id,run_id,system,task_kind,task_key,scheduled_at,available_at,input,output)
values('70000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000001','40000000-0000-4000-8000-000000000001','backlinks','backlinks.contact_resolution','source-task',now(),now(),'{"promotionApplicationId":"50000000-0000-4000-8000-000000000001","domainId":"20000000-0000-4000-8000-000000000001","opportunityId":"30000000-0000-4000-8000-000000000001"}','{"createdContactIds":["60000000-0000-4000-8000-000000000001","60000000-0000-4000-8000-000000000002"],"existingContactIds":[]}');
update public.automation_runs set status='completed',started_at=now(),completed_at=now() where id='40000000-0000-4000-8000-000000000001';
update public.automation_tasks set status='completed',started_at=now(),completed_at=now() where id='70000000-0000-4000-8000-000000000001';
select set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000001',false);
select * from public.record_backlink_contact_selection_decision('10000000-0000-4000-8000-000000000001','50000000-0000-4000-8000-000000000001','70000000-0000-4000-8000-000000000001','60000000-0000-4000-8000-000000000001',encode(extensions.digest('backlink-contact-selection-v1|workspace=10000000-0000-4000-8000-000000000001|promotion=50000000-0000-4000-8000-000000000001|task=70000000-0000-4000-8000-000000000001|candidates=60000000-0000-4000-8000-000000000001,60000000-0000-4000-8000-000000000002','sha256'),'hex'),'fixture-decision-key-001','HUMAN_REVIEW_SELECTED',true);
SQL
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd -P)"
RESUME_TEST_SOCKET="$TASK_DIR/socket" RESUME_TEST_PORT=55432 node --import "$SCRIPT_DIR/../node_modules/tsx/dist/loader.mjs" "$SCRIPT_DIR/backlink-contact-selection-resume-postgres-integration.test.ts"


"${Q[@]}" <<'SQL'
BEGIN READ ONLY;

DO $$
BEGIN
  IF (SELECT count(*) FROM public.automation_runs) <> 2
     OR (SELECT count(*) FROM public.automation_tasks) <> 2
     OR (SELECT count(*) FROM public.backlink_contact_selection_decisions) <> 1
  THEN
    RAISE EXCEPTION 'UNEXPECTED_COUNTS_OR_DUPLICATES';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.automation_runs
    WHERE id='40000000-0000-4000-8000-000000000001'
      AND status='completed'
      AND mode='dry_run'
  ) THEN
    RAISE EXCEPTION 'SOURCE_RUN_NOT_PRESERVED';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.automation_tasks
    WHERE id='70000000-0000-4000-8000-000000000001'
      AND status='completed'
      AND task_kind='backlinks.contact_resolution'
      AND run_id='40000000-0000-4000-8000-000000000001'
  ) THEN
    RAISE EXCEPTION 'SOURCE_TASK_NOT_PRESERVED';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.automation_runs r
    JOIN public.automation_tasks t ON t.run_id=r.id
    JOIN public.backlink_contact_selection_decisions d
      ON r.input->>'contactSelectionDecisionId'=d.id::text
    WHERE r.id <> '40000000-0000-4000-8000-000000000001'
      AND r.workspace_id='10000000-0000-4000-8000-000000000001'
      AND r.mode='dry_run'
      AND r.status='queued'
      AND r.input->>'sourceAutonomyRunId'=
          '40000000-0000-4000-8000-000000000001'
      AND r.input->>'sourceResolutionTaskId'=
          '70000000-0000-4000-8000-000000000001'
      AND r.input->>'promotionApplicationId'=
          '50000000-0000-4000-8000-000000000001'
      AND t.workspace_id=r.workspace_id
      AND t.task_kind='backlinks.contact_validation'
      AND t.status='queued'
      AND t.depends_on_task_id IS NULL
      AND t.input->>'contactId'=d.selected_contact_id::text
      AND t.input->>'contactId'=
          '60000000-0000-4000-8000-000000000001'
      AND d.decision_status='contact_selected'
      AND d.source_autonomy_run_id=
          '40000000-0000-4000-8000-000000000001'
      AND d.source_resolution_task_id=
          '70000000-0000-4000-8000-000000000001'
  ) THEN
    RAISE EXCEPTION 'RESUME_SCOPE_OR_STATE_MISMATCH';
  END IF;

  IF (
    SELECT count(*) FROM pg_trigger
    WHERE tgrelid IN (
      'public.automation_runs'::regclass,
      'public.automation_tasks'::regclass
    )
    AND NOT tgisinternal
    AND tgenabled IN ('O','A')
    AND tgname IN (
      'trg_automation_runs_updated_at',
      'trg_automation_runs_workspace_immutable',
      'trg_automation_tasks_dependency_integrity',
      'trg_automation_tasks_integrity',
      'trg_automation_tasks_updated_at',
      'trg_automation_tasks_workspace_immutable'
    )
  ) <> 6 THEN
    RAISE EXCEPTION 'INTEGRITY_TRIGGERS_NOT_ACTIVE';
  END IF;
END
$$;

COMMIT;
SQL

echo "PASS persisted SQL assertions"
