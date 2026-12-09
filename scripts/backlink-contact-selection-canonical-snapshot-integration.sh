#!/usr/bin/env bash
set -euo pipefail
umask 077
unset DATABASE_URL LOCAL_DB_URL PGHOST PGHOSTADDR PGSERVICE PGSERVICEFILE PGDATABASE PGUSER PGPORT PGPASSWORD PGPASSFILE PGOPTIONS PGSSLMODE
PG_BIN=/usr/local/opt/postgresql@16/bin
ROOT=$(cd "$(dirname "$0")/.." && pwd -P)
TASK_DIR=$(mktemp -d /private/tmp/norixo-eligibility.XXXXXXXX)
mkdir "$TASK_DIR/socket"
cleanup() { "$PG_BIN/pg_ctl" -D "$TASK_DIR/data" -m fast -w stop >/dev/null 2>&1 || true; }
trap cleanup EXIT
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
create role norixo_contact_snapshot_reader login nosuperuser nobypassrls;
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
# ALT-01-B: real mailbox verification table, then the canonical undeliverable exclusion and registry (eight-source contract).
"${P[@]}" -f "$ROOT/supabase/migrations/20260924000000_add_backlink_contact_mailbox_verifications.sql"
"${P[@]}" -f "$ROOT/supabase/migrations/20261203000000_add_canonical_mailbox_undeliverable_exclusion.sql"

"${P[@]}" <<'SQL'
insert into backlink_contact_observations(id,workspace_id,domain_id,opportunity_id,contact_id,source_task_id,producer,source_url,observation_type,facts,contract_version,collected_at,fingerprint)
values('70000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000001','30000000-0000-4000-8000-000000000001','40000000-0000-4000-8000-000000000001','fixture','https://fixture.test/','mailto','{"value":"synthetic@fixture.test"}','contact-observation-sql-v1',now(),repeat('a',64));
insert into backlink_contact_observation_context(observation_id,role_title,context_text,extractor_version,content_fingerprint,context_fingerprint)
values('70000000-0000-4000-8000-000000000001','Editor','{"email":"synthetic@fixture.test","jobTitle":"Editor","organizationUrl":"https://fixture.test","subjectUrl":"https://fixture.test/article"}','contact-resolution-selection-v1',repeat('b',64),repeat('c',64));
insert into backlink_email_suppressions values('00000000-0000-4000-8000-000000000001','editor2@fixture.test');
SQL
R=("${P[@]}" -U norixo_contact_snapshot_reader)
CALL="select public.read_backlink_contact_selection_snapshot('00000000-0000-4000-8000-000000000001','40000000-0000-4000-8000-000000000001')"
"${R[@]}" -Atc "$CALL" > "$TASK_DIR/snapshot.json"
python3 - "$TASK_DIR/snapshot.json" <<'PYTEST'
import json,sys
x=json.load(open(sys.argv[1])); assert len(x['candidates'])==2 and len(x['sourceCandidateIds'])==2
assert len(x['candidates'][0]['observations'])==1
assert x['candidates'][0]['eligibility']['status']=='ELIGIBLE'
assert x['candidates'][1]['eligibility']['reasons']==['RECIPIENT_SUPPRESSED']
assert x['referenceTime'] and x['targetUrl']=='https://fixture.test/article'
print('PASS candidates, deduplication, observations and precise exclusions')
PYTEST
fail() { if "$@" >"$TASK_DIR/negative.log" 2>&1; then echo 'FAIL expected refusal'; exit 1; fi; }
fail "${P[@]}" -U authenticated -Atc "$CALL"
fail "${R[@]}" -Atc "${CALL/00000000-0000-4000-8000-000000000001/00000000-0000-4000-8000-000000000002}"
"${P[@]}" -c "update automation_tasks set status='running'"; fail "${R[@]}" -Atc "$CALL"
"${P[@]}" -c "update automation_tasks set status='completed',output=jsonb_set(output,'{createdContactIds}','[\"30000000-0000-4000-8000-000000000099\"]')"; fail "${R[@]}" -Atc "$CALL"
echo 'PASS unauthorized, cross-workspace, incomplete task and missing candidate refusal'
"${P[@]}" <<'SQL'
update automation_tasks set output='{"createdContactIds":["30000000-0000-4000-8000-000000000001","30000000-0000-4000-8000-000000000002"],"existingContactIds":[]}';
delete from backlink_email_suppressions where email_normalized='editor2@fixture.test';
insert into backlink_contact_observations(id,workspace_id,domain_id,opportunity_id,contact_id,source_task_id,producer,source_url,observation_type,facts,contract_version,collected_at,fingerprint)
values('70000000-0000-4000-8000-000000000002','00000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000001','30000000-0000-4000-8000-000000000002','40000000-0000-4000-8000-000000000001','fixture','https://fixture.test/','mailto','{"value":"editor2@fixture.test"}','contact-observation-sql-v1',now(),repeat('d',64));
insert into backlink_contact_observation_context(observation_id,role_title,context_text,extractor_version,content_fingerprint,context_fingerprint)
values('70000000-0000-4000-8000-000000000002','Editor','{"email":"editor2@fixture.test","jobTitle":"Editor"}','contact-resolution-selection-v1',repeat('e',64),repeat('f',64));
SQL
before_attempts=$("${P[@]}" -Atc "select (select count(*) from backlink_outreach_attempts)::text || '|' || (select count(*) from backlink_campaigns)::text || '|' || (select count(*) from backlink_contact_selection_decisions)::text || '|' || (select count(*) from backlink_auto_contact_decisions)::text || '|' || (select count(*) from backlink_outreach_initial_attempt_snapshots)::text")
before=$("${P[@]}" -Atc "select md5((select coalesce(jsonb_agg(to_jsonb(t))::text,'[]') from automation_tasks t where t.task_kind<>'backlinks.contact_resolution') || (select jsonb_agg(to_jsonb(r))::text from automation_runs r))")
TEST_PG_SOCKET="$TASK_DIR/socket" TEST_PG_PORT=55432 node --import "$ROOT/node_modules/tsx/dist/loader.mjs" "$ROOT/scripts/backlink-contact-selection-canonical-snapshot-integration.test.ts"
after=$("${P[@]}" -Atc "select md5((select coalesce(jsonb_agg(to_jsonb(t))::text,'[]') from automation_tasks t where t.task_kind<>'backlinks.contact_resolution') || (select jsonb_agg(to_jsonb(r))::text from automation_runs r))")
[[ $("${P[@]}" -Atc "select (select count(*) from backlink_outreach_attempts)::text || '|' || (select count(*) from backlink_campaigns)::text || '|' || (select count(*) from backlink_contact_selection_decisions)::text || '|' || (select count(*) from backlink_auto_contact_decisions)::text || '|' || (select count(*) from backlink_outreach_initial_attempt_snapshots)::text") = "$before_attempts" ]] || { echo 'FAIL attempts changed'; exit 1; }
[[ $before = $after ]] || { echo 'FAIL run/task changed'; exit 1; }
echo 'PASS no run or task writes by reader'

