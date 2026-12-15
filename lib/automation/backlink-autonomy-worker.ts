import { completeAutomationTask, failAutomationTask } from "./task-service";
import type { AutomationTask, AutomationTaskDependencies } from "./types";
import { dispatchBacklinkAutonomyTask, type BacklinkAutonomyDispatcherDependencies } from "./backlink-autonomy-dispatcher";
import { normalizeBacklinkAutonomyRuntimeControl } from "./backlink-autonomy-runtime-controls";
import type { BacklinkAutonomyRuntimeConfig } from "./backlink-autonomy-runtime-config";
import { runBacklinkAutonomyOrchestrator } from "./backlink-master-autonomy-orchestrator";
import { isBacklinkAutonomyDeferredReason, terminalBacklinkAutonomyOutput } from "./backlink-autonomy-supervision";
import type { Json } from "@/types/database.types";

export const BACKLINK_AUTONOMY_TASK_KINDS = ["backlinks.contact_resolution", "backlinks.contact_validation", "backlinks.mailbox_verification", "backlinks.campaign_prepare", "backlinks.draft_prepare", "backlinks.outreach_decision", "backlinks.contact_form_prepare"] as const;
/** A resolution crawls several pages and must still hold its lease when it records its observations. */
export const BACKLINK_CONTACT_RESOLUTION_LEASE_SECONDS = 180;
export type BacklinkAutonomyWorkerDependencies = AutomationTaskDependencies & BacklinkAutonomyDispatcherDependencies & {
  runtimeConfig: () => BacklinkAutonomyRuntimeConfig;
  getWorkspaceControl: (workspaceId: string) => Promise<import("./types").AutomationWorkspaceControl | null>;
  /** Concrete adapter must call claimNextBacklinkAutonomyTask; never generic claim. */
  claimNextAllowedTask: (input: { workspaceId: string; runId: string; workerId: string; claimedAt: string; leaseDurationSeconds: number }) => Promise<AutomationTask | null>;
  getDependencyOutput: (task: AutomationTask) => Promise<Record<string, unknown> | null>;
  /** Canonical trusted actor resolution; no synthetic actor is permitted. */
  getActorUserId: (input: { workspaceId: string; task: AutomationTask }) => Promise<string | null>;
  campaignApplyAuthorized?: (input: { workspaceId: string; task: AutomationTask }) => Promise<boolean>;
};
export type BacklinkAutonomyWorkerResult = { kind: "disabled" | "empty" | "completed" | "blocked" | "rejected" | "retried" | "dead_letter" | "terminal"; reasonCodes: readonly string[]; taskId: string | null; nextTaskId: string | null };
function record(value: unknown): Record<string, unknown> | null { return typeof value === "object" && value != null && !Array.isArray(value) ? value as Record<string, unknown> : null; }
function string(value: unknown): string | null { return typeof value === "string" && value.length > 0 ? value : null; }
async function completeOrThrow(deps: AutomationTaskDependencies, task: AutomationTask, workerId: string, at: string, output: Json): Promise<void> {
  const completed = await completeAutomationTask(deps, { workspaceId: task.workspaceId, taskId: task.id, workerId, completedAt: at, output });
  if (completed.kind === "rejected") throw new Error("AUTONOMY_TASK_COMPLETION_REJECTED");
}
async function failOrThrow(deps: AutomationTaskDependencies, task: AutomationTask, workerId: string, at: string, code: string, message: string) {
  const failed = await failAutomationTask(deps, { workspaceId: task.workspaceId, taskId: task.id, workerId, failedAt: at, errorCode: code, errorMessage: message });
  if (failed.kind === "rejected") throw new Error("AUTONOMY_TASK_FAILURE_REJECTED");
  return failed;
}
function terminalOutput(reasonCodes: readonly string[]): Json { return terminalBacklinkAutonomyOutput("terminal", reasonCodes); }

