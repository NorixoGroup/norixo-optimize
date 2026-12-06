#!/usr/bin/env bash
# Prepared by ALT-01-C R3, corrected by R4-B. DO NOT run without a separate validation authorization.
# Disposable private-socket PostgreSQL 16 only. No external URL, provider or production credentials (N-7 allow-list).
#   ALT01C_VALIDATION_AUTHORIZED=yes ORCH_LOG_DIR=<existing directory outside the worktree> bash <this file>
# Order: shared instance (baseline before C, install refusals on a copy, C, targeted tests), then, one instance at a time,
# the differential parity matrix, ORCHESTRATOR-01 (O01-O16) and ORCHESTRATOR-02 (R01-R16), all with C installed.
set -euo pipefail
umask 077
: "${ALT01C_VALIDATION_AUTHORIZED:?Set only for the separately authorized validation mission}"
[[ "$ALT01C_VALIDATION_AUTHORIZED" = yes ]] || exit 1
: "${ORCH_LOG_DIR:?Use an existing directory outside the worktree}"
# N-7: the whole run happens in a minimal environment built from an allow-list. Nothing else is inherited: no provider
# key or secret (Google, Supabase, ZeroBounce, BrightData or any other), no connection target, no runtime hook.
if [[ ${1:-} != --clean-env ]]; then
  tool_path=''
  for tool in node jq python3 git; do
    found=$(command -v "$tool") || { echo "FAIL required local tool missing: $tool"; exit 1; }
    [[ $found = /* ]] || { echo "FAIL tool is not an absolute path: $tool"; exit 1; }
    tool_path="$tool_path$(dirname "$found"):"
  done
  ENV_HOME=$(mktemp -d /private/tmp/norixo-alt01c-env.XXXXXXXX)
  trap 'case "$ENV_HOME" in /private/tmp/norixo-alt01c-env.*) rm -rf "$ENV_HOME";; esac' EXIT
  rc=0
  /usr/bin/env -i PATH="${tool_path}/usr/local/opt/postgresql@16/bin:/usr/bin:/bin:/usr/sbin:/sbin" \
    HOME="$ENV_HOME" TMPDIR="$ENV_HOME" LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8 \
    ALT01C_VALIDATION_AUTHORIZED="$ALT01C_VALIDATION_AUTHORIZED" ORCH_LOG_DIR="$ORCH_LOG_DIR" \
    /bin/bash "$0" --clean-env || rc=$?
  exit "$rc"
fi
# The argument alone proves nothing: verify the environment itself (names only, values are never printed).
allowed=' PATH HOME TMPDIR LANG LC_ALL ALT01C_VALIDATION_AUTHORIZED ORCH_LOG_DIR PWD OLDPWD SHLVL _ '
for name in $(compgen -e); do
  [[ $allowed = *" $name "* ]] || { echo "FAIL variable outside the allow-list: $name"; exit 1; }
done
[[ $HOME = /private/tmp/norixo-alt01c-env.* && $TMPDIR = "$HOME" ]] || { echo "FAIL private HOME/TMPDIR required"; exit 1; }
export GIT_OPTIONAL_LOCKS=0
HERE=$(cd "$(dirname "$0")" && pwd -P)
REPO=$(cd "$HERE/.." && pwd -P)
LOG_BASE=$(cd "$ORCH_LOG_DIR" && pwd -P)
case "$LOG_BASE/" in "$REPO"/*) echo "FAIL ORCH_LOG_DIR must be outside the worktree"; exit 1;; esac
# One directory per instance, created here: a previous run's evidence (server logs included) is never overwritten.
for area in shared-context acl-install parity orchestrator-01 orchestrator-02; do mkdir "$LOG_BASE/$area"; done
export ORCH_LOG_DIR="$LOG_BASE/shared-context"
ALT01C_DONE=no
# Reuse platform/real automation migrations and fixtures; the setup creates the instance and its scoped cleanup.
source "$HERE/backlink-auto-contact-orchestrator-postgres-setup.sh"
# Keep the real exit status; an incomplete run can never exit 0. cleanup() removes only this run's TASK_DIR.
alt01c_exit() {
  local rc=$?
  trap - EXIT
  set +e
  cleanup
  if [[ $rc -eq 0 && $ALT01C_DONE != yes ]]; then rc=1; fi
  echo "ALT01C harness exit=$rc"
  exit "$rc"
}
trap alt01c_exit EXIT
# Effective target of every following statement.
version=$(q 'show server_version_num')
[[ $version =~ ^16[0-9]{4}$ ]] || die "PostgreSQL major 16 required, got $version"
[[ $(q 'show data_directory') = "$TASK_DIR/data" && $(q 'show unix_socket_directories') = "$TASK_DIR/socket" ]] || die "unexpected instance"
[[ $(q 'show port') = 55432 && -z $(q 'show listen_addresses') && -z $(q 'select inet_server_addr()') ]] || die "instance must be a private socket without TCP"
echo "PASS effective target: PostgreSQL $version, private socket $TASK_DIR/socket, port 55432, no TCP"

C=20261203200000_add_auto_contact_continuation.sql
# Mailbox RPC uses this foundation column; the shared fixture's simplified contacts omit it.
q 'alter table public.backlink_contacts add column last_verified_at timestamptz' >/dev/null
M 20260924000000_add_backlink_contact_mailbox_verifications.sql
M 20261203000000_add_canonical_mailbox_undeliverable_exclusion.sql
M 20261203100000_refine_auto_contact_resume_classification.sql
export ALT01C_SOCKET="$TASK_DIR/socket" ALT01C_PORT=55432
cd "$ROOT"
# Capture complete fixed-time initial evaluations/snapshots BEFORE C, then run against installed C.
"$ROOT/node_modules/.bin/tsx" scripts/backlink-auto-contact-shared-context.test.ts baseline 2>&1 | tee "$ORCH_LOG_DIR/alt01c-baseline.log"

# ---- D-01: installation refusals and acceptance on throw-away copies of the pre-C database (virgin install = main db) ----
BASE_PSQL=("$PG_BIN/psql" -X -q -v ON_ERROR_STOP=1 -h "$TASK_DIR/socket" -p 55432)
T1DB=("${BASE_PSQL[@]}" -d template1)
ACLDB=("${BASE_PSQL[@]}" -d alt01c_acl)
owner=$(q 'select current_user')
"${T1DB[@]}" -c 'create database alt01c_acl template postgres'
expect_refusal() { # label, expected error, grant, revoke
  local rc=0 out
  "${T1DB[@]}" -c "$3"
  out=$("${ACLDB[@]}" -f "$ROOT/supabase/migrations/$C" 2>&1) || rc=$?
  "${T1DB[@]}" -c "$4"
  printf '%s\n' "$out" >"$LOG_BASE/acl-install/$1.log"
  [[ $rc -ne 0 && $out = *"$2"* ]] || die "install refusal $1: rc=$rc"
  [[ $("${ACLDB[@]}" -Atc "select to_regclass('public.backlink_auto_contact_continuations') is null") = t ]] || die "install refusal $1 left objects behind"
  echo "PASS install refused: $1 ($2)"
}
expect_refusal writer-granted-to-api-role CONTINUATION_UNEXPECTED_EFFECTIVE_PRIVILEGE \
  'grant norixo_auto_contact_selection_writer to authenticated' 'revoke norixo_auto_contact_selection_writer from authenticated'
expect_refusal predefined-role-inherited CONTINUATION_UNEXPECTED_EFFECTIVE_PRIVILEGE \
  'grant pg_read_all_data to anon' 'revoke pg_read_all_data from anon'
expect_refusal predefined-role-set-only CONTINUATION_UNEXPECTED_EFFECTIVE_PRIVILEGE \
  'create role authenticator noinherit; grant pg_read_all_data to authenticator with inherit false' 'drop role authenticator'
expect_refusal api-role-can-assume-owner CONTINUATION_APPLICATION_ROLE_CAN_ASSUME_ADMIN \
  "grant \"$owner\" to service_role" "revoke \"$owner\" from service_role"
# N-4: operating-system level roles and replication, direct, indirect or SET-only, refused on application roles.
SERVER=CONTINUATION_APPLICATION_ROLE_SERVER_ACCESS
expect_refusal server-program-direct "$SERVER" \
  'grant pg_execute_server_program to anon' 'revoke pg_execute_server_program from anon'
expect_refusal server-write-indirect "$SERVER" \
  'create role alt01c_bridge nologin; grant pg_write_server_files to alt01c_bridge; grant alt01c_bridge to authenticated' 'drop role alt01c_bridge'
expect_refusal server-read-set-only "$SERVER" \
  'grant pg_read_server_files to norixo_contact_snapshot_reader with inherit false' 'revoke pg_read_server_files from norixo_contact_snapshot_reader'
expect_refusal application-replication CONTINUATION_APPLICATION_ROLE_REPLICATION \
  'alter role norixo_contact_selection_evaluator replication' 'alter role norixo_contact_selection_evaluator noreplication'
# Accepted: Supabase-like default privileges are cleaned up, and an unrelated predefined-role member is not an application path.
"${T1DB[@]}" -c 'create role alt01c_platform_reporting; grant pg_read_all_data, pg_read_server_files, pg_execute_server_program to alt01c_platform_reporting'
"${ACLDB[@]}" -c 'alter default privileges in schema public grant all on tables to anon, authenticated, service_role; alter default privileges in schema public grant all on sequences to anon, authenticated, service_role; alter default privileges in schema public grant execute on functions to anon, authenticated, service_role'
"${ACLDB[@]}" -f "$ROOT/supabase/migrations/$C" >"$LOG_BASE/acl-install/default-privileges.log" 2>&1 || die "install with default privileges and an unrelated reader"
"${ACLDB[@]}" -Atc 'select public._backlink_auto_contact_continuation_assert_acl()' >/dev/null
[[ $("${ACLDB[@]}" -Atc "select count(*) from public._backlink_auto_contact_continuation_protected_objects() o cross join lateral aclexplode(o.object_acl) a where a.grantee in ('anon'::regrole,'authenticated'::regrole,'service_role'::regrole) or a.grantee=0") = 0 ]] || die "default privileges survived"
"${T1DB[@]}" -c 'drop database alt01c_acl'
"${T1DB[@]}" -c 'drop role alt01c_platform_reporting'
echo "PASS install accepted with default privileges removed and an unrelated predefined-role member"

M "$C"
"$ROOT/node_modules/.bin/tsx" scripts/backlink-auto-contact-shared-context.test.ts verify 2>&1 | tee "$ORCH_LOG_DIR/alt01c-verify.log"
# All evidence belongs outside the worktree; neither historical files nor the parity lock are rewritten.
"${P[@]}" -Atc "select p.oid::regprocedure, p.prosecdef, p.provolatile, p.proconfig, p.proacl from pg_proc p where p.pronamespace='public'::regnamespace and (p.proname like '%continuation%' or p.proname like '%contact_selection%') order by 1" >"$ORCH_LOG_DIR/alt01c-effective-functions.txt"
"$PG_BIN/pg_ctl" -D "$TASK_DIR/data" -m fast -w stop >/dev/null

# ---- Existing suites with C installed: temporary launcher copies only; protected harnesses, tests and lock unchanged ----
export ALT01C_REPO="$ROOT" ALT01C_LAUNCHERS="$TASK_DIR"
python3 -I - <<'PY'
import os,pathlib
root=pathlib.Path(os.environ['ALT01C_REPO']); out=pathlib.Path(os.environ['ALT01C_LAUNCHERS'])
def derive(source,target,replacements):
    s=(root/'scripts'/source).read_text()
    for old,new in replacements:
        assert s.count(old)==1,(source,old)
        s=s.replace(old,new)
    (out/target).write_text(s)
# differential parity matrix
marker='echo "=== differential bench: PostgreSQL versus TypeScript R1 on identical canonical data and reference time ==="'
install='''# ALT-01-C effective functions must precede the unchanged differential matrix.
[[ $("${P[@]}" -Atc 'show server_version_num') =~ ^16[0-9]{4}$ ]] || exit 1
"${P[@]}" -c "create role norixo_auto_contact_selection_writer login nosuperuser nobypassrls; create table automation_workspace_controls(workspace_id uuid,backlinks_enabled boolean,backlink_autonomy_enabled boolean,disabled_reason text)" >/dev/null
for migration in 20261202800000_add_auto_contact_selection_orchestration.sql 20261202900000_add_auto_contact_decision_resume_lifecycle.sql 20261203100000_refine_auto_contact_resume_classification.sql 20261203200000_add_auto_contact_continuation.sql; do
  "${P[@]}" -f "$ROOT/supabase/migrations/$migration" >/dev/null
done
echo "PASS ALT-01-C installed before the differential matrix"
'''
derive('backlink-contact-selection-parity-postgres-harness.sh','parity-after-c.sh',
  [('ROOT=$(cd "$(dirname "$0")/.." && pwd -P)','ROOT=${ALT01C_REPO:?}'),(marker,install+marker)])
# ORCHESTRATOR-01 / -02
source_line='source "$(cd "$(dirname "$0")" && pwd -P)/backlink-auto-contact-orchestrator-postgres-setup.sh"'
orch='''source "${ALT01C_REPO:?}/scripts/backlink-auto-contact-orchestrator-postgres-setup.sh"
[[ $(q 'show server_version_num') =~ ^16[0-9]{4}$ ]] || die "PostgreSQL major 16 required"
q 'alter table public.backlink_contacts add column last_verified_at timestamptz' >/dev/null
for migration in 20260924000000_add_backlink_contact_mailbox_verifications.sql 20261203000000_add_canonical_mailbox_undeliverable_exclusion.sql 20261203100000_refine_auto_contact_resume_classification.sql 20261203200000_add_auto_contact_continuation.sql; do M "$migration"; done
echo "PASS ALT-01-C installed before the regression suite"'''
# B-1: ALT-01-B (20261203100000) retired list_backlink_auto_contact_decisions_for_resume: EXECUTE is revoked from every
# role, the writer included, and is NEVER granted back. Only the temporary copies replace the obsolete expectations, each
# by an exact single-occurrence substitution, with assertions on the authorized queue instead.
RETIRED='list_backlink_auto_contact_decisions_for_resume'
orch01=[(source_line,orch),
 # O14: same isolation objective on the authorized queue, plus the refusal of the retired listing
 (r'''[[ $("${W[@]}" -Atc "select count(*) from public.list_backlink_auto_contact_selection_candidates('$WS2',100)") = 0 && $("${W[@]}" -Atc "select count(*) from public.list_backlink_auto_contact_decisions_for_resume('$WS2',100)") = 0 ]] || die "O14 listing leak"''',
  r'''[[ $("${W[@]}" -Atc "select count(*) from public.list_backlink_auto_contact_selection_candidates('$WS2',100)") = 0 && $("${W[@]}" -Atc "select count(*) from public.list_backlink_auto_contact_resume_candidates('$WS2',100)") = 0 ]] || die "O14 listing leak"
retired=$("${W[@]}" -Atc "select count(*) from public.list_backlink_auto_contact_decisions_for_resume('$WS2',100)" 2>&1) && die "O14 the retired listing is executable by the writer"
[[ $retired = *"permission denied"* ]] || die "O14 retired listing reason: $retired"'''),
 # permissions: the writer-only set keeps 8 members, the retired listing being replaced by the supervision listing
 (r'''record_backlink_auto_contact_selection_attempt(uuid,uuid,text,text,jsonb)' 'list_backlink_auto_contact_decisions_for_resume(uuid,integer)' ''',
  r'''record_backlink_auto_contact_selection_attempt(uuid,uuid,text,text,jsonb)' 'list_backlink_auto_contact_resume_supervision(uuid,integer)' '''),
 (r'''echo 'ALL AUTO-CONTACT-ORCHESTRATOR-01 TESTS PASSED''' + "'",
  r'''for role in anon authenticated service_role norixo_contact_snapshot_reader norixo_contact_selection_evaluator norixo_auto_contact_decision_producer norixo_auto_contact_selection_writer; do
  [[ $(q "select has_function_privilege('$role','public.list_backlink_auto_contact_decisions_for_resume(uuid,integer)','execute')") = f ]] || die "$role can execute the retired listing"
done
echo "PASS the retired listing is executable by no role, the writer included"
echo 'ALL AUTO-CONTACT-ORCHESTRATOR-01 TESTS PASSED''' + "'")]
orch02=[(source_line,orch),
 # R01 saturation: the five oldest decisions fill the authorized queue at limit 5 while the sixth waits
 (r'''old=$("${W[@]}" -Atc "select string_agg(x::text, ',') from public.list_backlink_auto_contact_decisions_for_resume('$WS',5) x")
[[ $old = *"${IDS[0]}"* && $old = *"${IDS[4]}"* && $old != *"$ID36"* ]] || die "R01 the ORCHESTRATOR-01 listing should show the saturation: $old"
''', r'''saturated=$("${W[@]}" -Atc "select string_agg(decision_id::text, ',') from public.list_backlink_auto_contact_resume_candidates('$WS',5)")
[[ $saturated = "${IDS[0]},${IDS[1]},${IDS[2]},${IDS[3]},${IDS[4]}" && $(listed "$ID36") = 1 ]] || die "R01 the queue must start saturated by the five oldest decisions, the sixth waiting: $saturated"
retired=$("${W[@]}" -Atc "select count(*) from public.list_backlink_auto_contact_decisions_for_resume('$WS',5)" 2>&1) && die "R01 the retired listing is executable by the writer"
[[ $retired = *"permission denied"* ]] || die "R01 retired listing reason: $retired"
'''),
 # R01 fairness / no starvation: after one tick the sixth decision alone holds the queue
 (r'''-z $(outcome_of "$r" "$ID36") ]] || die "R01 tick1: $r"
''', r'''-z $(outcome_of "$r" "$ID36") ]] || die "R01 tick1: $r"
progressed=$("${W[@]}" -Atc "select string_agg(decision_id::text, ',') from public.list_backlink_auto_contact_resume_candidates('$WS',5)")
[[ $progressed = "$ID36" ]] || die "R01 starvation: after tick1 the queue must hold the sixth decision alone: $progressed"
'''),
 # R01 durability: no refused decision ever comes back
 (r'''old2=$("${W[@]}" -Atc "select count(*) from public.list_backlink_auto_contact_decisions_for_resume('$WS',5) x where x::text in ('${IDS[0]}','${IDS[1]}','${IDS[2]}','${IDS[3]}','${IDS[4]}')")
''', r'''relisted=$("${W[@]}" -Atc "select count(*) from public.list_backlink_auto_contact_resume_candidates('$WS',100) where decision_id::text in ('${IDS[0]}','${IDS[1]}','${IDS[2]}','${IDS[3]}','${IDS[4]}')")
[[ $relisted = 0 ]] || die "R01 a durably refused decision came back into the queue: $relisted"
'''),
 (r'''tick3 finds an empty active queue; the ORCHESTRATOR-01 listing would still return those $old2 refused decisions forever (saturation)"
echo "proof old listing (limit 5): $old ; new queue after tick1 excludes them" >"$LOGS/r01-saturation.txt"''',
  r'''tick3 finds an empty active queue; the queue started saturated by the 5, then held the 6th alone, and none of them came back; the retired listing is refused to the writer"
echo "proof queue before tick1 (limit 5): $saturated ; after tick1: $progressed ; refused relisted: $relisted" >"$LOGS/r01-saturation.txt"''')]
derive('backlink-auto-contact-orchestrator-postgres-harness.sh','orchestrator-01-after-c.sh',orch01)
derive('backlink-auto-contact-resume-lifecycle-postgres-harness.sh','orchestrator-02-after-c.sh',orch02)
# Static guards on the copies: the retired listing survives only in refusal assertions, no dangling variable, no
# refusal assertion lost, and every scenario keeps its header and its PASS line.
import re
for source,target,letter in (('backlink-auto-contact-orchestrator-postgres-harness.sh','orchestrator-01-after-c.sh','O'),
                             ('backlink-auto-contact-resume-lifecycle-postgres-harness.sh','orchestrator-02-after-c.sh','R')):
    text=(out/target).read_text(); original=(root/'scripts'/source).read_text()
    for line in text.splitlines():
        if RETIRED in line:
            assert ('2>&1) && die' in line) or ('has_function_privilege' in line) or ('proname in (' in line), (target,line[:120])
        assert not (RETIRED in line and re.search(r'\bgrant\b',line)), (target,'never re-granted')
    assert not re.search(r'\$\{?old2?\b',text), (target,'dangling old/old2')
    assert text.count('|| die') >= original.count('|| die'), (target,'assertion lost')
    for n in range(1,17):
        tag=f'{letter}{n:02d}'
        assert re.search(rf'echo "=== {tag}\b',text) and re.search(rf'echo "PASS {tag}\b',text), (target,tag)
PY
PARITY_LOG_DIR="$LOG_BASE/parity" bash "$TASK_DIR/parity-after-c.sh" 2>&1 | tee "$LOG_BASE/parity/run.log"
ORCH_LOG_DIR="$LOG_BASE/orchestrator-01" bash "$TASK_DIR/orchestrator-01-after-c.sh" 2>&1 | tee "$LOG_BASE/orchestrator-01/run.log"
grep -q 'ALL AUTO-CONTACT-ORCHESTRATOR-01 TESTS PASSED' "$LOG_BASE/orchestrator-01/run.log" || die "ORCHESTRATOR-01 incomplete"
ORCH_LOG_DIR="$LOG_BASE/orchestrator-02" bash "$TASK_DIR/orchestrator-02-after-c.sh" 2>&1 | tee "$LOG_BASE/orchestrator-02/run.log"
grep -q 'ALL AUTO-CONTACT-ORCHESTRATOR-02 TESTS PASSED' "$LOG_BASE/orchestrator-02/run.log" || die "ORCHESTRATOR-02 incomplete"
# All 32 scenarios actually reported success.
for n in 01 02 03 04 05 06 07 08 09 10 11 12 13 14 15 16; do
  grep -q "^PASS O$n " "$LOG_BASE/orchestrator-01/run.log" || die "scenario O$n did not pass"
  grep -q "^PASS R$n " "$LOG_BASE/orchestrator-02/run.log" || die "scenario R$n did not pass"
done
grep -q 'ALT01C shared-context targeted validation completed' "$LOG_BASE/shared-context/alt01c-verify.log" || die "targeted validation incomplete"
ALT01C_DONE=yes
echo "ALT-01-C validation suites completed; evidence in $LOG_BASE"
