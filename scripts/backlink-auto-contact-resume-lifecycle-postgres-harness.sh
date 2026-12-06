#!/usr/bin/env bash
# AUTO-CONTACT-ORCHESTRATOR-02: R01-R16, durable/fair/idempotent lifecycle of the automatic decision resumes.
# Same disposable PostgreSQL 16 setup as ORCHESTRATOR-01 (private socket, port 55432, no TCP), real migrations, the real
# TypeScript service and repositories through the driver, dedicated logins. Interruptions are real process exits of the driver.
source "$(cd "$(dirname "$0")" && pwd -P)/backlink-auto-contact-orchestrator-postgres-setup.sh"

rs() { q "select coalesce((select state||'|'||attempt_count||'|'||consecutive_temporary_count||'|'||last_reason_codes::text||'|'||coalesce(resume_run_id::text,'')||'|'||coalesce(resume_task_id::text,'')||'|'||(terminal_at is not null) from backlink_auto_contact_decision_resumes where decision_id='$1'),'NONE')"; }
sel() { local t; t=$(mk "$@"); D select "$WS" "$t" | jq -r '.out.decisionId'; }
due() { q "update backlink_auto_contact_decision_resumes set next_attempt_at = now() - interval '1 second' where decision_id='$1'" >/dev/null; }   # test-only time travel
runs_of() { q "select count(*) from automation_runs where idempotency_key='backlinks-autonomy:auto-contact-selection-resume:$1'"; }
tasks_of() { q "select count(*) from automation_tasks k join automation_runs r on r.id=k.run_id where r.idempotency_key='backlinks-autonomy:auto-contact-selection-resume:$1'"; }
run_of() { q "select coalesce((select id::text from automation_runs where idempotency_key='backlinks-autonomy:auto-contact-selection-resume:$1'),'')"; }
task_of() { q "select coalesce((select k.id::text from automation_tasks k join automation_runs r on r.id=k.run_id where r.idempotency_key='backlinks-autonomy:auto-contact-selection-resume:$1'),'')"; }
next_in() { q "select next_attempt_at between now() + interval '$2' - interval '15 seconds' and now() + interval '$2' from backlink_auto_contact_decision_resumes where decision_id='$1'"; }
listed() { "${W[@]}" -Atc "select count(*) from public.list_backlink_auto_contact_resume_candidates('$WS',100) where decision_id='$1'"; }
outcome_of() { jq -r ".out.resumes[] | select(.decisionId==\"$2\") | .outcome" <<<"$1"; }
suppress() { q "insert into backlink_email_suppressions values ('$WS','$1')" >/dev/null; }

echo "=== R15 flag absent or invalid -> no new behaviour ==="
before=$(snapshot_db)
for v in UNSET false TRUE 1 ' true'; do r=$(D tick "$v"); [[ $(jq -r '.out.disabled' <<<"$r") = true && $(jq -c '.calls' <<<"$r") = '{}' ]] || die "R15 [$v]: $r"; done
r=$(D production UNSET); [[ $(jq -r '.out.autoContactSelectionResumedRuns' <<<"$r") = 0 && $(jq -c '.calls' <<<"$r") = '{}' ]] || die "R15 production: $r"
[[ $(snapshot_db) = "$before" && $(q "select count(*) from backlink_auto_contact_decision_resumes") = 0 ]] || die "R15 database changed"
echo "PASS R15 flag absent / false / TRUE / 1 / ' true': disabled before any database call, no lifecycle row, database unchanged"