/** Claims at most one pre-filtered autonomy task; it never invokes outbound executors. */
export async function runOneBacklinkAutonomyWorkerTask(deps: BacklinkAutonomyWorkerDependencies, input: { workspaceId: string; runId: string; workerId: string; at: string }): Promise<BacklinkAutonomyWorkerResult> {
  if (deps.runtimeConfig().autonomyEnabled !== true) return { kind: "disabled", reasonCodes: ["BACKLINK_AUTONOMY_DISABLED"], taskId: null, nextTaskId: null };
  const task = await deps.claimNextAllowedTask({ workspaceId: input.workspaceId, runId: input.runId, workerId: input.workerId, claimedAt: input.at, leaseDurationSeconds: 30 });
  if (task == null) return { kind: "empty", reasonCodes: [], taskId: null, nextTaskId: null };
  const control = normalizeBacklinkAutonomyRuntimeControl({ runtime: deps.runtimeConfig(), workspace: await deps.getWorkspaceControl(task.workspaceId), campaignApplyAuthorized: await deps.campaignApplyAuthorized?.({ workspaceId: task.workspaceId, task }) === true });
  if (control.backlinkAutonomyEnabled !== true) {
    await completeOrThrow(deps, task, input.workerId, input.at, terminalOutput(["BACKLINK_AUTONOMY_DISABLED"]));
    return { kind: "terminal", reasonCodes: ["BACKLINK_AUTONOMY_DISABLED"], taskId: task.id, nextTaskId: null };
  }
  try {
    if (task.taskKind === "backlinks.contact_resolution") {
      // best effort: a refused heartbeat only costs the observations, which are then reported as failed
      try { await deps.heartbeatTask({ workspaceId: task.workspaceId, taskId: task.id, workerId: input.workerId, heartbeatAt: input.at, leaseDurationSeconds: BACKLINK_CONTACT_RESOLUTION_LEASE_SECONDS }); } catch { /* keep the claim lease */ }
    }
    const dependency = await deps.getDependencyOutput(task);
    // campaign_prepare / draft_prepare act under the database-resolved service actor ONLY: an actor id carried by the task input is never trusted for them.
    const resolverOnly = task.taskKind === "backlinks.campaign_prepare" || task.taskKind === "backlinks.draft_prepare";
    const actorUserId = (resolverOnly ? null : string(record(task.input)?.actorUserId)) ?? await deps.getActorUserId({ workspaceId: task.workspaceId, task });
    const actorRequired = task.taskKind === "backlinks.contact_resolution" || task.taskKind === "backlinks.campaign_prepare" || task.taskKind === "backlinks.draft_prepare";
    if (actorRequired && actorUserId == null) { await completeOrThrow(deps, task, input.workerId, input.at, terminalOutput(["AUTONOMY_ACTOR_MISSING"])); return { kind: "terminal", reasonCodes: ["AUTONOMY_ACTOR_MISSING"], taskId: task.id, nextTaskId: null }; }
    const dispatched = await dispatchBacklinkAutonomyTask(deps, { task, mode: "apply", control, state: { actorUserId: actorUserId ?? "", campaignId: string(dependency?.campaignId) ?? undefined, outreachId: string(dependency?.outreachId) ?? undefined, channel: (dependency?.channel === "email" || dependency?.channel === "contact_form" || dependency?.channel === "linkedin") ? dependency.channel : "email" } });
    if (dispatched.kind === "rejected") {
      if (isBacklinkAutonomyDeferredReason(dispatched.reason)) {
        const deferred = await failOrThrow(deps, task, input.workerId, input.at, dispatched.reason, `Backlink autonomy task is waiting for ${dispatched.reason}.`);
        return { kind: deferred.kind === "dead_letter" ? "dead_letter" : "blocked", reasonCodes: [dispatched.reason], taskId: task.id, nextTaskId: null };
      }
      await completeOrThrow(deps, task, input.workerId, input.at, terminalBacklinkAutonomyOutput("rejected", [dispatched.reason]));
      return { kind: "rejected", reasonCodes: [dispatched.reason], taskId: task.id, nextTaskId: null };
    }
    if (dispatched.taskKind === "backlinks.mailbox_verification" && dispatched.output.outcome === "deferred") {
      const deferred = await failOrThrow(deps, task, input.workerId, input.at, dispatched.output.reason, `Mailbox verification is waiting for ${dispatched.output.reason}.`);
      return { kind: deferred.kind === "dead_letter" ? "dead_letter" : "blocked", reasonCodes: [dispatched.output.reason], taskId: task.id, nextTaskId: null };
    }
    const output = record(dispatched.output) ?? {};
    const evidenceReasons = dispatched.taskKind === "backlinks.contact_resolution" && (dispatched.output.observationEvidence?.failed ?? 0) > 0 ? ["CONTACT_OBSERVATION_RECORD_FAILED"] : [];
    const contactIds = dispatched.taskKind === "backlinks.contact_resolution" ? [...new Set([...(dispatched.output.createdContactIds), ...(dispatched.output.existingContactIds)])] : [string(record(task.input)?.contactId)].filter((id): id is string => id != null);
    const stage = dispatched.taskKind.replace("backlinks.", "") as "contact_resolution" | "contact_validation" | "mailbox_verification" | "campaign_prepare" | "draft_prepare" | "outreach_decision" | "contact_form_prepare";
    const decision = dispatched.taskKind === "backlinks.outreach_decision" ? dispatched.output : undefined;
    const validation = dispatched.taskKind === "backlinks.contact_validation" ? dispatched.output : undefined;
    const mailboxVerification = dispatched.taskKind === "backlinks.mailbox_verification" ? dispatched.output : undefined;
    const contactFormPrepare = dispatched.taskKind === "backlinks.contact_form_prepare" ? dispatched.output : undefined;
    const campaignPrepare = dispatched.taskKind === "backlinks.campaign_prepare" ? dispatched.output : undefined;
    const next = await runBacklinkAutonomyOrchestrator({ createOrGetTask: deps.createOrGetTask }, { workspaceId: task.workspaceId, runId: task.runId, domainId: string(record(task.input)?.domainId) ?? "", opportunityId: string(record(task.input)?.opportunityId) ?? "", scheduledAt: input.at, mode: "apply", control, progress: { stage, completedTaskId: task.id, completedTaskKind: task.taskKind, contactIds, decision, validation, mailboxVerification, contactFormPrepare, campaignPrepare } });
    if (next.outcome === "task_created" || next.outcome === "task_existing") {
      await completeOrThrow(deps, task, input.workerId, input.at, JSON.parse(JSON.stringify(dispatched.output)) as Json);
      return { kind: "completed", reasonCodes: evidenceReasons, taskId: task.id, nextTaskId: next.taskId };
    }
    await completeOrThrow(deps, task, input.workerId, input.at, JSON.parse(JSON.stringify(dispatched.output)) as Json);
    return { kind: "terminal", reasonCodes: [...next.reasonCodes, ...evidenceReasons], taskId: task.id, nextTaskId: null };
  } catch (error) {
    const failed = await failOrThrow(deps, task, input.workerId, input.at, "BACKLINK_AUTONOMY_HANDLER_FAILED", error instanceof Error ? error.message.slice(0, 500) : "Backlink autonomy worker failed.");
    return { kind: failed.kind, reasonCodes: ["BACKLINK_AUTONOMY_HANDLER_FAILED"], taskId: task.id, nextTaskId: null };
  }
}
