#!/usr/bin/env bash
# AUTO-CONTACT-ORCHESTRATOR-01: O01-O16 against a disposable PostgreSQL 16 (private socket, port 55432, no TCP).
# Real automation_runs/automation_tasks/controls migrations, real contact/decision/evaluator/writer/orchestration migrations,
# the real TypeScript service and repositories (scripts/backlink-auto-contact-orchestrator-postgres-driver.ts), dedicated logins.
source "$(cd "$(dirname "$0")" && pwd -P)/backlink-auto-contact-orchestrator-postgres-setup.sh"
T1=$(mk 1); T2=$(mk 2 single); T3=$(mk 3 tie); T4=$(mk 4)
q "insert into backlink_email_suppressions values ('$WS','w4a@fixture.test'),('$WS','w4b@fixture.test')" >/dev/null
echo "fixtures: T1 two admissible candidates, T2 single contact, T3 tie, T4 every candidate suppressed"

echo "=== O01 flag absent -> historical behaviour ==="
before=$(snapshot_db)
r=$(D tick UNSET); echo "$r" >"$LOGS/o01-tick.json"
[[ $(jq -r '.out.disabled' <<<"$r") = true && $(jq -c '.calls' <<<"$r") = '{}' ]] || die "O01 tick: $r"
r=$(D production UNSET); echo "$r" >"$LOGS/o01-production.json"
[[ $(jq -r '.out.autoContactSelectionResumedRuns' <<<"$r") = 0 && $(jq -c '.out.workerRuns' <<<"$r") = '[]' && $(jq -c '.calls' <<<"$r") = '{}' ]] || die "O01 production tick: $r"
[[ $(snapshot_db) = "$before" ]] || die "O01 the database changed"
echo "PASS O01 flag absent: the tick returns disabled before ANY database call (0 calls to the writer, the evaluator or the repositories), the production tick resumes nothing, the database is unchanged"

echo "=== O02 flag false / invalid ==="
for v in false TRUE 1 ' true' 'true ' yes; do
  r=$(D tick "$v"); [[ $(jq -r '.out.disabled' <<<"$r") = true && $(jq -c '.calls' <<<"$r") = '{}' ]] || die "O02 value [$v]: $r"
done
[[ $(snapshot_db) = "$before" ]] || die "O02 the database changed"
echo "PASS O02 false, TRUE, 1, ' true', 'true ', yes: never enabled, no writer call, no automatic decision, database unchanged"

echo "=== first enabled tick ==="
r=$(D tick true); echo "$r" >"$LOGS/tick1.json"
[[ $(jq -r '.out.disabled' <<<"$r") = false ]] || die "enabled tick: $r"
echo "calls per identity: $(jq -c '.calls' <<<"$r")"

echo "=== O03 single contact -> historical behaviour ==="
[[ $(attempt "$T2") = NONE && $(auto_dec "$T2") = 0 && $(jq "[.out.selections[] | select(.sourceResolutionTaskId==\"$T2\")] | length" <<<"$r") = 0 ]] || die "O03 single-contact source touched"
git -C "$ROOT" diff --quiet -- lib/automation/backlink-master-autonomy-orchestrator.ts || die "O03 the master orchestrator changed"
echo "PASS O03 a single-contact source is never listed nor attempted (no decision, no attempt row); the master orchestrator (oneContact) is unmodified"

echo "=== O04 several admissible candidates -> persisted automatic decision ==="
ID1=$(q "select id from backlink_auto_contact_decisions where source_resolution_task_id='$T1'")
row=$(q "select selected_contact_id||'|'||outcome||'|'||score||'|'||producer||'|'||idempotency_key||'|'||policy_version from backlink_auto_contact_decisions where id='$ID1'")
[[ $row = "$(A 1)|AUTO_SELECTED|100|norixo_auto_contact_selection_writer|auto-contact-selection:$T1:v1|auto-contact-selection-v1" ]] || die "O04 decision row: $row"
[[ $(q "select count(*) from backlink_auto_contact_decision_events where decision_id='$ID1' and event_type='RECORDED'") = 1 ]] || die "O04 audit event"
[[ $(jq -r ".out.selections[] | select(.sourceResolutionTaskId==\"$T1\") | .disposition+\"|\"+.decisionId" <<<"$r") = "created|$ID1" ]] || die "O04 service result"
[[ $(attempt "$T1") = decided\|decided\|1\|1\|created\|AUTO_SELECTED\|* ]] || die "O04 attempt: $(attempt $T1)"
echo "PASS O04 decision $ID1 persisted by the authoritative writer (contact A chosen by PostgreSQL, score 100, writer login, deterministic key), RECORDED event, schedule closed ('decided')"
echo "proof: $row" >"$LOGS/o04-decision.txt"

