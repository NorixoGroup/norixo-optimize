import assert from "node:assert/strict";
import { readCanonicalContactEligibility, readContactSelectionExclusions } from "../lib/backlinks/services/contactSelectionCanonicalExclusions";
import type { BacklinkRepositoryClient } from "../lib/backlinks/repositories/repositoryClient";
import type { BacklinkEmailSuppressionReadClient } from "../lib/backlinks/repositories/emailSuppressionsRepository";

async function main() {
  const broken = { from: () => { throw new Error("fixture unavailable"); } };
  const result = await readContactSelectionExclusions({ client: broken as unknown as BacklinkRepositoryClient, suppressionClient: broken as unknown as BacklinkEmailSuppressionReadClient, workspaceId: "w", opportunityId: "o", contactId: "c", email: "fixture@example.test" });
  assert.deepEqual(result, { status: "unknown", reason: "CANONICAL_EXCLUSIONS_UNAVAILABLE" });
  const forged = await readCanonicalContactEligibility({ rpc: async () => ({ data: { status: "ELIGIBLE", reasons: [], sources: ["a", "b", "c", "d", "e", "f"] }, error: null }) }, { workspaceId: "w", opportunityId: "o", contactId: "c" });
  assert.equal(forged.status, "UNKNOWN");
  console.log("canonical exclusion read failure and malformed source list: PASS");
}
void main();