# Stable function must retain a repeatable-read transaction snapshot across a concurrent write.
"${P[@]}" <<'SQL'
update automation_tasks set output='{"createdContactIds":["30000000-0000-4000-8000-000000000001"],"existingContactIds":[]}';
SQL
PGAPPNAME=snapshot_holder "${R[@]}" -Atc "begin isolation level repeatable read; select (public.read_backlink_contact_selection_snapshot('00000000-0000-4000-8000-000000000001','40000000-0000-4000-8000-000000000001'))->'candidates'->0->'eligibility'->>'status'; select pg_sleep(4); select (public.read_backlink_contact_selection_snapshot('00000000-0000-4000-8000-000000000001','40000000-0000-4000-8000-000000000001'))->'candidates'->0->'eligibility'->>'status'; commit" >"$TASK_DIR/consistent" & holder=$!
for _ in $(seq 1 80); do
 [[ $("${P[@]}" -Atc "select count(*) from pg_stat_activity where application_name='snapshot_holder' and wait_event='PgSleep'") = 1 ]] && break
 sleep .1
done
[[ $("${P[@]}" -Atc "select count(*) from pg_stat_activity where application_name='snapshot_holder' and wait_event='PgSleep'") = 1 ]] || { echo 'FAIL snapshot holder not running'; exit 1; }
"${P[@]}" -c "insert into backlink_email_suppressions values('00000000-0000-4000-8000-000000000001','synthetic@fixture.test')"
wait "$holder"
[[ $(grep -c '^ELIGIBLE$' "$TASK_DIR/consistent") = 2 ]] || { cat "$TASK_DIR/consistent"; exit 1; }
[[ $("${R[@]}" -Atc "select (public.read_backlink_contact_selection_snapshot('00000000-0000-4000-8000-000000000001','40000000-0000-4000-8000-000000000001'))->'candidates'->0->'eligibility'->>'status'") = INELIGIBLE ]]
echo 'PASS repeatable-read snapshot remains coherent across concurrent suppression commit'
echo 'ALL SNAPSHOT TESTS PASSED'