echo "=== O06 automatic resume -> one run, one task chain ==="
RUN1=$(q "select id from automation_runs where idempotency_key='backlinks-autonomy:auto-contact-selection-resume:$ID1'")
runrow=$(q "select run_kind||'|'||mode||'|'||trigger_source||'|'||coalesce(requested_by::text,'NULL')||'|'||status||'|'||(input->>'autoContactDecisionId')||'|'||(input->>'sourceResolutionTaskId')||'|'||(input->>'sourceAutonomyRunId') from automation_runs where id='$RUN1'")
[[ $runrow = "backlinks.autonomy|dry_run|internal|NULL|queued|$ID1|$T1|6e000000-0000-4000-8000-000000000001" ]] || die "O06 run: $runrow"
taskrow=$(q "select count(*)||'|'||string_agg(task_kind||'|'||task_key||'|'||status||'|'||(input->>'contactId')||'|'||coalesce(depends_on_task_id::text,'NULL'),';') from automation_tasks where run_id='$RUN1'")
[[ $taskrow = "1|backlinks.contact_validation|contact-validation:$OPP:$(A 1)|queued|$(A 1)|NULL" ]] || die "O06 task: $taskrow"
TASK1=$(q "select id from automation_tasks where run_id='$RUN1'")
[[ $(jq -r ".out.resumes[] | select(.decisionId==\"$ID1\") | .outcome+\"|\"+.runId+\"|\"+.taskId" <<<"$r") = "run_created|$RUN1|$TASK1" && $(jq -c '.out.resumedRuns' <<<"$r") = "[{\"workspaceId\":\"$WS\",\"runId\":\"$RUN1\"}]" ]] || die "O06 service result"
[[ $(resume_runs) = 1 ]] || die "O06 resume run count"
echo "PASS O06 one sibling dry_run run ($RUN1, internal, requested_by NULL, auto decision id in input) and ONE contact_validation task ($TASK1, contact A, queued) via the existing buildContactValidationTask/createOrGet path"
echo "proof run: $runrow / task: $taskrow" >"$LOGS/o06-resume.txt"

echo "=== O05 replay -> no extra decision ==="
r2=$(D select "$WS" "$T1"); [[ $(jq -r '.out.disposition+"|"+.out.decisionId' <<<"$r2") = "replayed|$ID1" ]] || die "O05 replay: $r2"
r3=$(D tick true); [[ $(jq '.out.selections | length' <<<"$r3") = 0 && $(jq '.out.resumes | length' <<<"$r3") = 0 ]] || die "O05 second tick: $r3"
[[ $(auto_dec "$T1") = 1 && $(q "select count(*) from backlink_auto_contact_decision_events where decision_id='$ID1'") = 1 && $(resume_runs) = 1 ]] || die "O05 counts"
echo "PASS O05 a replay of the same source/key returns the same decision (replayed); a second tick selects and resumes nothing; still 1 decision, 1 event, 1 resume run"

echo "=== O07 resume replay -> same identifiers ==="
r2=$(D resume "$WS" "$ID1"); [[ $(jq -r '.out.outcome+"|"+.out.runId+"|"+.out.taskId' <<<"$r2") = "resumed|$RUN1|$TASK1" ]] || die "O07: $r2"
r2=$(D resume "$WS" "$ID1"); [[ $(jq -r '.out.runId+"|"+.out.taskId' <<<"$r2") = "$RUN1|$TASK1" ]] || die "O07 bis: $r2"
[[ $(resume_runs) = 1 && $(q "select count(*) from automation_tasks where run_id='$RUN1'") = 1 ]] || die "O07 counts"
echo "PASS O07 two forced resume replays return the recorded chain (resumed) with the same run $RUN1 and task $TASK1; no new run or task"

