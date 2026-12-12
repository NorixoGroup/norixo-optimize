/**
 * R3-C1 non-regression lock: the TypeScript R1 evaluator and the authoritative PostgreSQL evaluator must not evolve silently apart.
 *  1. Policy constants are asserted on BOTH sources (threshold, margin, freshness, weights, role and mailbox rules, extractor).
 *  2. A content lock (sha256) of every file that defines either evaluator: any change fails this test until the differential bench
 *     (scripts/backlink-contact-selection-parity-postgres-harness.sh) has been re-run and the lock is updated DELIBERATELY with
 *     PARITY_LOCK_UPDATE=1. No database, no network.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(__dirname, "..");
const LOCK = join(ROOT, "scripts", "backlink-contact-selection-parity.lock.json");
const FILES = [
  "lib/backlinks/services/autoContactSelection.ts",
  "lib/backlinks/services/autoContactSelectionAdapter.ts",
  "lib/backlinks/services/contactSelectionCanonicalSnapshot.ts",
  "supabase/migrations/20261202400000_add_contact_selection_snapshot.sql",
  "supabase/migrations/20261202600000_add_contact_selection_authoritative_evaluator.sql",
  // ALT-01-B: the canonical eligibility (MAILBOX_UNDELIVERABLE, EXCLUDED_IN_CHAIN) consumed by both evaluators is re-issued here
  "supabase/migrations/20261203000000_add_canonical_mailbox_undeliverable_exclusion.sql",
  // ALT-01-C: re-issues the SQL evaluator and snapshot (anchored forms, historical wrappers) and adds the continuation.
  // The differential bench must run with this migration installed (temporary launcher of the ALT-01-C harness).
  "supabase/migrations/20261203200000_add_auto_contact_continuation.sql",
  // AUTO-CONTACT: the EFFECTIVE canonical eligibility is re-issued here (e-mail-less contacts are ineligible)
  "supabase/migrations/20261211090000_treat_email_less_contact_candidates_as_ineligible.sql",
] as const;
const read = (f: string) => readFileSync(join(ROOT, f), "utf8");

// 1. the same policy on both sides
const r1 = read(FILES[0]); const adapter = read(FILES[1]); const sql = read(FILES[4]);
for (const needle of ['AUTO_CONTACT_POLICY = "auto-contact-selection-v1"', "30 * 24 * 60 * 60 * 1000", "ranked[0].score < 85", "ranked[0]!.score - ranked[1]!.score < 20",
  "(c.relevanceProven ? 20 : 0) + (c.editorialRoleProven ? 15 : 0) + 30 + 20 + 15", "when > now || now - when > MAX_AGE_MS"]) assert.ok(r1.includes(needle), `R1 changed: ${needle}`);
for (const needle of ["/^(editor|editorial director|editor in chief)$/i", "/^marketing manager$/i", "/^(info|contact|hello|support)@/i", '"contact-resolution-selection-v1"',
  "fact.organizationUrl === `https://${input.hostname}` && fact.subjectUrl === input.targetUrl", 'return deferred("OPPORTUNITY_RELEVANCE_UNPROVEN")']) assert.ok(adapter.includes(needle), `adapter changed: ${needle}`);
for (const needle of ["'policyVersion', 'auto-contact-selection-v1', 'minScore', 85, 'minMargin', 20, 'maxEvidenceAgeDays', 30",
  "'weights', jsonb_build_object('relevance', 20, 'editorialRole', 15, 'emailBase', 30, 'officialSource', 20, 'coherence', 15)",
  "'extractorVersion', 'contact-resolution-selection-v1'", "lower(v_role) in ('editor','editorial director','editor in chief')", "lower(v_role) = 'marketing manager'",
  "'^(info|contact|hello|support)@'", "p_now - v_when > make_interval(days => (v_policy->>'maxEvidenceAgeDays')::int)", "'OPPORTUNITY_RELEVANCE_UNPROVEN'"]) assert.ok(sql.includes(needle), `SQL evaluator changed: ${needle}`);
// ALT-01-B: the same canonical exclusions are produced (SQL) and honoured (TypeScript reader + adapter)
const eligibilitySql = read(FILES[5]); const reader = read(FILES[2]);
for (const needle of ["reasons:=array_append(reasons,'MAILBOX_UNDELIVERABLE')", "reasons:=array_append(reasons,'EXCLUDED_IN_CHAIN')", "'MAILBOX_EVIDENCE_INCONSISTENT'",
  "v.result='undeliverable'", "encode(sha256(convert_to(c.email_normalized,'UTF8')),'hex')"]) assert.ok(eligibilitySql.includes(needle), `canonical eligibility changed: ${needle}`);
for (const needle of ['"MAILBOX_UNDELIVERABLE", "EXCLUDED_IN_CHAIN"]', 'mailboxUndeliverable: rs.includes("MAILBOX_UNDELIVERABLE"), chainExcluded: rs.includes("EXCLUDED_IN_CHAIN")']) assert.ok(reader.includes(needle), `TS reader changed: ${needle}`);
for (const needle of ["c.suppressed! || c.mailboxUndeliverable! || c.chainExcluded!", "c.mailboxUndeliverable == null || c.chainExcluded == null"]) assert.ok(adapter.includes(needle), `adapter changed: ${needle}`);
// e-mail-less: ineligible on both sides, and the canonical exclusions of ALT-01-B survive the re-issue
for (const needle of ["'status','INELIGIBLE','reasons',array_append(reasons,'EMAIL_UNAVAILABLE_OR_INVALID')", "reasons:=array_append(reasons,'MAILBOX_UNDELIVERABLE')",
  "reasons:=array_append(reasons,'EXCLUDED_IN_CHAIN')", "'MAILBOX_EVIDENCE_INCONSISTENT'"]) assert.ok(read(FILES[7]).includes(needle), `effective eligibility changed: ${needle}`);
assert.ok(reader.includes("if (emailUnavailable !== (c.email === null)) return defer(\"CANONICAL_SNAPSHOT_INVALID\");"), "reader changed: e-mail-less rule");
// ALT-01-C: the EFFECTIVE SQL evaluator is the one re-issued by C. The policy itself stays defined (and asserted) on FILES[4].
const effective = read(FILES[6]);
for (const needle of ["lower(v_role) in ('editor','editorial director','editor in chief')", "lower(v_role) = 'marketing manager'", "'^(info|contact|hello|support)@'",
  "p_now - v_when > make_interval(days => (v_policy->>'maxEvidenceAgeDays')::int)", "'OPPORTUNITY_RELEVANCE_UNPROVEN'", "public._backlink_contact_selection_policy_internal()",
  "(v_policy->>'minScore')::int", "(v_policy->>'minMargin')::int", "(v_policy->'weights'->>'relevance')::int", "o->>'extractorVersion' = v_policy->>'extractorVersion'",
  "s := public._backlink_contact_selection_snapshot_internal(p_workspace, p_task, p_now, p_anchor);",
  "public._backlink_contact_selection_evaluate_internal(p_workspace,p_task,p_now,NULL::uuid)",
  "public._backlink_contact_selection_snapshot_internal(p_workspace,p_task,p_now,NULL::uuid)"]) assert.ok(effective.includes(needle), `effective SQL evaluator changed: ${needle}`);
assert.ok(!/function public\._backlink_contact_selection_(policy|eligibility)_internal/.test(effective), "ALT-01-C must not redefine the policy or the canonical eligibility");
// Presence of the protections introduced by C. These survive a deliberate lock update; they are NOT a functional validation.
for (const [area, needles] of Object.entries({
  "shared context": ["'version','auto-contact-context-v1'", "'consumedContactIds',to_jsonb(v_contacts)",
    "v_context := public._backlink_contact_selection_context_internal(p_workspace,p_task,p_anchor);"],
  lineage: ["check (chain_depth between 1 and 5)", "create unique index backlink_auto_contact_one_root_selected", "create unique index backlink_auto_contact_one_successor",
    "create trigger trg_backlink_auto_contact_lineage_guard before insert", "raise exception 'AUTO_CONTACT_LINEAGE_EXCLUSION_MISSING';"],
  "consumed contacts": ["if not v_consumed <@ ids then", "from unnest(ids) q(x) where not x=any(v_consumed);", "raise exception 'AUTO_CONTACT_LINEAGE_CONTACT_REUSED';",
    "'CHAIN_CONTACT_RESELECTED'", "'EXCLUDED_ADDRESS_SELECTED'"],
  continuation: ["v_eval := public._backlink_contact_selection_evaluate_internal(p_workspace, d.source_resolution_task_id, v_now, d.id);",
    "if r.deferred_retry_count >= 5 then", "pg_catalog.clock_timestamp() + interval '24 hours'",
    "if not public._backlink_auto_contact_orchestration_enabled(p_workspace) then"],
  "tokens and idempotency": ["'auto-contact-selection:' || d.source_resolution_task_id::text || ':after:' || d.id::text || ':v1'",
    "raise exception 'CONTINUATION_ATTEMPT_TOKEN_REQUIRED';", "create unique index backlink_auto_contact_one_active_attempt",
    "create unique index backlink_auto_contact_one_active_preparation", "lease_until timestamptz not null default (pg_catalog.clock_timestamp()+interval '5 minutes')"],
  "ACL closure": ["if session_user <> 'norixo_auto_contact_selection_writer' then raise exception 'AUTO_CONTACT_CONTINUATION_FORBIDDEN'; end if;",
    "('function','public._record_authoritative_auto_contact_continuation_internal(uuid,uuid)',false)", "CONTINUATION_PROTECTED_OBJECT_MISSING",
    "CONTINUATION_PROTECTED_OBJECT_UNLISTED", "CONTINUATION_UNEXPECTED_EXPLICIT_ACL", "CONTINUATION_UNEXPECTED_COLUMN_ACL",
    "CONTINUATION_UNEXPECTED_EFFECTIVE_PRIVILEGE", "CONTINUATION_APPLICATION_ROLE_CAN_ASSUME_ADMIN", "CONTINUATION_APPLICATION_ROLE_SERVER_ACCESS",
    "CONTINUATION_APPLICATION_ROLE_REPLICATION", "perform public._backlink_auto_contact_continuation_assert_acl();", "CONTINUATION_CREATED_OBJECT_UNLISTED"],
})) for (const needle of needles) assert.ok(effective.includes(needle), `ALT-01-C protection changed (${area}): ${needle}`);
// FIX-01: exact ACL inventory (no identity that PostgreSQL would truncate)
const inventory = effective.split("create function public._backlink_auto_contact_continuation_expected_objects()")[1]?.split("create function public._backlink_auto_contact_continuation_protected_objects()")[0] ?? "";
const entries = [...inventory.matchAll(/\('(function|table|sequence)','public\.([a-z0-9_]+)[^']*',(true|false)\)/g)];
const count = (kind: string) => entries.filter((e) => e[1] === kind).length;
assert.deepEqual([entries.length, count("function"), count("table"), count("sequence"), entries.filter((e) => e[3] === "true").length], [53, 42, 8, 3, 18], "ALT-01-C ACL inventory changed (objects / functions / tables / sequences / writer RPCs)");
assert.deepEqual(entries.filter((e) => e[2]!.length > 63).map((e) => e[2]), [], "ALT-01-C ACL inventory names an identifier longer than 63 bytes");
console.log("PASS identical policy constants on both evaluators (85 / 20 / 30 days / weights 20-15-30-20-15 / roles / generic mailboxes / extractor / relevance rule)");
console.log("PASS ALT-01-C effective evaluator and protections present (ACL inventory 53 = 42 functions / 8 tables / 3 sequences, 18 writer RPCs)");

// 2. content lock
const digests = Object.fromEntries(FILES.map((f) => [f, createHash("sha256").update(read(f)).digest("hex")]));
if (process.env.PARITY_LOCK_UPDATE === "1") {
  writeFileSync(LOCK, `${JSON.stringify({ policyVersion: "auto-contact-selection-v1", note: "Update ONLY after a green run of scripts/backlink-contact-selection-parity-postgres-harness.sh", files: digests }, null, 2)}\n`);
  console.log("LOCK UPDATED (deliberate)");
} else {
  const lock = JSON.parse(readFileSync(LOCK, "utf8")) as { files: Record<string, string> };
  const changed = FILES.filter((f) => lock.files[f] !== digests[f]);
  assert.deepEqual(changed, [], `evaluator source changed without a new differential run: ${changed.join(", ")} -> run the parity harness, then PARITY_LOCK_UPDATE=1`);
  console.log(`PASS parity lock intact for ${FILES.length} evaluator files`);
}
