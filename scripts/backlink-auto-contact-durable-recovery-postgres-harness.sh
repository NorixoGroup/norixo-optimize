#!/usr/bin/env bash
# AUTO-CONTACT-ALT-01-C-02-B-05-C: disposable PostgreSQL 16 (private socket, no TCP) harness of the durable fairness persistence (M-D).
# Same installation sequence as the B-04 integration launcher, then M-D with catalogue/ACL comparison, then the TypeScript tests.
#   ALT04_VALIDATION_AUTHORIZED=yes ORCH_LOG_DIR=<dir outside the worktree> scripts/backlink-auto-contact-durable-fairness-postgres-harness.sh
set -euo pipefail
[[ ${ALT04_VALIDATION_AUTHORIZED:-} = yes ]] || { echo "ALT04_VALIDATION_AUTHORIZED=yes required"; exit 2; }
ALT04_DONE=no
source "$(dirname "${BASH_SOURCE[0]}")/backlink-auto-contact-orchestrator-postgres-setup.sh"
fin() { local rc=$?; trap - EXIT; set +e; cleanup; if [[ $rc -eq 0 && $ALT04_DONE != yes ]]; then rc=1; fi; echo "B05C harness exit=$rc"; exit "$rc"; }
trap fin EXIT
[[ $(q 'show server_version_num') =~ ^16[0-9]{4}$ ]] || die "PostgreSQL major 16 required"
[[ $(q 'show port') = 55432 && -z $(q 'show listen_addresses') && -z $(q 'select inet_server_addr()') ]] || die "private socket without TCP required"
q 'alter table public.backlink_contacts add column last_verified_at timestamptz' >/dev/null
M 20260924000000_add_backlink_contact_mailbox_verifications.sql
M 20261203000000_add_canonical_mailbox_undeliverable_exclusion.sql
M 20261203100000_refine_auto_contact_resume_classification.sql
M 20261203200000_add_auto_contact_continuation.sql
q 'select public._backlink_auto_contact_continuation_assert_acl()' >/dev/null
echo "PASS earlier migrations installed; ACL assertion green"
# catalogue snapshot before M-D (functions: definition + ACL; tables: grants)
snap() { "${P[@]}" -Atc "select p.oid::regprocedure::text||'|'||md5(p.prosrc)||'|'||coalesce(p.proacl::text,'')||'|'||p.prosecdef::text from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname not in ('pg_catalog','information_schema') order by 1"; }
tsnap() { "${P[@]}" -Atc "select c.oid::regclass::text||'|'||coalesce(c.relacl::text,'')||'|'||c.relrowsecurity::text from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind in ('r','S') order by 1"; }
snap > "$TASK_DIR/s0"; tsnap > "$TASK_DIR/t0"
M 20261204000000_add_auto_contact_durable_fairness.sql
snap > "$TASK_DIR/s1"; tsnap > "$TASK_DIR/t1"
# nothing existing changed except the inventory function body
changed=$(comm -23 <(sort "$TASK_DIR/s0") <(sort "$TASK_DIR/s1") | cut -d'|' -f1 | sort -u | tr '\n' ' ')
[[ "$changed" = "_backlink_auto_contact_continuation_expected_objects() " ]] || die "M-D changed existing functions: $changed"
[[ -z $(comm -23 <(sort "$TASK_DIR/t0") <(sort "$TASK_DIR/t1")) ]] || die "M-D changed an existing table ACL/RLS"
added_f=$(comm -13 <(sort "$TASK_DIR/s0") <(sort "$TASK_DIR/s1") | cut -d'|' -f1 | grep -vc '_expected_objects' || true)
added_t=$(comm -13 <(sort "$TASK_DIR/t0") <(sort "$TASK_DIR/t1") | grep -c . || true)
[[ $added_f = 21 && $added_t = 4 ]] || die "M-D must add exactly 21 functions and 4 tables (got $added_f / $added_t)"
q 'select public._backlink_auto_contact_continuation_assert_acl()' >/dev/null
echo "PASS M-D installed: 21 functions + 4 tables added, only the inventory function replaced, ACL assertion green, no existing ACL/RLS changed"
snap > "$TASK_DIR/s2"; tsnap > "$TASK_DIR/t2"
M 20261204100000_add_auto_contact_resume_recovery.sql
snap > "$TASK_DIR/s3"; tsnap > "$TASK_DIR/t3"
changed2=$(comm -23 <(sort "$TASK_DIR/s2") <(sort "$TASK_DIR/s3") | cut -d'|' -f1 | sort -u | tr '\n' ' ')
[[ "$changed2" = "_backlink_auto_contact_continuation_expected_objects() " ]] || die "M-E changed existing functions: $changed2"
[[ -z $(comm -23 <(sort "$TASK_DIR/t2") <(sort "$TASK_DIR/t3")) ]] || die "M-E changed an existing table ACL/RLS"
[[ $(comm -13 <(sort "$TASK_DIR/s2") <(sort "$TASK_DIR/s3") | cut -d'|' -f1 | grep -vc '_expected_objects' || true) = 1 && $(comm -13 <(sort "$TASK_DIR/t2") <(sort "$TASK_DIR/t3") | grep -c . || true) = 0 ]] || die "M-E must add exactly one function and no table"
q 'select public._backlink_auto_contact_continuation_assert_acl()' >/dev/null
echo "PASS M-E installed: 1 function added, only the inventory function replaced, ACL assertion green"
inv=$(q "select count(*)||'/'||count(*) filter (where writer_rpc) from public._backlink_auto_contact_continuation_expected_objects()")
echo "INVENTORY $inv"
ALT04_SOCKET="$TASK_DIR/socket" node_modules/.bin/tsx scripts/backlink-auto-contact-durable-recovery-postgres.test.ts run 2>&1 | tee "$ORCH_LOG_DIR/run.log"
grep -q '^B05C recovery postgres validation completed: ' "$ORCH_LOG_DIR/run.log" || die "validation incomplete"
ALT04_DONE=yes
