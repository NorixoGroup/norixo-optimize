#!/usr/bin/env bash
set -euo pipefail
umask 077
unset DATABASE_URL LOCAL_DB_URL PGHOST PGHOSTADDR PGSERVICE PGSERVICEFILE PGDATABASE PGUSER PGPORT PGPASSWORD PGPASSFILE PGOPTIONS PGSSLMODE
PG_BIN=/usr/local/opt/postgresql@16/bin
ROOT=$(cd "$(dirname "$0")/.." && pwd -P)
TASK_DIR=$(mktemp -d /private/tmp/norixo-auto-decision.XXXXXXXX)
mkdir "$TASK_DIR/socket"
cleanup() { "$PG_BIN/pg_ctl" -D "$TASK_DIR/data" -m fast -w stop >/dev/null 2>&1 || true; }
trap cleanup EXIT
"$PG_BIN/initdb" -D "$TASK_DIR/data" --auth=trust --no-instructions >/dev/null
"$PG_BIN/pg_ctl" -D "$TASK_DIR/data" -l "$TASK_DIR/server.log" -o "-p 55432 -k $TASK_DIR/socket -c listen_addresses=''" -w start >/dev/null
PSQL=("$PG_BIN/psql" -X -q -v ON_ERROR_STOP=1 -h "$TASK_DIR/socket" -p 55432 -d postgres)
[[ $("${PSQL[@]}" -Atc 'show data_directory') = "$TASK_DIR/data" && $("${PSQL[@]}" -Atc 'show port') = 55432 && -z $("${PSQL[@]}" -Atc 'show listen_addresses') ]] || { echo 'FAIL isolation'; exit 1; }
echo "PASS isolated target $TASK_DIR/data port 55432 no TCP"
"${PSQL[@]}" <<'SQL'
create role anon nologin; create role authenticated login; create role service_role login;
create role norixo_auto_contact_decision_producer login nosuperuser nobypassrls;
create schema extensions; create extension pgcrypto schema extensions; grant usage on schema extensions to authenticated;
SQL
sed -n '42,58p' "$ROOT/scripts/backlink-contact-selection-postgres-harness.sh" > "$TASK_DIR/schema.sql"
"${PSQL[@]}" -f "$TASK_DIR/schema.sql"
"${PSQL[@]}" -f "$ROOT/supabase/migrations/20261028150000_create_norixo_private_admins_registry.sql"
"${PSQL[@]}" -f "$ROOT/supabase/migrations/20261110100000_add_backlink_contact_selection_decisions.sql"
"${PSQL[@]}" -f "$ROOT/supabase/migrations/20261202090000_add_backlink_contact_observations.sql"
"${PSQL[@]}" -f "$ROOT/supabase/migrations/20261202100000_add_backlink_auto_contact_decisions.sql"
sed -n '65,106p' "$ROOT/scripts/backlink-contact-selection-postgres-harness.sh" > "$TASK_DIR/fixtures.sql"
"${PSQL[@]}" -f "$TASK_DIR/fixtures.sql"
"${PSQL[@]}" <<'SQL'
-- Explicit synthetic setup; these rows do not demonstrate collector provenance.
insert into public.backlink_contact_observations(id,workspace_id,domain_id,opportunity_id,contact_id,source_task_id,producer,source_url,observation_type,facts,contract_version,collected_at,fingerprint)
select '80000000-0000-4000-8000-000000000001',workspace_id,'20000000-0000-4000-8000-000000000001','30000000-0000-4000-8000-000000000001','60000000-0000-4000-8000-000000000001',id,'fixture','https://example.test/','mailto','{}','contact-observation-sql-v1',now(),repeat('a',64) from automation_tasks where id='70000000-0000-4000-8000-000000000001';
SQL
auto=("${PSQL[@]}" -U norixo_auto_contact_decision_producer)
call="select * from public.record_backlink_auto_contact_decision('10000000-0000-4000-8000-000000000001','50000000-0000-4000-8000-000000000001','30000000-0000-4000-8000-000000000001','70000000-0000-4000-8000-000000000001','60000000-0000-4000-8000-000000000001','AUTO_SELECTED','auto-contact-selection-v1',90,'[\"fixture\"]',array['80000000-0000-4000-8000-000000000001'::uuid],repeat('b',64),'synthetic-key-0001');"
"${auto[@]}" -Atc "$call" > "$TASK_DIR/a" & pid1=$!
"${auto[@]}" -Atc "$call" > "$TASK_DIR/b" & pid2=$!
wait "$pid1"; wait "$pid2"
[[ $(cat "$TASK_DIR/a" "$TASK_DIR/b" | cut -d'|' -f1 | sort -u | wc -l | tr -d ' ') = 1 ]]
[[ $("${PSQL[@]}" -Atc "select count(*) from public.backlink_auto_contact_decisions where outcome='AUTO_SELECTED'") = 1 ]]
echo 'PASS concurrent automatic workers and idempotent replay'
if "${PSQL[@]}" -U authenticated -c "$call" >/dev/null 2>&1; then echo 'FAIL unauthorized'; exit 1; fi
if "${PSQL[@]}" -c "update public.backlink_auto_contact_decision_events set producer='x'" >/dev/null 2>&1; then echo 'FAIL audit mutability'; exit 1; fi
[[ $("${auto[@]}" -Atc "${call/90,/91,}") = '|IDEMPOTENCY_CONFLICT' ]]
[[ $("${PSQL[@]}" -Atc "select count(*) from public.backlink_auto_contact_decision_refusals where reason='IDEMPOTENCY_CONFLICT'") = 1 ]]
if "${PSQL[@]}" -c "update public.backlink_auto_contact_decision_refusals set producer='x'" >/dev/null 2>&1; then echo 'FAIL refusal audit mutability'; exit 1; fi
echo 'PASS permissions, immutable events and conflicting replay'
# Human RPC is the historical implementation, not a mock.
fp1=$("${PSQL[@]}" -Atc "select tt.fingerprint('70000000-0000-4000-8000-000000000001')")
fp2=$("${PSQL[@]}" -Atc "select tt.fingerprint('70000000-0000-4000-8000-000000000002')")
human_prefix="set role authenticated; select set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000001',false);"
human1="$human_prefix select * from public.record_backlink_contact_selection_decision('10000000-0000-4000-8000-000000000001','50000000-0000-4000-8000-000000000001','70000000-0000-4000-8000-000000000001','60000000-0000-4000-8000-000000000001','$fp1','human-key-00000001','HUMAN_REVIEW_SELECTED',true);"
if "${PSQL[@]}" -c "$human1" >"$TASK_DIR/human-denied.log" 2>&1; then echo 'FAIL human after auto'; exit 1; fi
grep -q AUTO_CONTACT_SELECTION_ALREADY_DECIDED "$TASK_DIR/human-denied.log"
human2="$human_prefix select * from public.record_backlink_contact_selection_decision('10000000-0000-4000-8000-000000000001','50000000-0000-4000-8000-000000000001','70000000-0000-4000-8000-000000000002','60000000-0000-4000-8000-000000000001','$fp2','human-key-00000002','HUMAN_REVIEW_SELECTED',true);"
"${PSQL[@]}" -c "$human2" >/dev/null
[[ $("${PSQL[@]}" -Atc "$human2") = *'|replayed' ]]
auto2=${call/70000000-0000-4000-8000-000000000001/70000000-0000-4000-8000-000000000002}
auto2=${auto2/synthetic-key-0001/synthetic-key-0002}
[[ $("${auto[@]}" -Atc "$auto2") = '|SOURCE_ALREADY_DECIDED' ]]
[[ $("${PSQL[@]}" -Atc "select count(*) from public.backlink_auto_contact_decision_refusals where reason='SOURCE_ALREADY_DECIDED'") = 1 ]]
echo 'PASS sequential human/automatic arbitration both orders using actual human RPC'
# A deferred result is auditable and does not consume the effective selection slot.
"${PSQL[@]}" <<'SQL'
insert into backlink_opportunities select '30000000-0000-4000-8000-000000000002',workspace_id,domain_id from backlink_opportunities where id='30000000-0000-4000-8000-000000000001';
insert into automation_tasks select '70000000-0000-4000-8000-000000000006',workspace_id,run_id,system,task_kind,status,input,output from automation_tasks where id='70000000-0000-4000-8000-000000000003';
insert into backlink_contact_observations(id,workspace_id,domain_id,opportunity_id,contact_id,source_task_id,producer,source_url,observation_type,facts,contract_version,collected_at,fingerprint)
select ('80000000-0000-4000-8000-00000000000' || n)::uuid,
case when n=7 then '10000000-0000-4000-8000-000000000002'::uuid else '10000000-0000-4000-8000-000000000001'::uuid end,
'20000000-0000-4000-8000-000000000001',case when n=9 then '30000000-0000-4000-8000-000000000002'::uuid else '30000000-0000-4000-8000-000000000001'::uuid end,
case when n=8 then '60000000-0000-4000-8000-000000000002'::uuid else '60000000-0000-4000-8000-000000000001'::uuid end,
case when n=0 then '70000000-0000-4000-8000-000000000003'::uuid else '70000000-0000-4000-8000-000000000006'::uuid end,
'fixture','https://example.test/','mailto','{}','contact-observation-sql-v1',now(),repeat(n::text,64) from (values (6),(7),(8),(9),(0)) v(n);
SQL
call6=${call/70000000-0000-4000-8000-000000000001/70000000-0000-4000-8000-000000000006}; call6=${call6/synthetic-key-0001/synthetic-key-0006}
for n in 7 8 9 0; do
 invalid=${call6/80000000-0000-4000-8000-000000000001/80000000-0000-4000-8000-00000000000$n}
 if "${auto[@]}" -c "$invalid" >"$TASK_DIR/invalid$n" 2>&1; then echo "FAIL invalid observation $n"; exit 1; fi
 grep -q AUTO_CONTACT_OBSERVATION_INVALID "$TASK_DIR/invalid$n"