echo "=== R01 five durably refused decisions, then a sixth valid one: progression ==="
IDS=(); for n in 31 32 33 34 35; do IDS+=("$(sel $n)"); suppress "w${n}a@fixture.test"; done
ID36=$(sel 36)
for id in "${IDS[@]}" "$ID36"; do [[ $id =~ ^[0-9a-f-]{36}$ ]] || die "R01 fixture decision: $id"; done
old=$("${W[@]}" -Atc "select string_agg(x::text, ',') from public.list_backlink_auto_contact_decisions_for_resume('$WS',5) x")
[[ $old = *"${IDS[0]}"* && $old = *"${IDS[4]}"* && $old != *"$ID36"* ]] || die "R01 the ORCHESTRATOR-01 listing should show the saturation: $old"
r=$(D tick true); echo "$r" >"$LOGS/r01-tick1.json"
[[ $(jq '[.out.resumes[] | select(.outcome=="alternative_required")] | length' <<<"$r") = 5 && -z $(outcome_of "$r" "$ID36") ]] || die "R01 tick1: $r"
r=$(D tick true); echo "$r" >"$LOGS/r01-tick2.json"
[[ $(outcome_of "$r" "$ID36") = run_created && $(jq '.out.resumes | length' <<<"$r") = 1 ]] || die "R01 tick2: $r"
old2=$("${W[@]}" -Atc "select count(*) from public.list_backlink_auto_contact_decisions_for_resume('$WS',5) x where x::text in ('${IDS[0]}','${IDS[1]}','${IDS[2]}','${IDS[3]}','${IDS[4]}')")
r=$(D tick true); [[ $(jq '.out.resumes | length' <<<"$r") = 0 ]] || die "R01 tick3 must find an empty active queue: $r"
for id in "${IDS[@]}"; do [[ $(rs "$id") = alternative_required\|1\|0\|*EMAIL_SUPPRESSED*\|\|\|true ]] || die "R01 refused state $id: $(rs $id)"; done
echo "PASS R01 limit 5: tick1 classifies the 5 durably refused decisions (alternative_required, EMAIL_SUPPRESSED), tick2 resumes the 6th ($ID36), tick3 finds an empty active queue; the ORCHESTRATOR-01 listing would still return those $old2 refused decisions forever (saturation)"
echo "proof old listing (limit 5): $old ; new queue after tick1 excludes them" >"$LOGS/r01-saturation.txt"

echo "=== R03 successful resume: durable exclusion from the active queue ==="
RUN36=$(run_of "$ID36"); TASK36=$(task_of "$ID36")
[[ $(rs "$ID36") = "resumed|1|0|[]|$RUN36|$TASK36|true" && $(listed "$ID36") = 0 ]] || die "R03: $(rs $ID36)"
r=$(D tick true); [[ -z $(outcome_of "$r" "$ID36") ]] || die "R03 relisted"
[[ $(q "select string_agg(coalesce(from_state,'-')||'>'||to_state, ',' order by id) from backlink_auto_contact_decision_resume_events where decision_id='$ID36'") = "pending>pending,pending>resumed" ]] || die "R03 history"
out=$(q "update backlink_auto_contact_decision_resumes set state='pending', terminal_at=null, resumed_at=null, resume_run_id=null, resume_task_id=null where decision_id='$ID36'" 2>&1) && die "R03 a terminal row was reopened"
[[ $out = *AUTO_CONTACT_RESUME_TERMINAL* ]] || die "R03 reason: $out"
out=$(q "delete from backlink_auto_contact_decision_resume_events where decision_id='$ID36'" 2>&1) && die "R03 history deleted"
echo "PASS R03 resumed (run $RUN36, task $TASK36, terminal_at set) and never listed again; history pending>pending>resumed; terminal row and history immutable (even for the owner)"

echo "=== R04 replay: same run and task ==="
for i in 1 2; do r=$(D resume "$WS" "$ID36"); [[ $(jq -r '.out.outcome+"|"+.out.runId+"|"+.out.taskId' <<<"$r") = "resumed|$RUN36|$TASK36" ]] || die "R04 replay $i: $r"; done
[[ $("${W[@]}" -Atc "select status from public.complete_backlink_auto_contact_decision_resume('$WS','$ID36','$RUN36','$TASK36')") = RESUMED ]] || die "R04 complete replay"
out=$("${W[@]}" -Atc "select status from public.complete_backlink_auto_contact_decision_resume('$WS','$ID36','$RUN36','$RUN36')" 2>&1) && die "R04 another chain accepted"
[[ $out = *AUTO_CONTACT_RESUME_CHAIN_MISMATCH* && $(runs_of "$ID36")$(tasks_of "$ID36") = 11 && $(rs "$ID36") = "resumed|1|0|[]|$RUN36|$TASK36|true" ]] || die "R04 counts: $out"
echo "PASS R04 resume and complete replays return the same run/task; a different chain is refused (CHAIN_MISMATCH); 1 run, 1 task, no extra attempt"

