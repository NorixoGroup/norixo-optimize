import assert from "node:assert/strict";
import { AUTO_CONTACT_POLICY, CONTACT_OBSERVATION_CONTRACT, evaluateAutoContactSelection, makeContactObservation, observationFingerprint, type SelectionCandidate, type SelectionInput } from "../lib/backlinks/services/autoContactSelection";

const now = "2026-11-29T12:00:00.000Z";
function candidate(id: string): SelectionCandidate {
  const email = `${id}@example.test`;
  return { id, workspaceId: "w", domainId: "d", opportunityId: "o", sourceTaskId: "t", exists: true, archived: false, doNotContact: false, suppressed: false, priorSolicitation: false, duplicate: false, email, genericMailbox: false, relevanceProven: true, editorialRoleProven: true, companyDomainCoherent: true,
    observations: [makeContactObservation({ version: CONTACT_OBSERVATION_CONTRACT, workspaceId: "w", domainId: "d", opportunityId: "o", contactId: id, sourceTaskId: "t", producer: "resolver", observedAt: now, evidence: { kind: "mailto", value: email, sourceUrl: "https://example.test/contact", confidence: "strong" } })] };
}
function run(candidates: SelectionCandidate[], override: Partial<SelectionInput> = {}) {
  return evaluateAutoContactSelection({ workspaceId: "w", domainId: "d", opportunityId: "o", sourceTaskId: "t", officialHostname: "example.test", now, candidates, isTrustedObservation: (o) => o.producer === "resolver", ...override });
}
const a = candidate("a"); const b = candidate("b");
assert.equal(run([{ ...a, editorialRoleProven: false }]).assessments[0]?.score, 85);
assert.equal(run([{ ...a, relevanceProven: false }]).outcome, "DEFERRED");
assert.equal(run([a, { ...b, relevanceProven: false }]).outcome, "AUTO_SELECTED"); // gap 20
assert.equal(run([a, { ...b, editorialRoleProven: false }]).outcome, "DEFERRED"); // gap 15
assert.equal(run([a, b]).outcome, "DEFERRED");
assert.deepEqual(run([a, { ...b, relevanceProven: false }]), run([{ ...b, relevanceProven: false }, a]));
assert.equal(run([]).outcome, "BLOCKED");
assert.equal(run([a, { ...b, archived: true }]).selectedContactId, "a");
assert.equal(run([{ ...a, observations: [] }]).outcome, "DEFERRED");
for (const observedAt of ["2026-10-29T11:59:59.000Z", "2026-11-30T00:00:00.000Z"]) {
  const facts = a.observations[0]!;
  assert.equal(run([{ ...a, observations: [makeContactObservation({ ...facts, observedAt })] }]).outcome, "DEFERRED");
}
const facts = a.observations[0]!;
const changed = makeContactObservation({ ...facts, evidence: { ...facts.evidence, value: "other@example.test" } });
assert.notEqual(changed.fingerprint, observationFingerprint(facts));
assert.equal(run([{ ...a, observations: [...a.observations, changed] }]).outcome, "DEFERRED");
assert.equal(run([a], { isTrustedObservation: () => false }).outcome, "DEFERRED");
assert.equal(run([{ ...a, genericMailbox: true, editorialRoleProven: false }]).outcome, "DEFERRED");
for (const patch of [{ archived: true }, { doNotContact: true }, { suppressed: true }, { priorSolicitation: true }, { duplicate: true }, { exists: false }, { workspaceId: "other" }]) assert.equal(run([{ ...a, ...patch }]).outcome, "BLOCKED");
assert.equal(run([a]).policyVersion, AUTO_CONTACT_POLICY);
console.log("auto contact selection: PASS");