done
cross=${call6/10000000-0000-4000-8000-000000000001/10000000-0000-4000-8000-000000000002}
if "${auto[@]}" -c "$cross" >"$TASK_DIR/cross" 2>&1; then echo 'FAIL cross workspace'; exit 1; fi
grep -q AUTO_CONTACT_SCOPE_INVALID "$TASK_DIR/cross"
deferred="select * from public.record_backlink_auto_contact_decision('10000000-0000-4000-8000-000000000001','50000000-0000-4000-8000-000000000001','30000000-0000-4000-8000-000000000001','70000000-0000-4000-8000-000000000006',null,'DEFERRED','auto-contact-selection-v1',null,'[\"fixture\"]',array[]::uuid[],repeat('b',64),'synthetic-defer-0006');"
first=$("${auto[@]}" -Atc "$deferred"); second=$("${auto[@]}" -Atc "$deferred")
[[ ${first%|*} = ${second%|*} && $second = *'|replayed' ]]
selected=${call6/80000000-0000-4000-8000-000000000001/80000000-0000-4000-8000-000000000006}
[[ $("${auto[@]}" -Atc "$selected") = *'|created' ]]
echo 'PASS cross-workspace, incompatible observations and deferred replay then selection'
# Synthetic fresh sources and evidence for real overlapping sessions.
"${PSQL[@]}" <<'SQL'
insert into automation_tasks select '70000000-0000-4000-8000-000000000004', workspace_id,run_id,system,task_kind,status,input,output from automation_tasks where id='70000000-0000-4000-8000-000000000003';
insert into automation_tasks select '70000000-0000-4000-8000-000000000005', workspace_id,run_id,system,task_kind,status,input,output from automation_tasks where id='70000000-0000-4000-8000-000000000003';
insert into backlink_contact_observations(id,workspace_id,domain_id,opportunity_id,contact_id,source_task_id,producer,source_url,observation_type,facts,contract_version,collected_at,fingerprint)
select ('80000000-0000-4000-8000-00000000000' || n)::uuid, '10000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000001','30000000-0000-4000-8000-000000000001','60000000-0000-4000-8000-000000000001',('70000000-0000-4000-8000-00000000000' || n)::uuid,'fixture','https://example.test/','mailto','{}','contact-observation-sql-v1',now(),repeat('c',64) from generate_series(3,5) n;
SQL
wait_activity() {
 local app="$1" condition="$2" found=0
 for _ in $(seq 1 80); do
   found=$("${PSQL[@]}" -Atc "select count(*) from pg_stat_activity where application_name='$app' and $condition")
   if [[ "$found" = 1 ]]; then return 0; fi
   sleep .1
 done
 echo "FAIL activity $app $condition"; return 1
}
snapshot_pipeline() {
 "${PSQL[@]}" -Atc "select md5(coalesce((select jsonb_agg(to_jsonb(r) order by r.id)::text from automation_runs r),'[]') || coalesce((select jsonb_agg(to_jsonb(t) order by t.id)::text from automation_tasks t),'[]'))"
}
for n in 3 4 5; do
 before_pipeline=$(snapshot_pipeline)
 task="70000000-0000-4000-8000-00000000000$n"
 observation="80000000-0000-4000-8000-00000000000$n"
 fingerprint=$("${PSQL[@]}" -Atc "select tt.fingerprint('$task')")
 h="$human_prefix select * from public.record_backlink_contact_selection_decision('10000000-0000-4000-8000-000000000001','50000000-0000-4000-8000-000000000001','$task','60000000-0000-4000-8000-000000000001','$fingerprint','human-key-0000000$n','HUMAN_REVIEW_SELECTED',true);"
 ac=${call/70000000-0000-4000-8000-000000000001/$task}; ac=${ac/80000000-0000-4000-8000-000000000001/$observation}; ac=${ac/synthetic-key-0001/synthetic-key-000$n}
 if [[ "$n" = 3 || "$n" = 5 ]]; then
   ending='commit'; [[ "$n" = 5 ]] && ending='rollback'
   PGAPPNAME="holder$n" "${PSQL[@]}" -c "begin; $h select pg_sleep(4); $ending;" >"$TASK_DIR/holder$n" 2>&1 & holder=$!
   wait_activity "holder$n" "wait_event='PgSleep'"
   PGAPPNAME="waiter$n" "${auto[@]}" -Atc "$ac" >"$TASK_DIR/waiter$n" 2>&1 & waiter=$!
 else
   PGAPPNAME="holder$n" "${auto[@]}" -c "begin; $ac select pg_sleep(4); commit;" >"$TASK_DIR/holder$n" 2>&1 & holder=$!
   wait_activity "holder$n" "wait_event='PgSleep'"
   PGAPPNAME="waiter$n" "${PSQL[@]}" -c "$h" >"$TASK_DIR/waiter$n" 2>&1 & waiter=$!
 fi
 wait_activity "waiter$n" "wait_event_type='Lock' and wait_event='advisory'"
 wait "$holder"
 if [[ "$n" = 4 ]]; then
   if wait "$waiter"; then echo 'FAIL human must be refused'; exit 1; fi
   grep -q AUTO_CONTACT_SELECTION_ALREADY_DECIDED "$TASK_DIR/waiter$n"
 else
   wait "$waiter"
   if [[ "$n" = 3 ]]; then grep -q SOURCE_ALREADY_DECIDED "$TASK_DIR/waiter$n"; else grep -q created "$TASK_DIR/waiter$n"; fi
 fi
 count=$("${PSQL[@]}" -Atc "select (select count(*) from backlink_contact_selection_decisions where source_resolution_task_id='$task')+(select count(*) from backlink_auto_contact_decisions where source_resolution_task_id='$task' and outcome='AUTO_SELECTED')")
 [[ "$count" = 1 ]] || { echo "FAIL effective decisions $n=$count"; exit 1; }
 [[ $(snapshot_pipeline) = "$before_pipeline" ]] || { echo "FAIL pipeline changed $n"; exit 1; }
 audit=$("${PSQL[@]}" -Atc "select concat_ws('|',
 (select count(*) from backlink_contact_selection_events e join backlink_contact_selection_decisions d on d.id=e.decision_id and d.workspace_id=e.workspace_id where d.source_resolution_task_id='$task' and e.event_type='DECISION_CREATED'),
 (select count(*) from backlink_contact_selection_events e join backlink_contact_selection_decisions d on d.id=e.decision_id and d.workspace_id=e.workspace_id where d.source_resolution_task_id='$task' and e.event_type='CONTACT_SELECTED'),
 (select count(*) from backlink_auto_contact_decision_events e join backlink_auto_contact_decisions d on d.id=e.decision_id and d.workspace_id=e.workspace_id where d.source_resolution_task_id='$task' and e.event_type='RECORDED'),
 (select count(*) from backlink_auto_contact_decision_refusals where source_resolution_task_id='$task' and reason='SOURCE_ALREADY_DECIDED'))")
 case "$n:$audit" in 3:1\|1\|0\|1|4:0\|0\|1\|0|5:0\|0\|1\|0) ;; *) echo "FAIL audit $n $audit"; exit 1;; esac
 echo "PASS overlap scenario $n audit=$audit pipeline unchanged"