echo "=== R05 contact removed: durable refusal of the current decision ==="
ID50=$(sel 50)
out=$(q "delete from backlink_contacts where id='$(A 50)'" 2>&1) && die "R05 the selected contact was hard-deleted"
suppress "w50a@fixture.test"
r=$(D resume "$WS" "$ID50"); [[ $(jq -r '.out.outcome+"|"+.out.reasonCodes[0]' <<<"$r") = "alternative_required|EMAIL_SUPPRESSED" ]] || die "R05: $r"
[[ $(rs "$ID50") = alternative_required\|1\|0\|*\|\|\|true && $(listed "$ID50") = 0 && $(runs_of "$ID50") = 0 ]] || die "R05 state: $(rs $ID50)"
r=$(D resume "$WS" "$ID50"); [[ $(jq -r '.out.outcome' <<<"$r") = alternative_required && $(rs "$ID50") = alternative_required\|1\|* ]] || die "R05 replay"
echo "PASS R05 a hard delete of the selected contact is impossible (immutable decision reference), its removal from the contactable set (suppression) refuses the decision durably: alternative_required, terminal, no run, never re-attempted"

echo "=== R06 contact archived / opposed / address changed ==="
ID51=$(sel 51); q "update backlink_contacts set archived_at=now(), contact_status='archived' where id='$(A 51)'" >/dev/null
ID52=$(sel 52); q "update backlink_contacts set do_not_contact_at=now(), contact_status='do_not_contact' where id='$(A 52)'" >/dev/null
ID53=$(sel 53); q "update backlink_contacts set email_normalized='changed53@fixture.test' where id='$(A 53)'" >/dev/null
for p in "$ID51:CONTACT_ARCHIVED" "$ID52:CONTACT_OPPOSED" "$ID53:ADDRESS_CHANGED"; do
  r=$(D resume "$WS" "${p%%:*}"); [[ $(jq -r '.out.outcome' <<<"$r") = alternative_required && $(jq -c '.out.reasonCodes' <<<"$r") = *"${p##*:}"* ]] || die "R06 ${p##*:}: $r"
  [[ $(runs_of "${p%%:*}") = 0 && $(rs "${p%%:*}") = alternative_required*true ]] || die "R06 state ${p##*:}"
done
echo "PASS R06 archived -> CONTACT_ARCHIVED, opposed -> CONTACT_OPPOSED, address changed -> ADDRESS_CHANGED: alternative_required, terminal, no run"

echo "=== R07 evidence expired: state usable by a future alternative search ==="
T54=$(mk 54 ok "interval '30 days' - interval '6 seconds'"); ID54=$(D select "$WS" "$T54" | jq -r '.out.decisionId')
[[ $ID54 =~ ^[0-9a-f-]{36}$ ]] || die "R07 fixture"
sleep 7
r=$(D resume "$WS" "$ID54"); [[ $(jq -r '.out.outcome+"|"+.out.reasonCodes[0]' <<<"$r") = "alternative_required|EVIDENCE_EXPIRED" ]] || die "R07: $r"
alt=$(q "select d.workspace_id||'|'||d.opportunity_id||'|'||d.source_resolution_task_id||'|'||d.selected_contact_id||'|'||r.last_reason_codes::text from backlink_auto_contact_decision_resumes r join backlink_auto_contact_decisions d on d.id=r.decision_id where r.decision_id='$ID54' and r.state='alternative_required'")
[[ $alt = "$WS|$OPP|$T54|$(A 54)|"*EVIDENCE_EXPIRED* ]] || die "R07 alternative input: $alt"
[[ $(q "select count(*) from backlink_opportunities where id='$OPP' and archived_at is null") = 1 && $(q "select status from automation_tasks where id='$T54'") = completed ]] || die "R07 the opportunity must not be abandoned"
echo "PASS R07 expired evidence -> alternative_required (EVIDENCE_EXPIRED, EVALUATION_DEFERRED); the row gives workspace/opportunity/source task/excluded contact/reasons to ALTERNATIVE-CONTACT-01; opportunity and source untouched"
echo "alternative input: $alt" >"$LOGS/r07-alternative.txt"