echo "=== O08 pre-existing human decision -> no conflict, no double resume ==="
T5=$(mk 5); h=$(human "$T5" "$(B 5)"); [[ $h = *"|created" ]] || die "O08 human fixture: $h"
r2=$(D tick true); [[ $(jq "[.out.selections[] | select(.sourceResolutionTaskId==\"$T5\")] | length" <<<"$r2") = 0 ]] || die "O08 listed"
[[ $(auto_dec "$T5") = 0 && $(attempt "$T5") = NONE ]] || die "O08 auto decision on a human source"
T6=$(mk 6); proposal_digest=$("${P[@]}" -U norixo_contact_selection_evaluator -Atc "select public.evaluate_backlink_contact_selection('$WS','$T6')->>'outcome'")
[[ $proposal_digest = AUTO_SELECTED ]] || die "O08 race precondition"
h=$(human "$T6" "$(B 6)"); [[ $h = *"|created" ]] || die "O08 race human: $h"
r2=$(D select "$WS" "$T6"); [[ $(jq -r '.out.disposition+"|"+(.out.decisionId|tostring)+"|"+.out.attempt.effectiveDecisionKind+"|"+.out.attempt.state' <<<"$r2") = "SOURCE_ALREADY_DECIDED|null|human|decided" ]] || die "O08 race: $r2"
HID6=$(q "select id from backlink_contact_selection_decisions where source_resolution_task_id='$T6'")
[[ $(jq -r '.out.attempt.effectiveDecisionId' <<<"$r2") = "$HID6" ]] || die "O08 effective decision id"
r2=$(D tick true)
[[ $(auto_dec "$T6") = 0 && $(resume_runs) = 1 && $(q "select count(*) from backlink_contact_selection_decisions where source_resolution_task_id in ('$T5','$T6')") = 2 ]] || die "O08 counts"
echo "PASS O08 a human-decided source is never listed; a human decision landing between the proposal and the write gives SOURCE_ALREADY_DECIDED with the effective HUMAN decision identified ($HID6); no automatic decision, no automatic resume (the human resume path keeps it)"

echo "=== O09 DEFERRED -> no effective selection ==="
[[ $(auto_dec "$T3") = 0 ]] || die "O09 decision"
a3=$(attempt "$T3"); [[ $a3 = retry_scheduled\|deferred\|1\|1\|NOT_SELECTED\|DEFERRED\|* ]] || die "O09 attempt: $a3"
[[ $(q "select next_attempt_at between now() + interval '23 hours 50 minutes' and now() + interval '24 hours' from backlink_auto_contact_selection_attempts where source_resolution_task_id='$T3'") = t ]] || die "O09 delay"
[[ $(q "select count(*) from automation_runs r join automation_tasks k on k.run_id=r.id where k.input->>'contactId' in ('$(A 3)','$(B 3)')") = 0 ]] || die "O09 downstream"
echo "PASS O09 a tie is DEFERRED: nothing decided, no run/task, no arbitrary pick, next attempt in 24 h (still 1 attempt after 4 more ticks): $a3"

echo "=== O10 BLOCKED -> no downstream processing ==="
a4=$(attempt "$T4"); [[ $a4 = blocked\|blocked\|1\|1\|NOT_SELECTED\|BLOCKED\|*NO_ADMISSIBLE_CANDIDATE* ]] || die "O10 attempt: $a4"
[[ $(auto_dec "$T4") = 0 && $(q "select count(*) from automation_tasks where input->>'contactId' in ('$(A 4)','$(B 4)')") = 0 ]] || die "O10 downstream"
D tick true >/dev/null; [[ $(attempt "$T4") = "$a4" ]] || die "O10 retried"
echo "PASS O10 every candidate excluded -> BLOCKED with its reason kept ($a4), terminal for automation, never retried, no run/task"

