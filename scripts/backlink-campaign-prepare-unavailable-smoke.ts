import assert from "node:assert/strict";
import { BacklinkCampaignPreparationUnavailableError, executeBacklinkCampaignPrepareTask } from "@/lib/automation/backlink-downstream-task-handlers";
import { runBacklinkAutonomyOrchestrator } from "@/lib/automation/backlink-master-autonomy-orchestrator";
import { runOneBacklinkAutonomyWorkerTask } from "@/lib/automation/backlink-autonomy-worker";
import type { AutomationTask, CreateAutomationTaskInput } from "@/lib/automation/types";

const w = "00000000-0000-4000-8000-000000000001", r = "00000000-0000-4000-8000-000000000002", d = "00000000-0000-4000-8000-000000000004", o = "00000000-0000-4000-8000-000000000005", c = "00000000-0000-4000-8000-000000000006", a = "00000000-0000-4000-8000-000000000009";
const at = "2026-12-15T06:15:00.000Z";
const input = { workspaceId: w, domainId: d, opportunityId: o, contactId: c, actorUserId: a, campaignPreparationConfirmed: true };
function deps(over: Record<string, unknown> = {}): any {
  return {
    getDomain: async () => ({ id: d, workspace_id: w }), getOpportunity: async () => ({ id: o, workspace_id: w, domain_id: d }), getContact: async () => ({ id: c, workspace_id: w, domain_id: d, contact_status: "verified" }),
    findCampaignMembership: async () => null, prepareCampaign: async () => { throw new BacklinkCampaignPreparationUnavailableError(); }, ...over,
  };
}

