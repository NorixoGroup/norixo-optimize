import assert from "node:assert/strict";
import { fingerprintSelectionSnapshot, inspectSelectionReadiness, type CanonicalSelectionSnapshot } from "../lib/backlinks/services/autoContactSelectionAdapter";

async function main() {
  const snapshot: CanonicalSelectionSnapshot = { workspaceId: "w", domainId: "d", opportunityId: "o", sourceTaskId: "t", candidates: [
    { id: "a", workspaceId: "w", domainId: "d", email: "a@example.test", contactStatus: "unverified", archivedAt: null, doNotContactAt: null, observations: [{ id: "p", fingerprint: "synthetic", collectedAt: "2026-11-29T12:00:00Z" }] },
    { id: "b", workspaceId: "w", domainId: "d", email: null, contactStatus: "unverified", archivedAt: null, doNotContactAt: null, observations: [] },
  ] };
  const result = await inspectSelectionReadiness({ load: async () => snapshot }, { workspaceId: "w", sourceTaskId: "t" });
  assert.equal(result.outcome, "DEFERRED");
  assert.equal(result.reason, "EDITORIAL_AND_CANONICAL_EVIDENCE_UNAVAILABLE");
  assert.equal(fingerprintSelectionSnapshot(snapshot), fingerprintSelectionSnapshot({ ...snapshot, candidates: [...snapshot.candidates].reverse() }));
  assert.notEqual(fingerprintSelectionSnapshot(snapshot), fingerprintSelectionSnapshot({ ...snapshot, candidates: [{ ...snapshot.candidates[0]!, email: "changed@example.test" }, snapshot.candidates[1]!] }));
  assert.notEqual(fingerprintSelectionSnapshot(snapshot), fingerprintSelectionSnapshot({ ...snapshot, candidates: snapshot.candidates.slice(0, 1) }));
  assert.equal((await inspectSelectionReadiness({ load: async () => ({ ...snapshot, workspaceId: "other" }) }, { workspaceId: "w", sourceTaskId: "t" })).reason, "SNAPSHOT_SCOPE_INVALID");
  assert.equal((await inspectSelectionReadiness({ load: async () => { throw new Error("unavailable"); } }, { workspaceId: "w", sourceTaskId: "t" })).reason, "CANONICAL_READ_FAILED");
  console.log("selection readiness: PASS");
}
void main();