echo "=== O11 PostgreSQL contention -> bounded, recoverable, no loop ==="
T7=$(mk 7); fa=$(mktemp "$TASK_DIR/x.XXXX")
bg_p ADV "begin; select pg_advisory_xact_lock(hashtextextended('backlink_contact_selection:source:$WS:$T7',0)); select pg_sleep(7); commit;" "$fa"; holding ADV
r2=$(D tick true); wait || true
[[ $(jq -r ".out.selections[] | select(.sourceResolutionTaskId==\"$T7\") | .disposition" <<<"$r2") = LOCK_TIMEOUT ]] || die "O11 lock timeout: $r2"
a7=$(attempt "$T7"); [[ $a7 = retry_scheduled\|contention\|1\|1\|LOCK_TIMEOUT\|* && $(auto_dec "$T7") = 0 ]] || die "O11 attempt: $a7"
[[ $(q "select next_attempt_at between now() + interval '40 seconds' and now() + interval '60 seconds' from backlink_auto_contact_selection_attempts where source_resolution_task_id='$T7'") = t ]] || die "O11 delay 1"
D tick true >/dev/null; D tick true >/dev/null; [[ $(attempt "$T7") = "$a7" ]] || die "O11 immediate retry loop"
q "update backlink_auto_contact_selection_attempts set next_attempt_at = now() - interval '1 second' where source_resolution_task_id='$T7'" >/dev/null   # test-only time travel
bg_p ROWX "begin; insert into backlink_email_suppressions values ('$WS','unrelated-o11@fixture.test'); select pg_sleep(4.5); commit;" "$fa"; holding ROWX
r2=$(D tick true); wait || true
a7=$(attempt "$T7"); [[ $a7 = retry_scheduled\|contention\|2\|2\|RETRY_LATER\|* ]] || die "O11 retry later: $a7 / $r2"
[[ $(q "select next_attempt_at between now() + interval '100 seconds' and now() + interval '120 seconds' from backlink_auto_contact_selection_attempts where source_resolution_task_id='$T7'") = t ]] || die "O11 delay 2 (backoff)"
q "update backlink_auto_contact_selection_attempts set next_attempt_at = now() - interval '1 second' where source_resolution_task_id='$T7'" >/dev/null
r2=$(D tick true)
[[ $(jq -r ".out.selections[] | select(.sourceResolutionTaskId==\"$T7\") | .disposition" <<<"$r2") = created && $(auto_dec "$T7") = 1 && $(attempt "$T7") = decided\|decided\|3\|* ]] || die "O11 recovery: $r2"
[[ $(resume_runs) = 2 ]] || die "O11 resume after recovery"
! grep -qi deadlock "$LOGS/driver-stderr.log" "$fa" || die "O11 deadlock"
echo "PASS O11 a held source lock -> LOCK_TIMEOUT (5 s), a busy fact table -> RETRY_LATER; both recoverable (retry_scheduled, backoff 60 s then 120 s, never terminal), not re-attempted before due (2 extra ticks: unchanged), then decided and resumed once"

echo "=== O12 contact forbidden after the decision -> resume refused ==="
T8=$(mk 8); r2=$(D select "$WS" "$T8"); ID8=$(jq -r '.out.decisionId' <<<"$r2"); [[ $(jq -r '.out.disposition' <<<"$r2") = created ]] || die "O12 fixture: $r2"
q "insert into backlink_email_suppressions values ('$WS','w8a@fixture.test')" >/dev/null
r2=$(D resume "$WS" "$ID8"); [[ $(jq -r '.out.outcome' <<<"$r2") = alternative_required && $(jq -r '.out.reasonCodes[0]' <<<"$r2") = EMAIL_SUPPRESSED ]] || die "O12 resume: $r2"
D tick true >/dev/null
[[ $(q "select count(*) from automation_runs where idempotency_key='backlinks-autonomy:auto-contact-selection-resume:$ID8'") = 0 ]] || die "O12 a run was created"
T8B=$(mk 18); r2=$(D select "$WS" "$T8B"); ID8B=$(jq -r '.out.decisionId' <<<"$r2")
q "update backlink_contacts set do_not_contact_at = now() where id='$(A 18)'" >/dev/null
r2=$(D resume "$WS" "$ID8B"); [[ $(jq -r '.out.outcome' <<<"$r2") = alternative_required && $(jq -r '.out.reasonCodes[0]' <<<"$r2") = CONTACT_OPPOSED ]] || die "O12 opposition: $r2"
echo "PASS O12 the selected contact suppressed (or opposed) AFTER the decision: resume refused by PostgreSQL re-validation ($(jq -c '.out.reasonCodes' <<<"$r2")), no run, no task, also on the next tick"

echo "=== O13 evidence expired after the decision -> resume refused ==="
T9=$(mk 9 ok "interval '30 days' - interval '6 seconds'"); r2=$(D select "$WS" "$T9"); ID9=$(jq -r '.out.decisionId' <<<"$r2")
[[ $(jq -r '.out.disposition' <<<"$r2") = created ]] || die "O13 fixture (must be fresh at decision time): $r2"
sleep 7
r2=$(D resume "$WS" "$ID9"); [[ $(jq -r '.out.outcome' <<<"$r2") = alternative_required && $(jq -r '.out.reasonCodes[0]+"|"+.out.reasonCodes[1]' <<<"$r2") = "EVIDENCE_EXPIRED|EVALUATION_DEFERRED" ]] || die "O13: $r2"
[[ $(q "select count(*) from automation_runs where idempotency_key='backlinks-autonomy:auto-contact-selection-resume:$ID9'") = 0 ]] || die "O13 run"
echo "PASS O13 evidence that crossed 30 days after the decision: resume refused ($(jq -c '.out.reasonCodes' <<<"$r2")), no run"