done
# Human RPC checks on the schema with the automatic guard installed.
"${PSQL[@]}" -c "insert into automation_tasks select '70000000-0000-4000-8000-000000000007',workspace_id,run_id,system,task_kind,status,input,output from automation_tasks where id='70000000-0000-4000-8000-000000000003'"
fp7=$("${PSQL[@]}" -Atc "select tt.fingerprint('70000000-0000-4000-8000-000000000007')")
human7="$human_prefix select * from public.record_backlink_contact_selection_decision('10000000-0000-4000-8000-000000000001','50000000-0000-4000-8000-000000000001','70000000-0000-4000-8000-000000000007','60000000-0000-4000-8000-000000000001','$fp7','human-key-00000007','HUMAN_REVIEW_SELECTED',true);"
unauth=${human7/00000000-0000-4000-8000-000000000001/00000000-0000-4000-8000-000000000002}
if "${PSQL[@]}" -c "$unauth" >"$TASK_DIR/unauth" 2>&1; then echo 'FAIL human authorization'; exit 1; fi
grep -q BACKLINK_CONTACT_SELECTION_FORBIDDEN "$TASK_DIR/unauth"
crosshuman=${human7/10000000-0000-4000-8000-000000000001/10000000-0000-4000-8000-000000000002}
if "${PSQL[@]}" -c "$crosshuman" >"$TASK_DIR/crosshuman" 2>&1; then echo 'FAIL human isolation'; exit 1; fi
grep -q BACKLINK_CONTACT_SELECTION_FORBIDDEN "$TASK_DIR/crosshuman"
"${PSQL[@]}" -Atc "$human7" >"$TASK_DIR/h7a" & h1=$!
"${PSQL[@]}" -Atc "$human7" >"$TASK_DIR/h7b" & h2=$!
wait "$h1"; wait "$h2"
[[ $(cat "$TASK_DIR/h7a" "$TASK_DIR/h7b" | grep -E '\|(created|replayed)$' | cut -d'|' -f2 | sort | tr '\n' ',') = 'created,replayed,' ]]
[[ $(cat "$TASK_DIR/h7a" "$TASK_DIR/h7b" | grep -E '\|(created|replayed)$' | cut -d'|' -f1 | sort -u | wc -l | tr -d ' ') = 1 ]]
conflict=${human7/60000000-0000-4000-8000-000000000001/60000000-0000-4000-8000-000000000002}
if "${PSQL[@]}" -c "$conflict" >"$TASK_DIR/conflict" 2>&1; then echo 'FAIL human idempotency conflict'; exit 1; fi
grep -q BACKLINK_CONTACT_SELECTION_IDEMPOTENCY_CONFLICT "$TASK_DIR/conflict"
for table in backlink_contact_selection_decisions backlink_contact_selection_events backlink_auto_contact_decision_events backlink_auto_contact_decision_refusals; do
 if "${PSQL[@]}" -c "delete from public.$table" >"$TASK_DIR/immutable" 2>&1; then echo "FAIL mutability $table"; exit 1; fi
