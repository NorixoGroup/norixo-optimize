import assert from "node:assert/strict";

async function main() {
  process.env.NEXT_PUBLIC_SUPABASE_URL =
    "https://norixo-test.invalid";
  process.env.SUPABASE_SERVICE_ROLE_KEY =
    "synthetic-test-key-not-a-secret";

  let requests = 0;

  globalThis.fetch = async () => {
    requests++;
    throw new Error("TEST_NETWORK_BLOCKED");
  };

  const {
    createBacklinkAutonomyProductionDependencies,
  } = await import(
    "../lib/automation/backlink-autonomy-production-composition"
  );

  const deps = createBacklinkAutonomyProductionDependencies();

  const resume = deps.resumeContactSelections;
  assert.ok(resume);

  const input = {
    scheduledAt: "2026-11-30T06:15:00Z",
  };

  const empty = {
    decisionsScanned: 0,
    resumedRuns: [],
    results: [],
  };

  delete process.env.BACKLINK_CONTACT_SELECTION_RESUME_ENABLED;

  assert.deepEqual(await resume(input), empty);
  assert.equal(requests, 0);

  console.log("PASS FLAG_ABSENT_NO_DATABASE_REQUEST");

  process.env.BACKLINK_CONTACT_SELECTION_RESUME_ENABLED = "false";

  assert.deepEqual(await resume(input), empty);
  assert.equal(requests, 0);

  console.log("PASS FLAG_FALSE_NO_DATABASE_REQUEST");

  process.env.BACKLINK_CONTACT_SELECTION_RESUME_ENABLED = "TRUE";

  assert.deepEqual(await resume(input), empty);
  assert.equal(requests, 0);

  console.log("PASS FLAG_INVALID_NO_DATABASE_REQUEST");

  process.env.BACKLINK_CONTACT_SELECTION_RESUME_ENABLED = "true";

  await assert.rejects(async () => {
    await resume(input);
  });

  assert.ok(requests > 0);

  console.log("PASS FLAG_TRUE_POSITIVE_CONTROL_FETCH_BLOCKED");

  delete process.env.BACKLINK_CONTACT_SELECTION_RESUME_ENABLED;

  console.log("ALL_PRODUCTION_FLAG_CHECKS_PASS");
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