async function main() {
  // 1. unavailable adapter => manual review, no campaign, no success
  let prepareCalls = 0;
  const unavailable = await executeBacklinkCampaignPrepareTask(deps({ prepareCampaign: async () => { prepareCalls++; throw new BacklinkCampaignPreparationUnavailableError(); } }), input);
  assert.deepEqual(unavailable, { outcome: "manual_review", campaignId: null, membershipStatus: null, reasons: ["CAMPAIGN_PREPARATION_UNAVAILABLE"] });
  assert.equal(prepareCalls, 1);
  // 2. no authorization/confirmation => adapter never called
  prepareCalls = 0;
  const unconfirmed = await executeBacklinkCampaignPrepareTask(deps({ prepareCampaign: async () => { prepareCalls++; return { campaignId: "x", disposition: "created", membershipStatus: "active" }; } }), { ...input, campaignPreparationConfirmed: false });
  assert.equal(unconfirmed.outcome, "manual_review"); assert.equal(prepareCalls, 0);
  // 3. existing membership proceeds idempotently without calling the adapter
  const existing = await executeBacklinkCampaignPrepareTask(deps({ findCampaignMembership: async () => ({ campaignId: "camp", membershipStatus: "active" }), prepareCampaign: async () => { prepareCalls++; throw new Error("must not be called"); } }), input);
  assert.equal(existing.outcome, "completed"); assert.equal(existing.campaignId, "camp"); assert.equal(prepareCalls, 0);
  // 4. any other error stays a failure (transient/permanent handling unchanged: retried, then dead letter by the task lifecycle)
  await assert.rejects(() => executeBacklinkCampaignPrepareTask(deps({ prepareCampaign: async () => { throw new Error("db down"); } }), input), /db down/);
  // 5. cross-workspace scope still blocked
  const crossed = await executeBacklinkCampaignPrepareTask(deps({ getContact: async () => ({ id: c, workspace_id: "other", domain_id: d, contact_status: "verified" }) }), input);
  assert.equal(crossed.outcome, "blocked");

  // 6. orchestrator: manual_review / blocked campaign result creates NO draft task; completed still does
  let created = 0;
  const create = async (t: CreateAutomationTaskInput) => { created++; return { kind: "created" as const, task: { id: "t" + created } }; };
  const base = { workspaceId: w, runId: r, domainId: d, opportunityId: o, scheduledAt: at, mode: "apply" as const, control: { backlinksEnabled: true, backlinkAutonomyEnabled: true, campaignApplyAuthorized: true, liveExecutionAuthorized: false, disabledReason: null, dryRunOnly: false, paidMailboxVerificationAuthorized: false } as any };
  const prog = (campaignPrepare: unknown) => ({ stage: "campaign_prepare" as const, completedTaskId: "done", completedTaskKind: "backlinks.campaign_prepare", contactIds: [c], campaignPrepare: campaignPrepare as any });
  const mr = await runBacklinkAutonomyOrchestrator({ createOrGetTask: create }, { ...base, progress: prog({ outcome: "manual_review", reasons: ["CAMPAIGN_PREPARATION_UNAVAILABLE"] }) });
  assert.equal(mr.outcome, "manual_review"); assert.deepEqual(mr.reasonCodes, ["CAMPAIGN_PREPARATION_UNAVAILABLE"]); assert.equal(created, 0);
  const bl = await runBacklinkAutonomyOrchestrator({ createOrGetTask: create }, { ...base, progress: prog({ outcome: "blocked", reasons: ["CONTACT_SUPPRESSED"] }) });
  assert.equal(bl.outcome, "blocked"); assert.equal(created, 0);
  const camp = "00000000-0000-4000-8000-0000000000c1";
  const ok = await runBacklinkAutonomyOrchestrator({ createOrGetTask: create }, { ...base, progress: prog({ outcome: "completed", campaignId: camp, reasons: ["EXISTING_CAMPAIGN_MEMBERSHIP"] }) });
  assert.equal(ok.outcome, "task_created"); assert.equal(created, 1); assert.equal(ok.task?.taskKind, "backlinks.draft_prepare");
  created = 0;
  for (const [label, value, code] of [
    ["absent", undefined, "CAMPAIGN_PREPARE_RESULT_MISSING"], ["null", null, "CAMPAIGN_PREPARE_RESULT_MISSING"], ["string", "completed", "CAMPAIGN_PREPARE_RESULT_MISSING"],
    ["unknown outcome", { outcome: "weird", reasons: [] }, "CAMPAIGN_PREPARE_RESULT_INVALID"], ["no outcome", { reasons: [] }, "CAMPAIGN_PREPARE_RESULT_INVALID"],
    ["completed without campaign", { outcome: "completed", reasons: ["X"] }, "CAMPAIGN_PREPARE_CAMPAIGN_MISSING"], ["completed null campaign", { outcome: "completed", campaignId: null, reasons: [] }, "CAMPAIGN_PREPARE_CAMPAIGN_MISSING"],
    ["completed blank campaign", { outcome: "completed", campaignId: "  ", reasons: [] }, "CAMPAIGN_PREPARE_CAMPAIGN_MISSING"], ["completed numeric campaign", { outcome: "completed", campaignId: 7, reasons: [] }, "CAMPAIGN_PREPARE_CAMPAIGN_MISSING"],
    ["manual review w/o reasons", { outcome: "manual_review" }, "CAMPAIGN_PREPARE_MANUAL_REVIEW"],
  ] as const) {
    const res = await runBacklinkAutonomyOrchestrator({ createOrGetTask: create }, { ...base, progress: prog(value) });
    assert.notEqual(res.outcome, "task_created", label); assert.equal(res.task, null, label); assert.deepEqual(res.reasonCodes, [code], label);
  }
  assert.equal(created, 0, "no successor created by any non-completed or invalid campaign result");

  // 7. worker: terminal completion (no retry, no failTask, no next task), no sending, no paid call
  const task = { id: "00000000-0000-4000-8000-0000000000aa", workspaceId: w, runId: r, taskKind: "backlinks.campaign_prepare", taskKey: "campaign-prepare", status: "running", input: { version: 1, domainId: d, opportunityId: o, contactId: c, actorUserId: a } } as unknown as AutomationTask;
  let claims = 0, completions = 0, failures = 0, nextTasks = 0, paid = 0; const completedOutputs: any[] = [];
  const workerDeps: any = {
    runtimeConfig: () => ({ autonomyEnabled: true }), getWorkspaceControl: async () => ({ workspaceId: w, backlinksEnabled: true, backlinkAutonomyEnabled: true, backlinkOutreachScheduleApplyEnabled: false, dryRunOnly: false, disabledReason: null }),
    campaignApplyAuthorized: async () => true,
    claimNextAllowedTask: async () => (claims++ === 0 ? task : null), getDependencyOutput: async () => null, getActorUserId: async () => a,
    createOrGetTask: async () => { nextTasks++; return { kind: "created", task: { id: "n" } }; },
    completeTask: async (i: any) => { completions++; completedOutputs.push(i.output); return task; }, failTask: async () => { failures++; return { ...task, status: "failed" }; }, heartbeatTask: async () => null, reclaimExpiredTasks: async () => [],
    mailbox: { verify: async () => { paid++; throw new Error("paid call"); } },
    campaign: deps(),
  };
  const result = await runOneBacklinkAutonomyWorkerTask(workerDeps, { workspaceId: w, runId: r, workerId: "fake", at });
  assert.equal(result.kind, "terminal"); assert.deepEqual(result.reasonCodes, ["CAMPAIGN_PREPARATION_UNAVAILABLE"]);
  assert.equal(completions, 1); assert.equal(failures, 0); assert.equal(nextTasks, 0); assert.equal(paid, 0);
  assert.equal(completedOutputs[0].outcome, "manual_review"); assert.deepEqual(completedOutputs[0].reasons, ["CAMPAIGN_PREPARATION_UNAVAILABLE"]); assert.equal(completedOutputs[0].campaignId, null); // durable output kept
  // 8. without the authorization the dispatcher output is still manual review, adapter untouched
  claims = 0; completions = 0; prepareCalls = 0;
  workerDeps.campaignApplyAuthorized = async () => false; workerDeps.campaign = deps({ prepareCampaign: async () => { prepareCalls++; throw new Error("must not be called"); } });
  const denied = await runOneBacklinkAutonomyWorkerTask(workerDeps, { workspaceId: w, runId: r, workerId: "fake", at });
  assert.equal(denied.kind, "terminal"); assert.equal(prepareCalls, 0); assert.equal(failures, 0); assert.equal(nextTasks, 0);

  // 9. service actor: for campaign_prepare/draft_prepare the actor is ONLY the resolver's answer, never the task input
  const adminInTask = "00000000-0000-4000-8000-0000000000ad";
  const seen: { workspaceId: string; kind: string }[] = []; const actorsUsed: string[] = [];
  const base2: any = { ...workerDeps, campaignApplyAuthorized: async () => true };
  const run = async (taskKind: string, resolved: string | null, extra: Record<string, unknown> = {}) => {
    claims = 0; completions = 0; failures = 0;
    const t = { ...task, taskKind, input: { version: 1, domainId: d, opportunityId: o, contactId: c, actorUserId: adminInTask, ...extra } } as unknown as AutomationTask;
    return runOneBacklinkAutonomyWorkerTask({ ...base2, claimNextAllowedTask: async () => (claims++ === 0 ? t : null),
      getActorUserId: async ({ workspaceId, task: tk }: any) => { seen.push({ workspaceId, kind: tk.taskKind }); return resolved; },
      campaign: deps({ prepareCampaign: async (i: any) => { actorsUsed.push(i.actorUserId); throw new BacklinkCampaignPreparationUnavailableError(); } }) }, { workspaceId: w, runId: r, workerId: "fake", at });
  };
  const absent = await run("backlinks.campaign_prepare", null);
  assert.equal(absent.kind, "terminal"); assert.deepEqual(absent.reasonCodes, ["AUTONOMY_ACTOR_MISSING"]); assert.equal(actorsUsed.length, 0); assert.equal(nextTasks, 0);
  assert.deepEqual(seen[0], { workspaceId: w, kind: "backlinks.campaign_prepare" }); // resolved per task, scoped to the task's own workspace
  const designated = "00000000-0000-4000-8000-0000000000de";
  const ok2 = await run("backlinks.campaign_prepare", designated);
  assert.equal(ok2.kind, "terminal"); assert.deepEqual(actorsUsed, [designated]); // the admin id in the task input was ignored
  const draftAbsent = await run("backlinks.draft_prepare", null);
  assert.deepEqual(draftAbsent.reasonCodes, ["AUTONOMY_ACTOR_MISSING"]); assert.equal(seen.length, 3);
  assert.equal(paid, 0);
  const draftActors: string[] = [];
  const draftOk = await (async () => {
    claims = 0;
    const t = { ...task, taskKind: "backlinks.draft_prepare", input: { version: 1, domainId: d, opportunityId: o, contactId: c, actorUserId: adminInTask } } as unknown as AutomationTask;
    return runOneBacklinkAutonomyWorkerTask({ ...base2, claimNextAllowedTask: async () => (claims++ === 0 ? t : null), getDependencyOutput: async () => ({ campaignId: "camp" }), getActorUserId: async () => designated,
      draft: { getDomain: async () => ({ id: d, workspace_id: w }), getOpportunity: async () => ({ id: o, workspace_id: w, domain_id: d }), getContact: async () => ({ id: c, workspace_id: w, domain_id: d, contact_status: "verified" }),
        getCampaign: async () => ({ id: "camp", workspace_id: w }), getActiveOutreach: async () => null, createDraft: async (i: any) => { draftActors.push(i.actorUserId); return { outreachId: "out", disposition: "created", status: "draft" }; } } }, { workspaceId: w, runId: r, workerId: "fake", at });
  })();
  assert.deepEqual(draftActors, [designated]); assert.notEqual(draftOk.kind, "retried");
  console.log("PASS — campaign prepare unavailable smoke");
}
void main();
