import assert from "node:assert/strict";
import { evaluatePersistedCandidates, type CompleteSelectionEvidence, type PersistedEditorialEvidence } from "../lib/backlinks/services/autoContactSelectionAdapter";
const evidence = (id: string, email: string, relevant: boolean): PersistedEditorialEvidence => ({ id: `e-${id}`, workspaceId: "w", domainId: "d", opportunityId: "o", contactId: id, sourceTaskId: "t", sourceUrl: "https://example.test/article", kind: "mailto", email, observedAt: "2026-11-29T12:00:00Z", roleTitle: "Editor", context: JSON.stringify({ email, jobTitle: "Editor", ...(relevant ? { organizationUrl: "https://example.test", subjectUrl: "https://example.test/article" } : {}) }), extractorVersion: "contact-resolution-selection-v1", contentFingerprint: "a".repeat(64), fingerprint: "b".repeat(64) });
const candidate = (id: string, relevant: boolean) => ({ id, email: `${id}@example.test`, status: "unverified", archivedAt: null, doNotContactAt: null, suppressed: false, priorSolicitation: false, duplicate: false, mailboxUndeliverable: false, chainExcluded: false, observations: [evidence(id, `${id}@example.test`, relevant)] });
const a = candidate("a", true); const b = candidate("b", false);
const input: CompleteSelectionEvidence = { workspaceId: "w", domainId: "d", opportunityId: "o", sourceTaskId: "t", hostname: "example.test", targetUrl: "https://example.test/article", now: "2026-11-29T12:00:00Z", sourceCandidateIds: ["a", "b"], candidates: [a, b] };
assert.equal(evaluatePersistedCandidates(input).selectedContactId, "a");
assert.equal(evaluatePersistedCandidates({ ...input, candidates: [b, a] }).fingerprint, evaluatePersistedCandidates(input).fingerprint);
assert.equal(evaluatePersistedCandidates({ ...input, candidates: [a, candidate("b", true)] }).outcome, "DEFERRED");
assert.equal(evaluatePersistedCandidates({ ...input, candidates: [a] }).reasonCodes[0], "CANDIDATE_SET_INCOMPLETE");
assert.equal(evaluatePersistedCandidates({ ...input, candidates: [{ ...a, suppressed: null }, b] }).reasonCodes[0], "CANONICAL_EXCLUSIONS_UNAVAILABLE");
// ALT-01-B: canonical exclusions of an undeliverable address / a chain-rejected contact are honoured; unknown values fail closed
assert.notEqual(evaluatePersistedCandidates({ ...input, candidates: [{ ...a, mailboxUndeliverable: true }, b] }).selectedContactId, "a");
assert.notEqual(evaluatePersistedCandidates({ ...input, candidates: [{ ...a, chainExcluded: true }, b] }).selectedContactId, "a");
assert.equal(evaluatePersistedCandidates({ ...input, candidates: [{ ...a, mailboxUndeliverable: null }, b] }).reasonCodes[0], "CANONICAL_EXCLUSIONS_UNAVAILABLE");
assert.notEqual(evaluatePersistedCandidates(input).fingerprint, evaluatePersistedCandidates({ ...input, candidates: [{ ...a, priorSolicitation: true }, b] }).fingerprint);
assert.equal(evaluatePersistedCandidates({ ...input, sourceCandidateIds: ["b"], candidates: [b] }).outcome, "DEFERRED");
console.log("batch selection fixtures: PASS (synthetic input; not evidence of canonical reads)");
