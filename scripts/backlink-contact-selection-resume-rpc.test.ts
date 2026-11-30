import assert from "node:assert/strict";
import test from "node:test";
import { listContactSelectedDecisionsForResume } from "../lib/backlinks/repositories/contactSelectionRepository";
import { isBacklinkContactSelectionResumeEnabled } from "../lib/automation/backlink-contact-selection-resume-config";
import type { BacklinkRepositoryClient } from "../lib/backlinks/repositories/repositoryClient";

test("resume uses only the narrow RPC and preserves the repository contract", async () => {
  const calls: unknown[] = [];
  const client = { rpc: async (name: string, args: unknown) => { calls.push([name, args]); return { data: [{ id: "d", promotion_application_id: "p", source_autonomy_run_id: "r", source_resolution_task_id: "t", selected_contact_id: "c", decision_status: "contact_selected", decided_by: "u" }], error: null }; } } as unknown as BacklinkRepositoryClient;
  const rows = await listContactSelectedDecisionsForResume(client, "w", 5);
  assert.deepEqual(calls, [["list_backlink_contact_selections_for_resume", { p_workspace_id: "w", p_limit: 5 }]]);
  assert.equal(rows[0]?.selectedContactId, "c"); assert.equal(rows[0]?.workspaceId, "w");
});
test("resume flag is off unless exactly true", () => {
  assert.equal(isBacklinkContactSelectionResumeEnabled({}), false);
  assert.equal(isBacklinkContactSelectionResumeEnabled({ BACKLINK_CONTACT_SELECTION_RESUME_ENABLED: "false" }), false);
  assert.equal(isBacklinkContactSelectionResumeEnabled({ BACKLINK_CONTACT_SELECTION_RESUME_ENABLED: "true" }), true);
});
