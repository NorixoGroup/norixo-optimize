#!/usr/bin/env bash
# AUTO-CONTACT-CANONICAL-READ-FIX-01: an e-mail-less candidate must not make a whole source unreadable.
#   ORCH_LOG_DIR=<dir outside the worktree> scripts/backlink-auto-contact-email-less-candidate-postgres-harness.sh
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/backlink-auto-contact-orchestrator-postgres-setup.sh"
q 'alter table public.backlink_contacts add column last_verified_at timestamptz' >/dev/null
for m in 20260924000000_add_backlink_contact_mailbox_verifications 20261203000000_add_canonical_mailbox_undeliverable_exclusion \
  20261203100000_refine_auto_contact_resume_classification 20261203200000_add_auto_contact_continuation \
  20261204000000_add_auto_contact_durable_fairness 20261204100000_add_auto_contact_resume_recovery 20261204200000_add_autonomy_service_actor; do M "$m.sql"; done

FORM=3f000000-0000-4000-8000-000000000001; FORM2=3f000000-0000-4000-8000-000000000002; BAD=3f000000-0000-4000-8000-000000000003; GONE=3f000000-0000-4000-8000-000000000004
D=10000000-0000-4000-8000-000000000001
q "insert into backlink_contacts(id,workspace_id,domain_id,email_normalized,contact_status) values ('$FORM','$WS','$D',null,'unverified'),('$FORM2','$WS','$D',null,'unverified'),('$BAD','$WS','$D','Not An Address','unverified'),('$GONE','$WS','$D',null,'do_not_contact')" >/dev/null
add() { q "update automation_tasks set output = jsonb_set(output,'{createdContactIds}',(output->'createdContactIds') || to_jsonb('$2'::text)) where id='$1'" >/dev/null; }
only() { q "update automation_tasks set output = jsonb_set(output,'{createdContactIds}','$2'::jsonb) where id='$1'" >/dev/null; }

MIXED=$(mk 1); add "$MIXED" $FORM                 # two e-mail candidates + one contact form
FORMS=$(mk 2 single); only "$FORMS" "[\"$FORM\",\"$FORM2\"]"   # no e-mail at all
MALFORMED=$(mk 3); add "$MALFORMED" $BAD
# production shape: e-mail candidates without any observation (no producer is wired), plus one contact form
q "insert into backlink_contacts(id,workspace_id,domain_id,email_normalized,contact_status) values ('3f000000-0000-4000-8000-000000000005','$WS','$D','info@fixture.test','unverified')" >/dev/null
BARE=$(mk 4 single); only "$BARE" "[\"3f000000-0000-4000-8000-000000000005\",\"$FORM\"]"

ev() { "${P[@]}" -U norixo_contact_selection_evaluator -Atc "select (r->>'outcome')||'|'||(r->'reasonCodes'->>0)||'|'||coalesce(r->>'readFailure','')||'|'||coalesce(r->>'selectedContactId','') from (select public.evaluate_backlink_contact_selection('$WS','$1') r) x"; }
eq() { [[ "$2" == $3 ]] || die "$1: got '$2' want '$3'"; echo "PASS $1: $2"; }

eq "before: one contact form blocks the whole source" "$(ev "$MIXED")" 'DEFERRED|CANONICAL_READ_FAILED|CONTACT_SNAPSHOT_ELIGIBILITY_UNKNOWN|'
fnacl > "$TASK_DIR/before"
M 20261211090000_treat_email_less_contact_candidates_as_ineligible.sql
fnacl > "$TASK_DIR/after"
cmp -s "$TASK_DIR/before" "$TASK_DIR/after" || die "the fix changed a function ACL or security mode"
q 'select public._backlink_auto_contact_continuation_assert_acl()' >/dev/null; echo "PASS ACL unchanged, ACL assertion green"

eq "after: the contact form is ignored, the proven editor is selected" "$(ev "$MIXED")" "AUTO_SELECTED|THRESHOLD_AND_GAP_MET||$(A 1)"
eq "after: only e-mail-less candidates" "$(ev "$FORMS")" 'BLOCKED|NO_ADMISSIBLE_CANDIDATE||'
eq "after: a malformed address still fails closed" "$(ev "$MALFORMED")" 'DEFERRED|CANONICAL_READ_FAILED|CONTACT_SNAPSHOT_ELIGIBILITY_UNKNOWN|'
eq "after: production shape is a business deferral, not a read failure" "$(ev "$BARE")" 'DEFERRED|UNCERTAIN_CANDIDATES||'
eq "an e-mail-less opposed contact keeps its opposition" "$(q "select public._backlink_contact_selection_eligibility_internal('$WS','$GONE','$OPP')->>'reasons'")" '*DO_NOT_CONTACT*EMAIL_UNAVAILABLE_OR_INVALID*'
eq "writer login records the decision" "$("${W[@]}" -Atc "select disposition||'|'||outcome from public.record_authoritative_backlink_auto_contact_decision('$WS','$MIXED','fix-01-writer-key-0001',null)")" 'created|AUTO_SELECTED'
echo "FIX-01 email-less candidate validation completed"
