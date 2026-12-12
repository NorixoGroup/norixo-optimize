#!/usr/bin/env bash
# AUTO-CONTACT-SELECTION-PRODUCTION-COMPLETION-01: resolution -> observations -> evaluation -> decision on a disposable
# PostgreSQL 16. Websites and contact storage are SIMULATED; worker, resolver, producer login, SQL contracts, evaluator
# and writer are the real ones.
#   ORCH_LOG_DIR=<dir outside the worktree> scripts/backlink-contact-observation-pipeline-postgres-harness.sh
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/backlink-auto-contact-orchestrator-postgres-setup.sh"
q 'alter table public.backlink_contacts alter column id set default gen_random_uuid(), add column last_verified_at timestamptz, add column linkedin_url text, add column contact_form_url text, add column full_name text, add column role_title text' >/dev/null
for m in 20260922000000_add_claim_next_backlink_autonomy_task 20260924000000_add_backlink_contact_mailbox_verifications 20261203000000_add_canonical_mailbox_undeliverable_exclusion \
  20261203100000_refine_auto_contact_resume_classification 20261203200000_add_auto_contact_continuation \
  20261204000000_add_auto_contact_durable_fairness 20261204100000_add_auto_contact_resume_recovery 20261204200000_add_autonomy_service_actor \
  20261211090000_treat_email_less_contact_candidates_as_ineligible; do M "$m.sql"; done
( cd "$ROOT" && PIPELINE_SOCKET="$TASK_DIR/socket" PIPELINE_PORT=55432 NEXT_PUBLIC_SUPABASE_URL=https://norixo-test.invalid SUPABASE_SERVICE_ROLE_KEY=synthetic-test-key-not-a-secret \
  "$ROOT/node_modules/.bin/tsx" scripts/backlink-contact-observation-pipeline-postgres-driver.ts )