echo "=== O14 cross-workspace refusal ==="
r2=$(D resume "$WS2" "$ID1"); [[ $(jq -r '.out.outcome+"|"+.out.reasonCodes[0]' <<<"$r2") = "refused|DECISION_NOT_FOUND" ]] || die "O14 resume: $r2"
T10=$(mk 10); r2=$(D select "$WS2" "$T10"); [[ $(jq -r '.error' <<<"$r2") != null ]] || die "O14 select must fail: $r2"
for sql in "select * from public.record_backlink_auto_contact_selection_attempt('$WS2','$T10','NOT_SELECTED','DEFERRED','[]')" \
           "select * from public.record_authoritative_backlink_auto_contact_decision('$WS2','$T10','auto-contact-selection:$T10:v1',null)"; do
  out=$("${W[@]}" -Atc "$sql" 2>&1) && die "O14 accepted: $sql"; [[ $out = *SCOPE_INVALID* ]] || die "O14 reason: $out"
done
[[ $("${W[@]}" -Atc "select count(*) from public.list_backlink_auto_contact_selection_candidates('$WS2',100)") = 0 && $("${W[@]}" -Atc "select count(*) from public.list_backlink_auto_contact_decisions_for_resume('$WS2',100)") = 0 ]] || die "O14 listing leak"
[[ $(q "select count(*) from backlink_auto_contact_selection_attempts where workspace_id='$WS2'")$(q "select count(*) from automation_runs where workspace_id='$WS2'") = 00 ]] || die "O14 writes in WS2"
echo "PASS O14 another workspace cannot see, decide, schedule or resume a source/decision of WS1 (DECISION_NOT_FOUND / SCOPE_INVALID, empty listings, nothing written in WS2)"

echo "=== O16 workspace controls and dry_run ==="
T19=$(mk 19); ID19=$(D select "$WS" "$T19" | jq -r '.out.decisionId')
q "update automation_workspace_controls set backlink_autonomy_enabled=false where workspace_id='$WS'" >/dev/null
T11=$(mk 11); before=$(snapshot_db)
r2=$(D tick true); [[ $(jq '.out.selections | length' <<<"$r2")$(jq '.out.resumes | length' <<<"$r2") = 00 && $(snapshot_db) = "$before" ]] || die "O16 disabled workspace: $r2"
r2=$(D resume "$WS" "$ID19"); [[ $(jq -r '.out.outcome+"|"+.out.reasonCodes[0]' <<<"$r2") = "retry_scheduled|WORKSPACE_AUTONOMY_DISABLED" ]] || die "O16 the SQL must re-check the control: $r2"
[[ $("${W[@]}" -Atc "select count(*) from public.list_backlink_auto_contact_selection_candidates('$WS',100)") = 0 ]] || die "O16 listing"
q "update automation_workspace_controls set backlink_autonomy_enabled=true, disabled_reason='paused by operator' where workspace_id='$WS'" >/dev/null
r2=$(D tick true); [[ $(jq '.out.selections | length' <<<"$r2") = 0 && $(snapshot_db) = "$before" ]] || die "O16 disabled_reason: $r2"
q "update automation_workspace_controls set disabled_reason=null where workspace_id='$WS'" >/dev/null
[[ $(q "select count(*) from automation_runs where mode<>'dry_run'") = 0 ]] || die "O16 non dry_run run"
echo "PASS O16 backlink_autonomy_enabled=false or a disabled_reason: no listing, no selection, no resume (the SQL functions re-check the control even if the caller claims it is enabled); every run is dry_run"

echo "=== production tick composition (flag on) ==="
rr0=$(resume_runs); r2=$(D production true); echo "$r2" >"$LOGS/production-on.json"; rr1=$(resume_runs)
RUN11=$(q "select r.id from automation_runs r join backlink_auto_contact_decisions d on r.idempotency_key='backlinks-autonomy:auto-contact-selection-resume:'||d.id where d.source_resolution_task_id='$T11'")
n=$(jq -r '.out.autoContactSelectionResumedRuns' <<<"$r2")
[[ -n $RUN11 && $n = $((rr1 - rr0)) && $n -ge 1 && $(jq '.out.workerRuns | length' <<<"$r2") = "$n" && $(jq -r ".out.workerRuns | index(\"$RUN11\") != null" <<<"$r2") = true ]] || die "production composition: $r2"
echo "PASS runBacklinkAutonomyProductionTick with autoSelectContacts composed: $n pending source(s) decided and resumed (incl. T11 -> run $RUN11), every resumed run handed to the existing lifecycle/worker loop"