done
[[ $("${PSQL[@]}" -Atc "select count(*) from backlink_contact_selection_events e join backlink_contact_selection_decisions d on d.id=e.decision_id where d.source_resolution_task_id='70000000-0000-4000-8000-000000000007'") = 2 ]]
echo 'PASS human authorization, isolation, concurrent replay, conflict, return contract and immutability on modified schema'
PG_BIN="$PG_BIN" PGSOCKET_DIR="$TASK_DIR/socket" PGPORT_NUM=55432 bash "$ROOT/scripts/backlink-contact-selection-postgres-harness.sh"
echo 'ALL TARGETED EXECUTED CHECKS PASSED'
"${PSQL[@]}" -f "$ROOT/supabase/migrations/20261202500000_close_unsafe_contact_selection_writer.sql"
can_execute=$("${PSQL[@]}" -Atc "select has_function_privilege('norixo_auto_contact_decision_producer','public.record_backlink_auto_contact_decision(uuid,uuid,uuid,uuid,uuid,text,text,integer,jsonb,uuid[],text,text)','execute')")
[[ "$can_execute" = f ]] || { echo 'FAIL legacy writer remains executable'; exit 1; }
if "${auto[@]}" -c "$call" >"$TASK_DIR/closed-writer.log" 2>&1; then echo 'FAIL legacy writer callable'; exit 1; fi
grep -q 'permission denied' "$TASK_DIR/closed-writer.log"
echo 'PASS prior writer execute revoked and direct call rejected'
