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
"${P[@]}" -f "$ROOT/supabase/migrations/20261202300000_add_canonical_contact_eligibility.sql"
# ALT-01-B eight-source contract. Minimal auth/workspace/automation dependencies for the real migrations below.
"${P[@]}" <<'SQL'
create table public.workspaces(id uuid primary key);
create table automation_runs(id uuid primary key,workspace_id uuid,system text,run_kind text,status text);
create table automation_tasks(id uuid primary key,workspace_id uuid,run_id uuid,system text,task_kind text,status text,input jsonb,output jsonb,claimed_at timestamptz,lease_expires_at timestamptz);
create table backlink_promotion_applications(id uuid primary key,workspace_id uuid,domain_id uuid,opportunity_id uuid);
create schema auth;
create table auth.users(id uuid primary key);
create function auth.uid() returns uuid language sql stable as $$ select null::uuid $$;
create function public.is_workspace_admin_or_owner(uuid) returns boolean language sql stable as $$ select false $$;
create function public.is_norixo_private_admin() returns boolean language sql stable as $$ select false $$;
SQL
# 20261202400000 creates the shared eligibility core re-issued by 20261203000000.
"${P[@]}" -f "$ROOT/supabase/migrations/20261202400000_add_contact_selection_snapshot.sql"
# Decision tables required by the writer that 20261203000000 also re-issues.
"${P[@]}" -f "$ROOT/supabase/migrations/20261110100000_add_backlink_contact_selection_decisions.sql"
"${P[@]}" -f "$ROOT/supabase/migrations/20261202100000_add_backlink_auto_contact_decisions.sql"
# ALT-01-B: real mailbox verification table, then the canonical undeliverable exclusion and registry.
"${P[@]}" -f "$ROOT/supabase/migrations/20260924000000_add_backlink_contact_mailbox_verifications.sql"
"${P[@]}" -f "$ROOT/supabase/migrations/20261203000000_add_canonical_mailbox_undeliverable_exclusion.sql"
# AUTO-CONTACT: a contact without any address is ineligible (a malformed address still fails closed).
"${P[@]}" -f "$ROOT/supabase/migrations/20261211090000_treat_email_less_contact_candidates_as_ineligible.sql"
R=("${P[@]}" -U norixo_contact_eligibility_reader)
call="select public.read_backlink_contact_selection_eligibility('00000000-0000-4000-8000-000000000001','30000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000001')"
check() { local label=$1 expected=$2; local value; value=$("${R[@]}" -Atc "$call"); [[ "$value" = *"\"status\": \"$expected\""* ]] || { echo "FAIL $label: $value"; exit 1; }; echo "PASS $label $expected"; }
check eligible ELIGIBLE
TEST_PG_SOCKET="$TASK_DIR/socket" TEST_PG_PORT=55432 node --import "$ROOT/node_modules/tsx/dist/loader.mjs" "$ROOT/scripts/backlink-contact-canonical-eligibility-integration.test.ts"
"${P[@]}" -c "update backlink_contacts set archived_at=now()"; check archived INELIGIBLE
"${P[@]}" -c "update backlink_contacts set archived_at=null,do_not_contact_at=now()"; check do_not_contact INELIGIBLE
"${P[@]}" -c "update backlink_contacts set do_not_contact_at=null; insert into backlink_email_suppressions values('00000000-0000-4000-8000-000000000001','synthetic@fixture.test')"; check suppression INELIGIBLE
"${P[@]}" -c "delete from backlink_email_suppressions; insert into backlink_outreach values('40000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000001','30000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000001',1,now(),now())"; check solicitation INELIGIBLE
"${P[@]}" -c "delete from backlink_outreach; insert into backlink_outreach_attempts values('50000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000001',null,'synthetic@fixture.test')"; check attempt INELIGIBLE
"${P[@]}" -c "delete from backlink_outreach_attempts; insert into backlink_outreach values('40000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000001','30000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000001',0,null,null)"; check duplicate INELIGIBLE
"${P[@]}" -c 'delete from backlink_outreach'
other=${call/00000000-0000-4000-8000-000000000001/00000000-0000-4000-8000-000000000002}
[[ $("${R[@]}" -Atc "$other") = *'INELIGIBLE'* ]] || exit 1; echo 'PASS workspace INELIGIBLE'
other=${call/20000000-0000-4000-8000-000000000001/20000000-0000-4000-8000-000000000002}
[[ $("${R[@]}" -Atc "$other") = *'INELIGIBLE'* ]] || exit 1; echo 'PASS opportunity INELIGIBLE'
"${P[@]}" -c 'update backlink_contacts set email_normalized=null'; check unavailable INELIGIBLE
[[ $("${R[@]}" -Atc "$call") = *'EMAIL_UNAVAILABLE_OR_INVALID'* ]] || { echo 'FAIL unavailable reason'; exit 1; }; echo 'PASS unavailable reason EMAIL_UNAVAILABLE_OR_INVALID'
"${P[@]}" -c "update backlink_contacts set email_normalized='Not An Address'"; check malformed UNKNOWN
if "${P[@]}" -U authenticated -Atc "$call" >"$TASK_DIR/denied" 2>&1; then echo 'FAIL unauthorized'; exit 1; fi
echo 'PASS unauthorized database identity'