echo "=== O15 no provider, campaign, reservation or send attempt ==="
c=$(q "select (select count(*) from backlink_campaigns)||'|'||(select count(*) from backlink_outreach)||'|'||(select count(*) from backlink_outreach_attempts)||'|'||(select count(*) from backlink_outreach_initial_attempt_snapshots)||'|'||(select count(*) from automation_tasks where task_kind not in ('backlinks.contact_resolution','backlinks.contact_validation'))||'|'||(select count(*) from automation_tasks where task_kind='backlinks.contact_validation' and (status<>'queued' or claimed_at is not null or attempt_count<>0))")
[[ $c = "0|0|0|0|0|0" ]] || die "O15 downstream rows: $c"
dml=$(q "select coalesce(string_agg(proname,','),'') from pg_proc where pronamespace='public'::regnamespace and proname in ('record_authoritative_backlink_auto_contact_decision','list_backlink_auto_contact_selection_candidates','record_backlink_auto_contact_selection_attempt','list_backlink_auto_contact_decisions_for_resume','prepare_backlink_auto_contact_decision_resume','_backlink_contact_selection_evaluate_internal','_backlink_contact_selection_snapshot_internal','list_backlink_auto_contact_resume_candidates','begin_backlink_auto_contact_decision_resume','complete_backlink_auto_contact_decision_resume','record_backlink_auto_contact_decision_resume_error','_backlink_auto_contact_resume_transition')
  and prosrc ~* '(insert\s+into|update|delete\s+from)\s+public\.(backlink_outreach|backlink_campaign|automation_|[a-z_]*reservation)'")
[[ -z $dml ]] || die "O15 a decision/orchestration function writes downstream: $dml"
! grep -nE "fetch\(|zerobounce|brave|resend|createSupabaseAdminClient" -i "$ROOT/lib/automation/backlink-auto-contact-selection-service.ts" || die "O15 provider reference in the service"
echo "PASS O15 0 campaign, 0 outreach, 0 send attempt, 0 initial-attempt reservation, no task beyond contact_validation, every contact_validation task still queued/unclaimed (no ZeroBounce); no writer/evaluator/orchestration function contains DML on outreach/campaign/automation/reservation tables; the service has no provider/network reference"

echo "=== permissions ==="
for f in 'list_backlink_auto_contact_selection_candidates(uuid,integer)' 'record_backlink_auto_contact_selection_attempt(uuid,uuid,text,text,jsonb)' 'list_backlink_auto_contact_decisions_for_resume(uuid,integer)' 'prepare_backlink_auto_contact_decision_resume(uuid,uuid)' 'list_backlink_auto_contact_resume_candidates(uuid,integer)' 'begin_backlink_auto_contact_decision_resume(uuid,uuid)' 'complete_backlink_auto_contact_decision_resume(uuid,uuid,uuid,uuid)' 'record_backlink_auto_contact_decision_resume_error(uuid,uuid)'; do
  for role in anon authenticated service_role norixo_contact_snapshot_reader norixo_contact_selection_evaluator norixo_auto_contact_decision_producer; do
    [[ $(q "select has_function_privilege('$role','public.$f','execute')") = f ]] || die "$role can execute $f"
  done
  [[ $(q "select has_function_privilege('norixo_auto_contact_selection_writer','public.$f','execute')") = t ]] || die "writer cannot execute $f"
done
out=$(q "select count(*) from public.list_backlink_auto_contact_selection_candidates('$WS',5)" 2>&1) && die "superuser session accepted"; [[ $out = *FORBIDDEN* ]] || die "forbidden reason: $out"
out=$("${W[@]}" -Atc "select count(*) from public.backlink_auto_contact_selection_attempts" 2>&1) && die "writer reads the attempt table"
[[ $(q "select count(*) from information_schema.role_table_grants where grantee='norixo_auto_contact_selection_writer'") = 0 ]] || die "writer has table grants"
echo "PASS the 8 orchestration/lifecycle functions are executable ONLY by norixo_auto_contact_selection_writer (session_user checked); no API role, no service_role, no table privilege"
echo 'ALL AUTO-CONTACT-ORCHESTRATOR-01 TESTS PASSED'