echo "=== R08 transient error: deferred, never excluded ==="
ID55=$(sel 55)
r=$(AUTO_ORCH_FAULT=throw-task D resume "$WS" "$ID55"); [[ $(jq -r '.out.outcome+"|"+.out.reasonCodes[0]' <<<"$r") = "error|RESUME_CHAIN_ERROR" ]] || die "R08: $r"
[[ $(rs "$ID55") = retry_scheduled\|1\|1\|\[\"RESUME_CHAIN_ERROR\"\]\|\|\|false && $(next_in "$ID55" '60 seconds') = t && $(runs_of "$ID55")$(tasks_of "$ID55") = 10 ]] || die "R08 state: $(rs $ID55)"
r=$(D tick true); [[ -z $(outcome_of "$r" "$ID55") ]] || die "R08 retried before due"
due "$ID55"; r=$(D tick true); [[ $(outcome_of "$r" "$ID55") = run_existing ]] || die "R08 recovery: $r"
[[ $(runs_of "$ID55")$(tasks_of "$ID55") = 11 && $(rs "$ID55") = resumed\|2\|0\|* ]] || die "R08 final: $(rs $ID55)"
echo "PASS R08 a transient failure while building the chain -> retry_scheduled (RESUME_CHAIN_ERROR, +60 s, not terminal), not retried before due, then resumed on the same run (1 run, 1 task)"

echo "=== R09 LOCK_TIMEOUT and RETRY_LATER: bounded retries ==="
ID56=$(sel 56); T56=$(q "select source_resolution_task_id from backlink_auto_contact_decisions where id='$ID56'"); fa=$(mktemp "$TASK_DIR/x.XXXX")
bg_p ADV "begin; select pg_advisory_xact_lock(hashtextextended('backlink_contact_selection:source:$WS:$T56',0)); select pg_sleep(7); commit;" "$fa"; holding ADV
r=$(D resume "$WS" "$ID56"); wait || true
[[ $(jq -r '.out.outcome+"|"+.out.reasonCodes[0]' <<<"$r") = "retry_scheduled|LOCK_TIMEOUT" && $(next_in "$ID56" '60 seconds') = t ]] || die "R09 lock timeout: $r / $(rs $ID56)"
D tick true >/dev/null; D tick true >/dev/null; [[ $(rs "$ID56") = retry_scheduled\|1\|1\|* ]] || die "R09 retried before due"
due "$ID56"
bg_p ROWX "begin; insert into backlink_email_suppressions values ('$WS','unrelated-r09@fixture.test'); select pg_sleep(4.5); commit;" "$fa"; holding ROWX
r=$(D resume "$WS" "$ID56"); wait || true
[[ $(jq -r '.out.outcome+"|"+.out.reasonCodes[0]' <<<"$r") = "retry_scheduled|RETRY_LATER" && $(rs "$ID56") = retry_scheduled\|2\|2\|* && $(next_in "$ID56" '120 seconds') = t ]] || die "R09 retry later: $r / $(rs $ID56)"
due "$ID56"; r=$(D resume "$WS" "$ID56"); [[ $(jq -r '.out.outcome' <<<"$r") = run_created && $(rs "$ID56") = resumed\|3\|0\|* ]] || die "R09 recovery: $r"
! grep -qi deadlock "$fa" "$LOGS/driver-stderr.log" 2>/dev/null || die "R09 deadlock"
echo "PASS R09 LOCK_TIMEOUT (5 s) then RETRY_LATER (bounded NOWAIT): retry_scheduled at +60 s then +120 s, not terminal, not retried before due, then resumed once"

echo "=== R02 deferred resume: no attempt before it is due ==="
ID40=$(sel 40)
q "update automation_workspace_controls set backlink_autonomy_enabled=false where workspace_id='$WS'" >/dev/null
r=$(D resume "$WS" "$ID40"); [[ $(jq -r '.out.outcome+"|"+.out.reasonCodes[0]' <<<"$r") = "retry_scheduled|WORKSPACE_AUTONOMY_DISABLED" ]] || die "R02 fixture: $r"
q "update automation_workspace_controls set backlink_autonomy_enabled=true where workspace_id='$WS'" >/dev/null
s0=$(rs "$ID40"); ev0=$(q "select count(*) from backlink_auto_contact_decision_resume_events where decision_id='$ID40'")
r=$(D tick true); r2=$(D tick true); [[ -z $(outcome_of "$r" "$ID40")$(outcome_of "$r2" "$ID40") && $(listed "$ID40") = 0 ]] || die "R02 listed before due"
r=$(D resume "$WS" "$ID40"); [[ $(jq -r '.out.outcome' <<<"$r") = not_due ]] || die "R02 direct: $r"
[[ $(rs "$ID40") = "$s0" && $(q "select count(*) from backlink_auto_contact_decision_resume_events where decision_id='$ID40'") = "$ev0" && $(runs_of "$ID40") = 0 ]] || die "R02 something was written before due"
echo "PASS R02 a retry_scheduled resume is neither listed (2 ticks) nor re-attempted (direct call -> not_due, no write, no new event) before next_attempt_at"

echo "=== R10 workspace disabled then re-enabled ==="
q "update automation_workspace_controls set backlink_autonomy_enabled=false where workspace_id='$WS'" >/dev/null
ID41=$(sel 41); due "$ID40"
r=$(D tick true); [[ $(jq '.out.resumes | length' <<<"$r") = 0 && $(rs "$ID41") = NONE ]] || die "R10 disabled tick: $r"
q "update automation_workspace_controls set backlink_autonomy_enabled=true where workspace_id='$WS'" >/dev/null
r=$(D tick true); [[ $(outcome_of "$r" "$ID40") = run_created && $(outcome_of "$r" "$ID41") = run_created ]] || die "R10 re-enabled: $r"
[[ $(rs "$ID40") = resumed\|2\|0\|* && $(rs "$ID41") = resumed\|1\|0\|* ]] || die "R10 states"
echo "PASS R10 while the workspace is disabled nothing is listed or written (and a direct attempt is only deferred, R02); once re-enabled both decisions are resumed"

echo "=== R11 interruption after revalidation / after the run ==="
ID58=$(sel 58); r=$(AUTO_ORCH_FAULT=crash-after-begin D resume "$WS" "$ID58"); [[ $(jq -r '.crashed' <<<"$r") = begin ]] || die "R11 crash1: $r"
[[ $(rs "$ID58") = pending\|1\|0\|*\|false && $(runs_of "$ID58") = 0 && $(listed "$ID58") = 0 ]] || die "R11 lease after crash1: $(rs $ID58)"
[[ $(jq -r '.out.outcome' <<<"$(D resume "$WS" "$ID58")") = in_progress ]] || die "R11 in-flight lease must hold"
due "$ID58"; r=$(D tick true); [[ $(outcome_of "$r" "$ID58") = run_created && $(runs_of "$ID58")$(tasks_of "$ID58") = 11 ]] || die "R11 recovery1: $r"
ID57=$(sel 57); r=$(AUTO_ORCH_FAULT=crash-after-run D resume "$WS" "$ID57"); [[ $(jq -r '.crashed' <<<"$r") = run ]] || die "R11 crash2: $r"
RUN57=$(run_of "$ID57"); [[ -n $RUN57 && $(tasks_of "$ID57") = 0 && $(rs "$ID57") = pending\|1\|* ]] || die "R11 after crash2"
r=$(D tick true); [[ -z $(outcome_of "$r" "$ID57") ]] || die "R11 relisted during the lease"
due "$ID57"; r=$(D tick true)
[[ $(outcome_of "$r" "$ID57") = run_existing && $(run_of "$ID57") = "$RUN57" && $(runs_of "$ID57")$(tasks_of "$ID57") = 11 && $(rs "$ID57") = resumed\|2\|0\|"[]"\|"$RUN57"\|* ]] || die "R11 recovery2: $r / $(rs $ID57)"
echo "PASS R11 crash after the revalidation (lease, nothing created) and crash after the run creation: in-flight lease respected, then recovery on the SAME run with exactly 1 run and 1 task"

echo "=== R12 interruption after the task / after the state record ==="
ID59=$(sel 59); r=$(AUTO_ORCH_FAULT=crash-after-task D resume "$WS" "$ID59"); [[ $(jq -r '.crashed' <<<"$r") = task ]] || die "R12 crash: $r"
RUN59=$(run_of "$ID59"); TASK59=$(task_of "$ID59"); [[ -n $TASK59 && $(rs "$ID59") = pending\|* ]] || die "R12 after crash (must not be declared resumed)"
due "$ID59"; r=$(D tick true)
[[ $(outcome_of "$r" "$ID59") = run_existing && $(rs "$ID59") = "resumed|2|0|[]|$RUN59|$TASK59|true" && $(runs_of "$ID59")$(tasks_of "$ID59") = 11 ]] || die "R12 recovery: $r / $(rs $ID59)"
ID60=$(sel 60); r=$(AUTO_ORCH_FAULT=crash-after-complete D resume "$WS" "$ID60"); [[ $(jq -r '.crashed' <<<"$r") = complete && $(rs "$ID60") = resumed* ]] || die "R12 crash4: $r"
r=$(D tick true); [[ -z $(outcome_of "$r" "$ID60") ]] || die "R12 relisted after complete"
r=$(D resume "$WS" "$ID60"); [[ $(jq -r '.out.outcome+"|"+.out.runId' <<<"$r") = "resumed|$(run_of $ID60)" && $(runs_of "$ID60")$(tasks_of "$ID60") = 11 ]] || die "R12 replay4: $r"
echo "PASS R12 crash after the task: the resume is NOT declared done, the replay completes it with the same run $RUN59 and task $TASK59; crash after the state record: nothing left to do, replay returns the same chain"

echo "=== R13 two concurrent ticks: one effective resume ==="
ID61=$(sel 61); ID62=$(sel 62); fa=$(mktemp "$TASK_DIR/x.XXXX"); fb=$(mktemp "$TASK_DIR/x.XXXX")
( D tick true >"$fa" ) & ( D tick true >"$fb" ) & wait
( D resume "$WS" "$ID62" >>"$fa" ) & ( D resume "$WS" "$ID62" >>"$fb" ) & wait
for id in "$ID61" "$ID62"; do
  [[ $(runs_of "$id")$(tasks_of "$id") = 11 && $(rs "$id") = resumed* && $(q "select count(*) from backlink_auto_contact_decision_resume_events where decision_id='$id' and to_state='resumed'") = 1 ]] || die "R13 $id: $(rs $id)"
done
echo "outputs: $(cat "$fa" "$fb" | jq -rc '[.out.resumes[]?.outcome, .out.outcome?] | map(select(.!=null)) | join(",")' | tr '\n' ' ')"
! grep -qi deadlock "$fa" "$fb" "$LOGS/driver-stderr.log" 2>/dev/null || die "R13 deadlock"
echo "PASS R13 two concurrent ticks and two concurrent direct resumes: exactly 1 run, 1 task and 1 'resumed' transition per decision (per-decision lock + in-flight lease + idempotent keys)"

echo "=== R14 workspace isolation ==="
r=$(D resume "$WS2" "$ID61"); [[ $(jq -r '.out.outcome+"|"+.out.reasonCodes[0]' <<<"$r") = "refused|DECISION_NOT_FOUND" ]] || die "R14 resume: $r"
out=$("${W[@]}" -Atc "select * from public.complete_backlink_auto_contact_decision_resume('$WS2','$ID61','$(run_of $ID61)','$(task_of $ID61)')" 2>&1) && die "R14 complete accepted"; [[ $out = *DECISION_NOT_FOUND* ]] || die "R14 complete reason: $out"
ID63=$(sel 63)
out=$("${W[@]}" -Atc "select * from public.record_backlink_auto_contact_decision_resume_error('$WS2','$ID63')" 2>&1) && die "R14 error accepted"
[[ $("${W[@]}" -Atc "select count(*) from public.list_backlink_auto_contact_resume_candidates('$WS2',100)") = 0 && $(q "select count(*) from backlink_auto_contact_decision_resumes where workspace_id='$WS2' or decision_id='$ID63'") = 0 ]] || die "R14 rows"
echo "PASS R14 another workspace cannot begin, complete, fail or list a WS1 decision (NOT_FOUND / refused), and nothing is written"

echo "=== R16 no provider, campaign, reservation or send attempt ==="
c=$(q "select (select count(*) from backlink_campaigns)||'|'||(select count(*) from backlink_outreach)||'|'||(select count(*) from backlink_outreach_attempts)||'|'||(select count(*) from backlink_outreach_initial_attempt_snapshots)||'|'||(select count(*) from automation_tasks where task_kind not in ('backlinks.contact_resolution','backlinks.contact_validation'))||'|'||(select count(*) from automation_tasks where task_kind='backlinks.contact_validation' and (status<>'queued' or claimed_at is not null or attempt_count<>0))||'|'||(select count(*) from automation_runs where mode<>'dry_run' or (idempotency_key like 'backlinks-autonomy:auto-contact-selection-resume:%' and requested_by is not null))")
[[ $c = "0|0|0|0|0|0|0" ]] || die "R16 downstream rows: $c"
dml=$(q "select coalesce(string_agg(proname,','),'') from pg_proc where pronamespace='public'::regnamespace and (proname like '%auto_contact%' or proname like '%contact_selection%') and prosrc ~* '(insert\s+into|update|delete\s+from)\s+public\.(backlink_outreach|backlink_campaign|automation_|[a-z_]*reservation)'")
[[ -z $dml ]] || die "R16 DML downstream in: $dml"
! grep -nE "fetch\(|zerobounce|brave|resend|createSupabaseAdminClient" -i "$ROOT/lib/automation/backlink-auto-contact-selection-service.ts" || die "R16 provider reference"
for f in 'list_backlink_auto_contact_resume_candidates(uuid,integer)' 'begin_backlink_auto_contact_decision_resume(uuid,uuid)' 'complete_backlink_auto_contact_decision_resume(uuid,uuid,uuid,uuid)' 'record_backlink_auto_contact_decision_resume_error(uuid,uuid)'; do
  for role in anon authenticated service_role norixo_contact_snapshot_reader norixo_contact_selection_evaluator norixo_auto_contact_decision_producer; do
    [[ $(q "select has_function_privilege('$role','public.$f','execute')") = f ]] || die "$role can execute $f"
  done
done
[[ $(q "select count(*) from information_schema.role_table_grants where grantee='norixo_auto_contact_selection_writer'") = 0 ]] || die "writer has table grants"
echo "PASS R16 0 campaign, 0 outreach, 0 send attempt, 0 reservation, only dry_run runs with requested_by NULL, every contact_validation task still queued/unclaimed; no lifecycle/selection function writes downstream; no provider reference; lifecycle functions writer-only"
echo "summary: decisions=$(q "select count(*) from backlink_auto_contact_decisions") lifecycle=$(q "select string_agg(state||':'||n, ',') from (select state, count(*) n from backlink_auto_contact_decision_resumes group by state order by state) s") events=$(q "select count(*) from backlink_auto_contact_decision_resume_events")"
echo 'ALL AUTO-CONTACT-ORCHESTRATOR-02 TESTS PASSED'
