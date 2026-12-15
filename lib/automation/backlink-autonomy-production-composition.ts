import { BacklinkCampaignPreparationUnavailableError } from "./backlink-downstream-task-handlers";
import { createSupabaseAdminClient } from "@/lib/supabase-admin";
import { BacklinkRepositoryError } from "@/lib/backlinks/repositories/errors";
import { getBacklinkDomainById } from "@/lib/backlinks/repositories/domainsRepository";
import { getBacklinkOpportunityById } from "@/lib/backlinks/repositories/opportunitiesRepository";
import { getBacklinkContactById, listBacklinkContactsByDomain } from "@/lib/backlinks/repositories/contactsRepository";
import { getBacklinkCampaignById } from "@/lib/backlinks/repositories/campaignsRepository";
import { listBacklinkCampaigns } from "@/lib/backlinks/repositories/campaignsRepository";
import { listCampaignOpportunities } from "@/lib/backlinks/repositories/campaignOpportunitiesRepository";
import { createBacklinkOutreachDraftRouteServices } from "@/lib/backlinks/services/outreachDraftRouteService";
import { getActiveBacklinkOutreachByIdentity } from "@/lib/backlinks/repositories/outreachRepository";
import { createContact } from "@/lib/backlinks/services/contactService";
import { resolveBacklinkContacts } from "@/lib/backlinks/services/contactResolutionService";
import { getConfiguredMailboxVerificationProvider } from "@/lib/backlinks/providers/zeroBounceMailboxVerificationProvider";
import { recordMailboxVerificationAndMaybePromote } from "@/lib/backlinks/repositories/mailboxVerificationsRepository";
import { getLatestContactFormApprovalCandidate, listCurrentVerifiedContactFormEvidenceContactIds, queueContactFormRun } from "@/lib/backlinks/repositories/contactFormAutomationRepository";
import { getBacklinkOutreachById } from "@/lib/backlinks/repositories/outreachRepository";
import { getOpenBacklinkOutreachAttemptForOutreach, listBacklinkOutreachAttemptSendWindowRows } from "@/lib/backlinks/repositories/outreachAttemptsRepository";
import { hasBacklinkOutreachInboundReplyStopEffect } from "@/lib/backlinks/repositories/outreachInboundEffectsRepository";
import { listBacklinkOutreachDeliveryEventsForOutreach } from "@/lib/backlinks/repositories/outreachDeliveryEventsRepository";
import { getBacklinkOutreachDeliveryEffectByDeliveryEventId } from "@/lib/backlinks/repositories/outreachDeliveryEffectsRepository";
import { assembleBacklinkAutonomyDecisionFacts } from "./backlink-autonomy-decision-facts";
import { completeAutomationRun, createOrGetAutomationRun, failAutomationRun, getAutomationRunById, getAutomationWorkspaceControl, startAutomationRun } from "./repositories/automationRunsRepository";
import { claimNextBacklinkAutonomyTask, completeAutomationTask, createOrGetAutomationTask, failAutomationTask, getAutomationTaskByIdInRun, heartbeatAutomationTask, reclaimExpiredBacklinkAutonomyTasks } from "./repositories/automationTasksRepository";
import { listAutomationTasksForRun } from "./repositories/automationRunResumeRepository";
import { listAutomationWorkspaceControlsForBacklinkAutonomy, listAutomationWorkspaceControlsForBacklinkPromotionAutoApply } from "./repositories/automationWorkspaceControlsRepository";
import { listCanonicalAppliedPromotions } from "./backlink-autonomy-production-preview";
import { listContactSelectedDecisionsForResume } from "@/lib/backlinks/repositories/contactSelectionRepository";
import { runBacklinkContactSelectionResumeTick, type BacklinkContactSelectionResumeTickResult } from "./backlink-contact-selection-resume-service";
import { isBacklinkContactSelectionResumeEnabled } from "./backlink-contact-selection-resume-config";
import { listCompletedBacklinkPromotionPreviewTasks } from "./repositories/backlinkPromotionAutoApplyCandidatesRepository";
import { applyBacklinkPromotionProposalAuto } from "./repositories/backlinkPromotionAutoApplyRepository";
import { runBacklinkPromotionAutoApplyTick, type BacklinkPromotionAutoApplyOutcome } from "./backlink-promotion-auto-apply-service";
import { isBacklinkPromotionAutoApplyEnabled } from "./backlink-promotion-auto-apply-config";
import { isBacklinkCampaignApplyAuthorized } from "./repositories/backlinkCampaignApplyAuthorizationCheckRepository";
import { isBacklinkCampaignApplyAuthorizationEnabled } from "./backlink-campaign-apply-authorization-config";
import { readBacklinkAutonomyRuntimeConfig, type BacklinkAutonomyRuntimeConfig } from "./backlink-autonomy-runtime-config";
import { readBacklinkZeroBounceBudgetRuntimeConfig } from "./backlink-zerobounce-budget-runtime-config";
import { reserveBacklinkZeroBounceVerification } from "./repositories/zeroBounceVerificationBudgetRepository";
import { runBacklinkAutonomyScheduler, type BacklinkAutonomySchedulerResult } from "./backlink-autonomy-scheduler";
import { runOneBacklinkAutonomyWorkerTask } from "./backlink-autonomy-worker";
import { reconcileBacklinkAutonomyRunLifecycle } from "./backlink-autonomy-run-lifecycle";
import type { BacklinkAutonomyDispatcherDependencies } from "./backlink-autonomy-dispatcher";
import type { BacklinkAutonomyIgmsPilotDependencies } from "./backlink-autonomy-igms-pilot";

import {
  createAutoContactActionLedger, emptyAutoContactSelectionCounters, runAutoContactResumeStep, runAutoContactSelectionStep,
  type AutoContactActionLane, type AutoContactActionLedger, type AutoContactSelectionCounters, type AutoContactSelectionPorts,
} from "./backlink-auto-contact-selection-service";
import {
  AUTO_CONTACT_CONTINUATION_DEFAULT_BUDGETS, autoContactContinuationWorkspaceWindow, runBacklinkAutoContactContinuationTick,
  type AutoContactContinuationBudgets, type AutoContactContinuationPorts, type AutoContactContinuationTickResult,
} from "./backlink-auto-contact-continuation-service";
import { isBacklinkAutoContactContinuationEnabled, isBacklinkAutoContactSelectionEnabled } from "./backlink-auto-contact-selection-config";
import { createAutoContactPostgres, readAutoContactPostgresConfig } from "./backlink-auto-contact-postgres";
import { createAutoContactContinuationPostgresPorts, createAutoContactPostgresPorts } from "./backlink-auto-contact-postgres-ports";
import type { BacklinkPromotionResolutionControl } from "./backlink-promotion-resolution-entry";
import { createAutoContactDurablePorts } from "./backlink-auto-contact-durable-ports";
import { createAutoContactRecoveryPorts } from "./backlink-auto-contact-recovery-ports";
import { createContactObservationRecorderFromEnv } from "./backlink-contact-observation-producer";
import { readContactObservationPostgresConfig } from "./backlink-auto-contact-postgres";
import { readBacklinkContactEvidenceRefreshIds } from "./backlink-contact-evidence-refresh-config";
import { resolveBacklinkAutonomyServiceActor } from "./repositories/backlinkAutonomyServiceActorRepository";
import { runBacklinkAutoContactDurableStep, type BacklinkAutoContactDurableAccess, type DurableSection } from "./backlink-auto-contact-durable-step";

export const BACKLINK_AUTONOMY_CRON_WORKSPACE_LIMIT = 5;
export const BACKLINK_AUTONOMY_CRON_PROMOTION_LIMIT = 10;
export const BACKLINK_AUTONOMY_CRON_WORKER_STEPS_PER_RUN = 3;
export const BACKLINK_AUTONOMY_CRON_RECLAIM_LIMIT = 3;
export const BACKLINK_CONTACT_SELECTION_RESUME_WORKSPACE_LIMIT = 5;
export const BACKLINK_CONTACT_SELECTION_RESUME_DECISION_LIMIT = 5;
export const BACKLINK_PROMOTION_AUTO_APPLY_WORKSPACE_LIMIT = 5;
export const BACKLINK_PROMOTION_AUTO_APPLY_TASK_LIMIT_PER_WORKSPACE = 10;

/** Never carries `error.message`: a raw message may carry a query value, a URL, or other unbounded detail. */
export type BacklinkAutonomyRunFailure = {
  workspaceId: string;
  runId: string;
  errorType: string;
  errorCode: string;
};

export type BacklinkAutonomyProductionTickResult = {
  disposition: "disabled" | "completed";
  seededRuns: number;
  tasksCreated: number;
  tasksExisting: number;
  reclaimedTasks: number;
  workerSteps: number;
  workerTerminal: number;
  /** Bounded outcome counts and reason codes, safe for scheduler/n8n responses. */
  supervision: { completed: number; blocked: number; rejected: number; retried: number; deadLetter: number; reasonCodes: Readonly<Record<string, number>> };
  contactSelectionResumedRuns: number;
  /** Present only when the optional automatic contact selection dependency is composed. */
  autoContactSelectionResumedRuns?: number;
  /** Aggregate counters of the automatic step (no identifier). Present only when the step reported a summary. */
  autoContact?: BacklinkAutoContactStepSummary;
  /** Contact-selection resume runs already terminal: reported only, never resumed, never counted in `runsFailed`. */
  contactSelectionTerminalRunsSkipped: number;
  /** Reason codes only, never record identifiers. */
  contactSelectionTerminalReasonCodes: Readonly<Record<string, number>>;
  contactSelectionTerminalStatuses: { completed: number; failed: number; cancelled: number };
  /** Extra occurrences of an already-listed workspaceId/runId pair dropped within this tick (not the number of duplicate groups). Aggregate only. */
  duplicateRunsSkipped: number;
  promotionAutoApplied: number;
  /** Runs whose lifecycle/reclaim/worker processing threw; the tick still completed for every other run. */
  runsFailed: number;
  /** One bounded, secret-free entry per run counted in `runsFailed`, identifying which run and why. */
  runFailures: readonly BacklinkAutonomyRunFailure[];
  /** Bounded scheduler counters; skipped keys are reason codes only, never record identifiers. */
  workspacesScanned: number;
  promotionsScanned: number;
  skipped: Readonly<Record<string, number>>;
};

const SCHEDULER_SKIP_REASON_CODE = /^[A-Z][A-Z0-9_]*$/;

/**
 * R-DUP: the scheduler, the historical resume and the automatic resume may return the same run in one tick. Keeps the
 * first occurrence of each (workspaceId, runId) pair, in source order; per-tick only, no cache, no identifier kept.
 * The pair is keyed by a nested Map, so no separator can make two different pairs collide.
 */
function dedupeAutonomyTickRuns<T extends { workspaceId: string; runId: string }>(sources: readonly (readonly T[])[]): { runs: T[]; duplicatesSkipped: number } {
  const seen = new Map<string, Set<string>>();
  const runs: T[] = [];
  let duplicatesSkipped = 0;
  for (const source of sources) {
    for (const run of source) {
      let runIds = seen.get(run.workspaceId);
      if (runIds == null) { runIds = new Set(); seen.set(run.workspaceId, runIds); }
      if (runIds.has(run.runId)) { duplicatesSkipped += 1; continue; }
      runIds.add(run.runId);
      runs.push(run);
    }
  }
  return { runs, duplicatesSkipped };
}

/** Derived only from the resume results already in hand: no extra query, no identifiers. */
function summarizeContactSelectionTerminalRuns(results: BacklinkContactSelectionResumeTickResult["results"]): Pick<BacklinkAutonomyProductionTickResult, "contactSelectionTerminalRunsSkipped" | "contactSelectionTerminalReasonCodes" | "contactSelectionTerminalStatuses"> {
  const statuses = { completed: 0, failed: 0, cancelled: 0 };
  const reasonCodes: Record<string, number> = {};
  let skipped = 0;
  for (const result of results) {
    if (result.outcome !== "run_terminal") continue;
    skipped += 1;
    if (SCHEDULER_SKIP_REASON_CODE.test(result.reason)) reasonCodes[result.reason] = (reasonCodes[result.reason] ?? 0) + 1;
    if (result.runStatus === "completed" || result.runStatus === "failed" || result.runStatus === "cancelled") statuses[result.runStatus] += 1;
  }
  return {
    contactSelectionTerminalRunsSkipped: skipped,
    contactSelectionTerminalReasonCodes: Object.fromEntries(Object.entries(reasonCodes).sort(([left], [right]) => left.localeCompare(right))),
    contactSelectionTerminalStatuses: statuses,
  };
}

/**
 * The scheduler keeps its internal skip entries diagnostic by appending an
 * identifier after `:`. The cron response must stay aggregate-only: retain
 * only validated reason codes and count them deterministically.
 */
export function summarizeBacklinkAutonomySchedulerObservability(
  scheduler: Pick<BacklinkAutonomySchedulerResult, "workspacesScanned" | "promotionsScanned" | "skipped">,
): Pick<BacklinkAutonomyProductionTickResult, "workspacesScanned" | "promotionsScanned" | "skipped"> {
  const skipped: Record<string, number> = {};
  for (const entry of scheduler.skipped) {
    const reasonCodes = entry.split(":", 1)[0]?.split(",") ?? [];
    for (const reasonCode of reasonCodes) {
      const code = SCHEDULER_SKIP_REASON_CODE.test(reasonCode) ? reasonCode : "UNRECOGNIZED_SKIP_REASON";
      skipped[code] = (skipped[code] ?? 0) + 1;
    }
  }
  return {
    workspacesScanned: scheduler.workspacesScanned,
    promotionsScanned: scheduler.promotionsScanned,
    skipped: Object.fromEntries(Object.entries(skipped).sort(([left], [right]) => left.localeCompare(right))),
  };
}

/** A generic `Error.name` is attacker- or data-influenced in principle (any thrown object can set it); never surface it unchecked. */
const KNOWN_GENERIC_ERROR_TYPES = new Set<string>([
  "Error",
  "TypeError",
  "RangeError",
  "SyntaxError",
  "ReferenceError",
  "EvalError",
  "URIError",
  "AggregateError",
]);

function normalizeGenericErrorType(name: string): string {
  return KNOWN_GENERIC_ERROR_TYPES.has(name) ? name : "UnrecognizedErrorType";
}

/** Never reads `error.message`: see `BacklinkAutonomyRunFailure`. */
function describeAutonomyRunError(error: unknown): { errorType: string; errorCode: string } {
  if (error instanceof BacklinkRepositoryError) {
    return { errorType: error.name, errorCode: error.code };
  }
  if (error instanceof Error) {
    return { errorType: normalizeGenericErrorType(error.name), errorCode: "UNKNOWN" };
  }
  return { errorType: "non_error", errorCode: "UNKNOWN" };
}

export type BacklinkAutonomyProductionDependencies = {
  runtimeConfig: () => BacklinkAutonomyRuntimeConfig;
  scheduler: typeof runBacklinkAutonomyScheduler;
  runWorker: typeof runOneBacklinkAutonomyWorkerTask;
  schedulerDependencies: Parameters<typeof runBacklinkAutonomyScheduler>[0];
  workerDependencies: Parameters<typeof runOneBacklinkAutonomyWorkerTask>[0];
  reclaimAutonomyTasks: (input: { workspaceId: string; runId: string; reclaimedAt: string; limit: number }) => Promise<readonly import("./types").AutomationTask[]>;
  lifecycle: Parameters<typeof reconcileBacklinkAutonomyRunLifecycle>[0];
  /**
   * Off by default (BACKLINK_CONTACT_SELECTION_RESUME_ENABLED). Resumes only
   * already-recorded, unambiguous `contact_selected` decisions into sibling
   * runs; it never widens eligibility beyond the autonomy workspace gate.
   */
  resumeContactSelections?: (input: { scheduledAt: string }) => Promise<BacklinkContactSelectionResumeTickResult>;
  /**
   * Off by default (BACKLINK_AUTO_CONTACT_SELECTION_ENABLED, checked inside the tick itself). Records automatic decisions
   * only through the authoritative PostgreSQL writer and bridges persisted AUTO_SELECTED decisions into the
   * contact-validation path. Composed by createBacklinkAutonomyProductionDependencies only when the automatic
   * selection or continuation flag is on (dedicated PostgreSQL logins are opened lazily). Being wired does not mean
   * deployed or activated.
   */
  autoSelectContacts?: (input: { scheduledAt: string }) => Promise<{ resumedRuns: readonly { workspaceId: string; runId: string }[]; summary?: BacklinkAutoContactStepSummary }>;
  /**
   * Off by default (BACKLINK_PROMOTION_AUTO_APPLY_ENABLED). Applies at most
   * one strictly Tier A promotion per authorized workspace per tick; every
   * eligibility fact is re-derived and re-authorized by the RPC itself, not
   * trusted from this composition layer.
   */
  applyPromotionsAuto?: () => Promise<readonly BacklinkPromotionAutoApplyOutcome[]>;
  now?: () => string;
};

/** A bounded, closed tick. It owns no outbound executor and never scans outreach rows. */
export async function runBacklinkAutonomyProductionTick(
  deps: BacklinkAutonomyProductionDependencies,
  input: { at: string; workerId: string },
): Promise<BacklinkAutonomyProductionTickResult> {
  if (deps.runtimeConfig().autonomyEnabled !== true) {
    return { disposition: "disabled", seededRuns: 0, tasksCreated: 0, tasksExisting: 0, reclaimedTasks: 0, workerSteps: 0, workerTerminal: 0, supervision: { completed: 0, blocked: 0, rejected: 0, retried: 0, deadLetter: 0, reasonCodes: {} }, contactSelectionResumedRuns: 0, ...summarizeContactSelectionTerminalRuns([]), duplicateRunsSkipped: 0, promotionAutoApplied: 0, runsFailed: 0, runFailures: [], workspacesScanned: 0, promotionsScanned: 0, skipped: {} };
  }
  // Runs before the scheduler so a freshly auto-applied promotion is already
  // a canonical applied promotion by the time listCanonicalAppliedPromotions
  // is read below, within this same tick.
  const applyPromotionsAuto = deps.applyPromotionsAuto;
  const promotionAutoApplyOutcomes = applyPromotionsAuto == null ? [] : await applyPromotionsAuto();
  const seeded = await deps.scheduler(deps.schedulerDependencies, {
    mode: "apply",
    scheduledAt: input.at,
    workspaceLimit: BACKLINK_AUTONOMY_CRON_WORKSPACE_LIMIT,
    promotionLimitPerWorkspace: BACKLINK_AUTONOMY_CRON_PROMOTION_LIMIT,
  });
  const resumeContactSelections = deps.resumeContactSelections;
  const resumed = resumeContactSelections == null
    ? { decisionsScanned: 0, resumedRuns: [], results: [] }
    : await resumeContactSelections({ scheduledAt: input.at });
  const autoSelectContacts = deps.autoSelectContacts;
  // F1: the automatic step is isolated; whatever it fails on, the worker below still runs
  let autoSelected: { resumedRuns: readonly { workspaceId: string; runId: string }[]; summary?: BacklinkAutoContactStepSummary } = { resumedRuns: [] };
  if (autoSelectContacts != null) {
    try { autoSelected = await autoSelectContacts({ scheduledAt: input.at }); } catch { autoSelected = { resumedRuns: [], summary: failedAutoContactStepSummary() }; }
  }
  let reclaimedTasks = 0;
  let workerSteps = 0;
  let workerTerminal = 0;
  const supervision = { completed: 0, blocked: 0, rejected: 0, retried: 0, deadLetter: 0, reasonCodes: {} as Record<string, number> };
  let runsFailed = 0;
  const runFailures: BacklinkAutonomyRunFailure[] = [];
  const { runs: uniqueRuns, duplicatesSkipped: duplicateRunsSkipped } = dedupeAutonomyTickRuns([seeded.autonomyRuns, resumed.resumedRuns, autoSelected.resumedRuns]);
  for (const run of uniqueRuns) {
    const now = deps.now ?? (() => new Date().toISOString());
    try {
      // This also repairs historical queued parents whose tasks are already
      // terminal; it neither creates nor claims a task.
      await reconcileBacklinkAutonomyRunLifecycle(deps.lifecycle, { workspaceId: run.workspaceId, runId: run.runId, at: now() });
      reclaimedTasks += (await deps.reclaimAutonomyTasks({ workspaceId: run.workspaceId, runId: run.runId, reclaimedAt: now(), limit: BACKLINK_AUTONOMY_CRON_RECLAIM_LIMIT })).length;
      for (let step = 0; step < BACKLINK_AUTONOMY_CRON_WORKER_STEPS_PER_RUN; step += 1) {
        const result = await deps.runWorker(deps.workerDependencies, {
          workspaceId: run.workspaceId, runId: run.runId, workerId: input.workerId, at: now(),
        });
        workerSteps += 1;
        if (result.kind === "completed") supervision.completed += 1;
        if (result.kind === "blocked") supervision.blocked += 1;
        if (result.kind === "rejected") supervision.rejected += 1;
        if (result.kind === "retried") supervision.retried += 1;
        if (result.kind === "dead_letter") supervision.deadLetter += 1;
        for (const reasonCode of result.reasonCodes) {
          if (/^[A-Z][A-Z0-9_]*$/.test(reasonCode)) supervision.reasonCodes[reasonCode] = (supervision.reasonCodes[reasonCode] ?? 0) + 1;
        }
        if (result.kind === "empty" || result.kind === "disabled") break;
        if (result.kind === "terminal" || result.kind === "rejected" || result.kind === "dead_letter") workerTerminal += 1;
      }
      await reconcileBacklinkAutonomyRunLifecycle(deps.lifecycle, { workspaceId: run.workspaceId, runId: run.runId, at: now() });
    } catch (error) {
      // One run's lifecycle/reclaim/worker exception must not drop every other
      // eligible run from this tick's result; the run's own lease/reclaim and
      // idempotent-create mechanisms are untouched and will recover it next tick.
      runsFailed += 1;
      runFailures.push({ workspaceId: run.workspaceId, runId: run.runId, ...describeAutonomyRunError(error) });
    }
  }
  return { disposition: "completed", seededRuns: seeded.autonomyRunIds.length, tasksCreated: seeded.created, tasksExisting: seeded.existing, reclaimedTasks, workerSteps, workerTerminal, supervision: { ...supervision, reasonCodes: Object.fromEntries(Object.entries(supervision.reasonCodes).sort(([left], [right]) => left.localeCompare(right))) }, contactSelectionResumedRuns: resumed.resumedRuns.length, ...summarizeContactSelectionTerminalRuns(resumed.results), duplicateRunsSkipped, ...(autoSelectContacts == null ? {} : { autoContactSelectionResumedRuns: autoSelected.resumedRuns.length, ...(autoSelected.summary == null ? {} : { autoContact: autoSelected.summary }) }), promotionAutoApplied: promotionAutoApplyOutcomes.filter((outcome) => outcome.outcome === "applied").length, runsFailed, runFailures, ...summarizeBacklinkAutonomySchedulerObservability(seeded) };
}

/* ------------------------------------------------------------------------------------------------------------------
 * AUTO-CONTACT-ALT-01-C-02-B-04: automatic contact step of the Autonomy tick.
 * Order per workspace (ARCHITECTURE §5): a) ORCH-01 selection, b+c) continuation (prepared lane, then preparation
 * lane), d) ORCH-02 resume, e) supervision (inside the continuation call). The step runs BEFORE the worker and never
 * throws: a failure of the dedicated logins is counted and the worker still runs. OD-4 budgets are enforced by ONE
 * ledger shared by the lanes. Workspace fairness is STATISTICAL (hash rotation over a bounded, paginated list): it is
 * NOT durable; activation requires the durable cursor of C-02-B-05.
 * ---------------------------------------------------------------------------------------------------------------- */

type AutoContactWorkspaceControl = BacklinkPromotionResolutionControl & { workspaceId: string };

/** OD-4 initial limits (owner decision). Reads have their own bounds below. */
export const BACKLINK_AUTO_CONTACT_STEP_BUDGETS: AutoContactContinuationBudgets = AUTO_CONTACT_CONTINUATION_DEFAULT_BUDGETS;
export const BACKLINK_AUTO_CONTACT_WORKSPACE_PAGE_SIZE = 100;
/** 20 pages of 100: a bounded scan. Beyond it the list is flagged truncated (never silently complete). */
export const BACKLINK_AUTO_CONTACT_WORKSPACE_MAX_PAGES = 20;
/** Technical deadline for new durable calls inside the step (H4 unknown: conservative, to be confirmed in pre-production). */
export const BACKLINK_AUTO_CONTACT_STEP_DEADLINE_MS = 30_000;

export type BacklinkAutoContactDedicatedAccess =
  | { status: "enabled"; selection: AutoContactSelectionPorts; continuation: AutoContactContinuationPorts; close: () => Promise<void> }
  | { status: "disabled"; reason: string };

export type BacklinkAutoContactStepDependencies = {
  env?: Readonly<Record<string, string | undefined>>;
  /** Keyset page over the autonomy-enabled workspaces, ordered by workspace id, strictly after `after`. */
  listWorkspaceControlsPage: (after: string | null, limit: number) => Promise<readonly AutoContactWorkspaceControl[]>;
  /** Lazy: nothing is opened before this call, and it is only called when a flag is on. */
  openDedicatedAccess: () => BacklinkAutoContactDedicatedAccess | Promise<BacklinkAutoContactDedicatedAccess>;
  now?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
  deadlineMs?: number;
  budgets?: Partial<AutoContactContinuationBudgets>;
};

/** Aggregates only: no workspace, decision, run, token, address or message. */
export type BacklinkAutoContactStepSummary = {
  disabled: boolean;
  /** Constant code when the step could not run (dedicated access, workspace list); the worker still ran. */
  unavailable: string | null;
  stepFailed: boolean;
  flags: { selection: boolean; continuation: boolean };
  /** "durable_cursor": B-05 windows and cursors (the contract of n8n consumers changed here). "statistical_not_durable": the retired B-04 rotation, kept only by the legacy function. */
  workspaces: { listed: number; pagesRead: number; truncated: boolean; examined: number; failed: number; fairness: "durable_cursor" | "statistical_not_durable" };
  actions: { used: number; denied: number; byLane: Record<AutoContactActionLane, number>; perWorkspaceLimit: number; totalLimit: number };
  selection: Omit<AutoContactSelectionCounters, "workspacesExamined" | "resumesListed" | "resumeBegins" | "resumesByOutcome" | "resumeErrors" | "resumeLimitReached"> & { byOutcome: Record<string, number> };
  resume: { listed: number; byOutcome: Record<string, number>; errors: number; limitReached: boolean; runsHandedToWorker: number };
  continuation: Omit<AutoContactContinuationTickResult, "disabled">;
  continuationSkippedNoBudget: number;
  deadlineReached: boolean;
  closeFailed: boolean;
  /** B-05-C only: aggregates of the durable engine (lease, budget, windows, deferrals). Absent on the legacy step. */
  durable?: DurableSection;
};

function failedAutoContactStepSummary(): BacklinkAutoContactStepSummary {
  const summary = emptySummary({ selection: isBacklinkAutoContactSelectionEnabled(), continuation: isBacklinkAutoContactContinuationEnabled() }, BACKLINK_AUTO_CONTACT_STEP_BUDGETS);
  summary.stepFailed = true;
  return summary;
}

const STEP_CODE = /^[A-Z][A-Z0-9_]+$/;
const addCounts = (target: Record<string, number>, source: Readonly<Record<string, number>>) => {
  for (const [key, value] of Object.entries(source)) target[key] = (target[key] ?? 0) + value;
};

function mergeContinuation(total: Omit<AutoContactContinuationTickResult, "disabled">, part: AutoContactContinuationTickResult) {
  const target = total as unknown as Record<string, unknown>;
  for (const [key, value] of Object.entries(part)) {
    if (key === "disabled") continue;
    if (typeof value === "number") target[key] = (target[key] as number) + value;
    else if (typeof value === "boolean") target[key] = (target[key] as boolean) || value;
    else addCounts(target[key] as Record<string, number>, value as Record<string, number>);
  }
}

function emptySummary(flags: { selection: boolean; continuation: boolean }, budgets: AutoContactContinuationBudgets): BacklinkAutoContactStepSummary {
  const counters = emptyAutoContactSelectionCounters();
  return {
    disabled: !flags.selection && !flags.continuation, unavailable: null, stepFailed: false, flags,
    workspaces: { listed: 0, pagesRead: 0, truncated: false, examined: 0, failed: 0, fairness: "statistical_not_durable" },
    actions: { used: 0, denied: 0, byLane: { selection: 0, preparation: 0, execution: 0 }, perWorkspaceLimit: budgets.actionsPerWorkspace, totalLimit: budgets.actionsTotal },
    selection: {
      selectionAttempts: 0, selectionErrors: 0, technicalDeferrals: counters.technicalDeferrals, attemptReportErrors: 0, listErrors: 0, budgetDenied: 0, deadlineReached: false,
      selectionsByDisposition: counters.selectionsByDisposition, byOutcome: {},
    },
    resume: { listed: 0, byOutcome: {}, errors: 0, limitReached: false, runsHandedToWorker: 0 },
    continuation: emptyContinuation(),
    continuationSkippedNoBudget: 0, deadlineReached: false, closeFailed: false,
  };
}

function emptyContinuation(): Omit<AutoContactContinuationTickResult, "disabled"> {
  return {
    aborted: false, workspacesScanned: 0, workspacesFailed: 0, discovered: {}, preparationBegins: {}, preparations: {},
    executionBegins: {}, executions: {}, actionsUsed: 0, successorsCreated: 0, uncertainOutcomes: 0, replays: 0, reports: 0, reportErrors: 0,
    leaseFallbacks: 0, acquisitionsUnknown: 0, preTokenErrors: 0, tokenAnomalies: 0, admissibilityUnproven: 0, circuitBreakerTrips: 0,
    deadlineReached: false, notices: {}, noticesResolved: 0, supervisionErrors: 0, supervisionTruncated: false, errorCodes: {},
  };
}

/**
 * Bounded keyset pagination of the autonomy-enabled workspaces: every workspace past the first 100 is reachable.
 * Never an unbounded load: at most `maxPages` pages.
 */
export async function collectBacklinkAutoContactWorkspaces(
  listPage: BacklinkAutoContactStepDependencies["listWorkspaceControlsPage"],
  limits: { pageSize?: number; maxPages?: number } = {},
): Promise<{ controls: AutoContactWorkspaceControl[]; pagesRead: number; truncated: boolean }> {
  const pageSize = limits.pageSize ?? BACKLINK_AUTO_CONTACT_WORKSPACE_PAGE_SIZE;
  const maxPages = limits.maxPages ?? BACKLINK_AUTO_CONTACT_WORKSPACE_MAX_PAGES;
  const controls: AutoContactWorkspaceControl[] = [];
  let after: string | null = null;
  for (let page = 0; page < maxPages; page++) {
    const rows: readonly AutoContactWorkspaceControl[] = await listPage(after, pageSize);
    controls.push(...rows);
    if (rows.length < pageSize) return { controls, pagesRead: page + 1, truncated: false };
    after = rows[rows.length - 1]!.workspaceId;
  }
  return { controls, pagesRead: maxPages, truncated: true };
}

const LOCAL_BUDGET_REASON = "LOCAL_ACTION_BUDGET_EXHAUSTED";

/**
 * Ledger gate at the port boundary: the slot is reserved BEFORE the begin call (it may take a lease), and never freed.
 * A denied call is answered locally with a non-READY disposition and reaches no database.
 */
function gateContinuationPorts(
  base: AutoContactContinuationPorts, control: AutoContactWorkspaceControl, ledger: AutoContactActionLedger, denied: { preparation: number; execution: number },
): AutoContactContinuationPorts {
  return {
    ...base,
    listWorkspaceControls: async () => [control],
    beginPreparation: async (workspaceId, decisionId) => {
      if (!ledger.reserve(workspaceId, "preparation")) { denied.preparation++; return { disposition: "NOT_DUE", attemptId: null, nextAttemptAt: null, reasonCodes: [LOCAL_BUDGET_REASON] }; }
      return base.beginPreparation(workspaceId, decisionId);
    },
    beginAttempt: async (workspaceId, decisionId) => {
      if (!ledger.reserve(workspaceId, "execution")) { denied.execution++; return { disposition: "NOT_DUE", attemptId: null, nextAttemptAt: null }; }
      return base.beginAttempt(workspaceId, decisionId);
    },
  };
}

function discount(counts: Record<string, number>, key: string, by: number) {
  if (by <= 0 || counts[key] == null) return;
  counts[key] = Math.max(0, counts[key]! - by);
  if (counts[key] === 0) delete counts[key];
}

export async function runBacklinkAutoContactAutonomyStep(
  deps: BacklinkAutoContactStepDependencies,
  input: { scheduledAt: string },
): Promise<{ resumedRuns: { workspaceId: string; runId: string }[]; summary: BacklinkAutoContactStepSummary }> {
  const flags = { selection: isBacklinkAutoContactSelectionEnabled(deps.env), continuation: isBacklinkAutoContactContinuationEnabled(deps.env) };
  const budgets: AutoContactContinuationBudgets = { ...BACKLINK_AUTO_CONTACT_STEP_BUDGETS, ...deps.budgets };
  const summary = emptySummary(flags, budgets);
  const resumedRuns: { workspaceId: string; runId: string }[] = [];
  // flags absent: zero call of any kind, no connection, no list
  if (summary.disabled) return { resumedRuns, summary };
  const now = deps.now ?? Date.now;
  const deadlineAtMs = now() + (deps.deadlineMs ?? BACKLINK_AUTO_CONTACT_STEP_DEADLINE_MS);
  const mayStart = () => now() < deadlineAtMs;
  const ledger = createAutoContactActionLedger({ perWorkspace: budgets.actionsPerWorkspace, total: budgets.actionsTotal });
  const counters = emptyAutoContactSelectionCounters();
  let access: BacklinkAutoContactDedicatedAccess | null = null;
  try {
    try {
      access = await deps.openDedicatedAccess();
    } catch {
      summary.unavailable = "AUTO_CONTACT_ACCESS_OPEN_FAILED";
      return { resumedRuns, summary };
    }
    if (access.status === "disabled") {
      summary.unavailable = STEP_CODE.test(access.reason) ? `AUTO_CONTACT_ACCESS_${access.reason}` : "AUTO_CONTACT_ACCESS_DISABLED";
      return { resumedRuns, summary };
    }
    let controls: AutoContactWorkspaceControl[];
    try {
      const collected = await collectBacklinkAutoContactWorkspaces(deps.listWorkspaceControlsPage);
      controls = collected.controls;
      summary.workspaces.listed = controls.length;
      summary.workspaces.pagesRead = collected.pagesRead;
      summary.workspaces.truncated = collected.truncated;
    } catch {
      summary.unavailable = "AUTO_CONTACT_WORKSPACE_LIST_FAILED";
      return { resumedRuns, summary };
    }
    const byId = new Map(controls.filter((control) => control.backlinksEnabled === true && control.disabledReason == null && control.backlinkAutonomyEnabled === true).map((control) => [control.workspaceId, control]));
    const window = autoContactContinuationWorkspaceWindow([...byId.keys()], input.scheduledAt, budgets.workspaces);
    const sharedSleep = deps.sleep;
    let continuationStopped = false;
    for (const id of window) {
      const control = byId.get(id)!;
      summary.workspaces.examined++;
      try {
        if (flags.selection) {
          const selections = await runAutoContactSelectionStep(access.selection, { control, ledger, mayStart, counters });
          for (const selection of selections) {
            summary.selection.byOutcome[selection.outcome ?? "NONE"] = (summary.selection.byOutcome[selection.outcome ?? "NONE"] ?? 0) + 1;
          }
        }
        if (flags.continuation && !continuationStopped) {
          if (ledger.remaining(id) <= 0) summary.continuationSkippedNoBudget++;
          else {
            const denied = { preparation: 0, execution: 0 };
            const part = await runBacklinkAutoContactContinuationTick(gateContinuationPorts(access.continuation, control, ledger, denied), {
              scheduledAt: input.scheduledAt, env: deps.env, deadlineAtMs, now, sleep: sharedSleep,
              // the ledger is the ceiling: the service-local counters are lifted so they never bind a second time
              budgets: { workspaces: 1, actionsPerWorkspace: 100, actionsTotal: 100, discoveryLimit: budgets.discoveryLimit, preparationBeginsPerWorkspace: budgets.preparationBeginsPerWorkspace },
            });
            discount(part.preparationBegins, "NOT_DUE", denied.preparation);
            discount(part.executionBegins, "NOT_DUE", denied.execution);
            mergeContinuation(summary.continuation, part);
            if (part.aborted || part.circuitBreakerTrips > 0 || part.deadlineReached) continuationStopped = true;
          }
        }
        if (flags.selection) await runAutoContactResumeStep(access.selection, { control, scheduledAt: input.scheduledAt, mayStart, counters, runs: resumedRuns });
      } catch {
        // one workspace never blocks the following ones; acquired runs stay in `resumedRuns`
        summary.workspaces.failed++;
      }
    }
  } catch {
    summary.stepFailed = true;
  } finally {
    if (access?.status === "enabled") {
      try { await access.close(); } catch { summary.closeFailed = true; }
    }
  }
  const spent = ledger.snapshot();
  summary.actions.used = spent.used;
  summary.actions.denied = spent.denied;
  summary.actions.byLane = spent.byLane;
  const { selectionAttempts, selectionErrors, technicalDeferrals, attemptReportErrors, listErrors, budgetDenied, selectionsByDisposition } = counters;
  Object.assign(summary.selection, { selectionAttempts, selectionErrors, technicalDeferrals, attemptReportErrors, listErrors, budgetDenied, selectionsByDisposition });
  const { resumesListed, resumesByOutcome, resumeErrors, resumeLimitReached } = counters;
  summary.resume = { listed: resumesListed, byOutcome: resumesByOutcome, errors: resumeErrors, limitReached: resumeLimitReached, runsHandedToWorker: resumedRuns.length };
  summary.deadlineReached = counters.deadlineReached || summary.continuation.deadlineReached;
  return { resumedRuns, summary };
}

/** Keyset page, same gate as the autonomy workspace selector (backlinks and autonomy enabled, no disabled reason). */
export async function listAutonomyWorkspaceControlsPage(
  client: ReturnType<typeof createSupabaseAdminClient>, after: string | null, limit: number,
): Promise<AutoContactWorkspaceControl[]> {
  let query = client.from("automation_workspace_controls")
    .select("workspace_id, backlinks_enabled, backlink_autonomy_enabled, disabled_reason")
    .eq("backlinks_enabled", true).eq("backlink_autonomy_enabled", true).is("disabled_reason", null);
  if (after != null) query = query.gt("workspace_id", after);
  const { data, error } = await query.order("workspace_id", { ascending: true }).limit(limit);
  if (error != null) throw new Error("AUTO_CONTACT_WORKSPACE_PAGE_FAILED");
  return (data ?? []).map((row) => ({ workspaceId: row.workspace_id, backlinksEnabled: row.backlinks_enabled, backlinkAutonomyEnabled: row.backlink_autonomy_enabled, disabledReason: row.disabled_reason }));
}

/** Dedicated logins, opened lazily: the pools connect only on the first transaction. */
function openProductionAutoContactAccess(client: ReturnType<typeof createSupabaseAdminClient>): BacklinkAutoContactDurableAccess {
  const config = readAutoContactPostgresConfig();
  if (config.status === "disabled") return { status: "disabled", reason: config.reason };
  const database = createAutoContactPostgres(config.config);
  // The writer pool holds ONE connection: lease renewal gets its own instance so that it can progress during a long business call.
  const leaseDatabase = createAutoContactPostgres(config.config);
  const orchestration = createAutoContactPostgresPorts(database);
  const durable = createAutoContactDurablePorts(database);
  const leasePorts = createAutoContactDurablePorts(leaseDatabase);
  // the operator-only ports (compatibility page, notes) are deliberately not handed to the orchestration step
  const continuation: AutoContactContinuationPorts = { ...createAutoContactContinuationPostgresPorts(database), listWorkspaceControls: async () => [] };
  for (const operatorOnly of ["listSupervisionFirstPage", "recordNote", "listNotes"]) delete (continuation as Record<string, unknown>)[operatorOnly];
  return {
    status: "enabled",
    selection: {
      ...orchestration,
      listWorkspaceControls: async () => { throw new Error("AUTO_CONTACT_WORKSPACE_LIST_NOT_PORTED"); },
      createOrGetRun: (runInput) => createOrGetAutomationRun(client, runInput),
      createOrGetTask: (taskInput) => createOrGetAutomationTask(client, taskInput),
    },
    continuation,
    durable,
    recovery: createAutoContactRecoveryPorts(database),
    getRun: (workspaceId, runId) => getAutomationRunById(client, { workspaceId, runId }),
    lease: { acquireLease: leasePorts.acquireLease, renewLease: leasePorts.renewLease, releaseLease: leasePorts.releaseLease },
    close: async () => { const results = await Promise.allSettled([database.close(), leaseDatabase.close()]); if (results.some((r) => r.status === "rejected")) throw new Error("AUTO_CONTACT_CLOSE_FAILED"); },
  };
}

function blockedHandlers(client: ReturnType<typeof createSupabaseAdminClient>): BacklinkAutonomyDispatcherDependencies {
  const recordObservations = createContactObservationRecorderFromEnv();
  return {
    resolution: {
      getDomain: async (workspaceId, domainId) => getBacklinkDomainById(client, workspaceId, domainId),
      getOpportunity: async (workspaceId, opportunityId) => getBacklinkOpportunityById(client, workspaceId, opportunityId),
      listContactsByDomain: async (workspaceId, domainId) => listBacklinkContactsByDomain(client, workspaceId, domainId),
      createContact: (workspaceId, actorUserId, input) => createContact(client, workspaceId, actorUserId, input),
      resolve: resolveBacklinkContacts,
      ...(recordObservations == null ? {} : { recordObservations }),
    },
    validation: {
      getDomain: async (workspaceId, domainId) => getBacklinkDomainById(client, workspaceId, domainId),
      getOpportunity: async (workspaceId, opportunityId) => getBacklinkOpportunityById(client, workspaceId, opportunityId),
      getContact: async (workspaceId, contactId) => getBacklinkContactById(client, workspaceId, contactId),
      hasMxRecords: async () => null,
    },
    mailbox: {
      getContact: async (workspaceId, contactId) => getBacklinkContactById(client, workspaceId, contactId),
      // Fails closed: no ZeroBounce call is possible until the operator has confirmed the
      // provider's billing-cycle anchor (BACKLINK_ZEROBOUNCE_CYCLE_PERIOD_START). A missing
      // anchor must never fall back to an unprotected provider.
      getProvider: () => (readBacklinkZeroBounceBudgetRuntimeConfig().cyclePeriodStart == null ? null : getConfiguredMailboxVerificationProvider()),
      record: (input) => recordMailboxVerificationAndMaybePromote(client, input),
      reserveVerification: (input) => reserveBacklinkZeroBounceVerification(client, input),
      cyclePeriodStart: readBacklinkZeroBounceBudgetRuntimeConfig().cyclePeriodStart ?? "",
      budgetLimit: readBacklinkZeroBounceBudgetRuntimeConfig().limit,
    },
    campaign: {
      getDomain: async (workspaceId, domainId) =>
        getBacklinkDomainById(client, workspaceId, domainId),

      getOpportunity: async (workspaceId, opportunityId) =>
        getBacklinkOpportunityById(client, workspaceId, opportunityId),

      getContact: async (workspaceId, contactId) =>
        getBacklinkContactById(client, workspaceId, contactId),

      findCampaignMembership: async ({ workspaceId, opportunityId }) => {
        const campaigns = await listBacklinkCampaigns(client, {
          workspaceId,
          pagination: { page: 1, pageSize: 100 },
        });

        for (const campaign of campaigns.items) {
          const memberships = await listCampaignOpportunities(client, {
            workspaceId,
            campaignId: campaign.id,
            pagination: { page: 1, pageSize: 100 },
          });

          const membership = memberships.items.find(
            (item) =>
              item.opportunity_id === opportunityId &&
              item.membership_status !== "removed",
          );

          if (membership != null) {
            return {
              campaignId: membership.campaign_id,
              membershipStatus: membership.membership_status,
            };
          }
        }

        return null;
      },

      /*
       * Campaign creation/membership preparation intentionally remains
       * fail-closed here. Existing campaign memberships can proceed
       * idempotently; autonomous creation is not introduced by this patch.
       */
      prepareCampaign: async () => { throw new BacklinkCampaignPreparationUnavailableError(); },
    },

    draft: {
      getDomain: async (workspaceId, domainId) =>
        getBacklinkDomainById(client, workspaceId, domainId),

      getOpportunity: async (workspaceId, opportunityId) =>
        getBacklinkOpportunityById(client, workspaceId, opportunityId),

      getContact: async (workspaceId, contactId) =>
        getBacklinkContactById(client, workspaceId, contactId),

      getCampaign: async (workspaceId, campaignId) =>
        getBacklinkCampaignById(client, workspaceId, campaignId),

      getActiveOutreach: ({ workspaceId, opportunityId, contactId, channel }) =>
        getActiveBacklinkOutreachByIdentity(client, {
          workspaceId,
          opportunityId,
          contactId,
          channel,
        }),

      createDraft: async (input) => {
        const result =
          await createBacklinkOutreachDraftRouteServices(client, client).create(
            input,
          );

        return {
          outreachId: result.outreachId,
          disposition: result.disposition,
          status: result.status,
        };
      },
    },

    decision: { getFacts: assembleBacklinkAutonomyDecisionFacts({
      getOutreach: (workspaceId, outreachId) => getBacklinkOutreachById(client, workspaceId, outreachId),
      getDomain: (workspaceId, domainId) => getBacklinkDomainById(client, workspaceId, domainId),
      getOpportunity: (workspaceId, opportunityId) => getBacklinkOpportunityById(client, workspaceId, opportunityId),
      getContact: (workspaceId, contactId) => getBacklinkContactById(client, workspaceId, contactId),
      getCampaign: (workspaceId, campaignId) => getBacklinkCampaignById(client, workspaceId, campaignId),
      getMembership: async (workspaceId, campaignId, opportunityId) => {
        const page = await listCampaignOpportunities(client, { workspaceId, campaignId, pagination: { page: 1, pageSize: 100 } });
        return page.items.find((item) => item.opportunity_id === opportunityId) ?? null;
      },
      hasCurrentContactFormEvidence: async (workspaceId, contact) => (await listCurrentVerifiedContactFormEvidenceContactIds(client, workspaceId, [contact])).has(contact.id),
      hasInboundReplyStop: (workspaceId, outreachId) => hasBacklinkOutreachInboundReplyStopEffect(client, workspaceId, outreachId),
      hasComplaintOrBounceStop: async (workspaceId, outreachId) => {
        const events = await listBacklinkOutreachDeliveryEventsForOutreach(client, workspaceId, outreachId);
        for (const event of events) {
          if (event.event_type !== "email.complained" && !(event.event_type === "email.bounced" && event.bounce_type === "permanent")) continue;
          const effect = await getBacklinkOutreachDeliveryEffectByDeliveryEventId(client as never, event.id);
          if (effect?.status === "applied" && effect.workspace_id === workspaceId && effect.outreach_id === outreachId) return true;
        }
        return false;
      },
      getOpenAttempt: (workspaceId, outreachId) => getOpenBacklinkOutreachAttemptForOutreach(client, workspaceId, outreachId),
      getWorkspaceControl: (workspaceId) => getAutomationWorkspaceControl(client, workspaceId),
      rateEligibility: {
        listAttemptSummariesSince: (workspaceId, since) => listBacklinkOutreachAttemptSendWindowRows(client, workspaceId, since),
        getOutreach: (workspaceId, outreachId) => getBacklinkOutreachById(client, workspaceId, outreachId),
        getOpportunity: (workspaceId, opportunityId) => getBacklinkOpportunityById(client, workspaceId, opportunityId),
      },
    }) },
    contactForm: {
      getLatestApprovalCandidate: (input) =>
        getLatestContactFormApprovalCandidate(client, input),
      queueExistingApproval: (input) =>
        queueContactFormRun(client, input),
    },
  } as BacklinkAutonomyDispatcherDependencies;
}

/** Production adapters resolve, validate, and verify mailboxes; no outbound executor is wired here. */
export function createBacklinkAutonomyProductionDependencies(): BacklinkAutonomyProductionDependencies {
  const client = createSupabaseAdminClient();
  const handlers = blockedHandlers(client);
  const schedulerDependencies = {
    runtimeConfig: readBacklinkAutonomyRuntimeConfig,
    listWorkspaceControls: (limit: number) => listAutomationWorkspaceControlsForBacklinkAutonomy(client, limit),
    listAppliedPromotions: (workspaceId: string, limit: number) => listCanonicalAppliedPromotions(client, workspaceId, limit),
    getDomain: async (workspaceId: string, domainId: string) => { const row = await getBacklinkDomainById(client, workspaceId, domainId); return { id: row.id, workspaceId: row.workspace_id, hostname: row.hostname, archivedAt: row.archived_at }; },
    getOpportunity: async (workspaceId: string, opportunityId: string) => { const row = await getBacklinkOpportunityById(client, workspaceId, opportunityId); return { id: row.id, workspaceId: row.workspace_id, domainId: row.domain_id, archivedAt: row.archived_at }; },
    createOrGetRun: (input: any) => createOrGetAutomationRun(client, input),
    createOrGetTask: (input: any) => createOrGetAutomationTask(client, input),
    // Owner-named historical promotions get ONE new resolution run, and only when it can actually record evidence.
    isEvidenceRefreshRequested: (applicationId: string) => readContactObservationPostgresConfig().status === "enabled" && readBacklinkContactEvidenceRefreshIds().has(applicationId),
  };
  const workerDependencies = {
    ...handlers,
    runtimeConfig: readBacklinkAutonomyRuntimeConfig,
    getWorkspaceControl: (workspaceId: string) => getAutomationWorkspaceControl(client, workspaceId),
    // The worker calls claimNextAllowedTask exclusively. This required base adapter is fail-closed.
    claimNextTask: async () => { throw new Error("BACKLINK_AUTONOMY_GENERIC_CLAIM_FORBIDDEN"); },
    claimNextAllowedTask: (input: any) => claimNextBacklinkAutonomyTask(client, input),
    getDependencyOutput: async (task: { workspaceId: string; runId: string; dependsOnTaskId: string | null }) => {
      if (task.dependsOnTaskId == null) return null;
      const dependency = await getAutomationTaskByIdInRun(client, { workspaceId: task.workspaceId, runId: task.runId, taskId: task.dependsOnTaskId });
      return dependency?.output != null && typeof dependency.output === "object" && !Array.isArray(dependency.output) ? dependency.output as Record<string, unknown> : null;
    },
    // F7: the designated, revocable service actor of the workspace, resolved by the database at every actor-required task; null stays fail-closed.
    getActorUserId: ({ workspaceId, task }: { workspaceId: string; task: { taskKind: string } }) => resolveBacklinkAutonomyServiceActor(client, { workspaceId, taskKind: task.taskKind }),
    createOrGetTask: (input: any) => createOrGetAutomationTask(client, input),
    completeTask: (input: any) => completeAutomationTask(client, input),
    failTask: (input: any) => failAutomationTask(client, input),
    heartbeatTask: (input: any) => heartbeatAutomationTask(client, input),
    reclaimExpiredTasks: async () => { throw new Error("BACKLINK_AUTONOMY_GENERIC_RECLAIM_FORBIDDEN"); },
    cancelTask: async () => null,
    // Explicit, revocable, per-workspace human authorization (Lot E). Off by
    // default via its own flag, independent of every other autonomy flag.
    // Never trusted or cached: re-checked live on every task via the
    // read-only is_backlink_campaign_apply_authorized RPC.
    campaignApplyAuthorized: async ({ workspaceId }: { workspaceId: string }) => {
      if (!isBacklinkCampaignApplyAuthorizationEnabled()) return false;
      return isBacklinkCampaignApplyAuthorized(client, workspaceId);
    },
  };
  return {
    runtimeConfig: readBacklinkAutonomyRuntimeConfig,
    scheduler: runBacklinkAutonomyScheduler,
    runWorker: runOneBacklinkAutonomyWorkerTask,
    schedulerDependencies,
    workerDependencies,
    reclaimAutonomyTasks: (input) => reclaimExpiredBacklinkAutonomyTasks(client, input),
    lifecycle: {
      getRun: (input) => getAutomationRunById(client, input),
      listTasks: (input) => listAutomationTasksForRun(client, input),
      startRun: (input) => startAutomationRun(client, input),
      completeRun: (input) => completeAutomationRun(client, input),
      failRun: (input) => failAutomationRun(client, input),
    },
    resumeContactSelections: async (input) => {
      if (!isBacklinkContactSelectionResumeEnabled()) return { decisionsScanned: 0, resumedRuns: [], results: [] };
      return runBacklinkContactSelectionResumeTick(
        {
          listWorkspaceControls: (limit) => listAutomationWorkspaceControlsForBacklinkAutonomy(client, limit),
          listDecisions: (workspaceId, limit) => listContactSelectedDecisionsForResume(client, workspaceId, limit),
          getResolutionTask: (workspaceId, runId, taskId) => getAutomationTaskByIdInRun(client, { workspaceId, runId, taskId }),
          createOrGetRun: (runInput) => createOrGetAutomationRun(client, runInput),
          createOrGetTask: (taskInput) => createOrGetAutomationTask(client, taskInput),
          getRun: (workspaceId, runId) => getAutomationRunById(client, { workspaceId, runId }),
        },
        {
          workspaceLimit: BACKLINK_CONTACT_SELECTION_RESUME_WORKSPACE_LIMIT,
          decisionLimitPerWorkspace: BACKLINK_CONTACT_SELECTION_RESUME_DECISION_LIMIT,
          scheduledAt: input.scheduledAt,
        },
      );
    },
    // Composed only when a flag is on: with both absent the tick, its result and its connections are the historical ones.
    ...(isBacklinkAutoContactSelectionEnabled() || isBacklinkAutoContactContinuationEnabled()
      ? { autoSelectContacts: (stepInput: { scheduledAt: string }) => runBacklinkAutoContactDurableStep({
          openDedicatedAccess: () => openProductionAutoContactAccess(client),
        }, stepInput) }
      : {}),
    applyPromotionsAuto: async () => {
      if (!isBacklinkPromotionAutoApplyEnabled()) return [];
      return runBacklinkPromotionAutoApplyTick(
        {
          listWorkspaces: (limit) => listAutomationWorkspaceControlsForBacklinkPromotionAutoApply(client, limit),
          listCompletedPromotionPreviewTasks: (workspaceId, limit) => listCompletedBacklinkPromotionPreviewTasks(client, workspaceId, limit),
          applyProposal: (proposalInput) => applyBacklinkPromotionProposalAuto(client, proposalInput),
        },
        {
          workspaceLimit: BACKLINK_PROMOTION_AUTO_APPLY_WORKSPACE_LIMIT,
          taskLimitPerWorkspace: BACKLINK_PROMOTION_AUTO_APPLY_TASK_LIMIT_PER_WORKSPACE,
        },
      );
    },
  } as BacklinkAutonomyProductionDependencies;
}

/**
 * Deliberately separate adapter for the manually invoked, one-shot iGMS pilot.
 * It does not expose scheduler or reclaim capabilities and it hard-disables paid verification.
 */
export function createBacklinkAutonomyIgmsPilotProductionDependencies(): BacklinkAutonomyIgmsPilotDependencies {
  const client = createSupabaseAdminClient();
  const general = createBacklinkAutonomyProductionDependencies();
  return {
    getWorkspaceControl: (workspaceId) => getAutomationWorkspaceControl(client, workspaceId),
    getDomain: async (workspaceId, domainId) => { const row = await getBacklinkDomainById(client, workspaceId, domainId); return { id: row.id, workspaceId: row.workspace_id, hostname: row.hostname, archivedAt: row.archived_at }; },
    getOpportunity: async (workspaceId, opportunityId) => { const row = await getBacklinkOpportunityById(client, workspaceId, opportunityId); return { id: row.id, workspaceId: row.workspace_id, domainId: row.domain_id, archivedAt: row.archived_at }; },
    createOrGetTask: (input) => createOrGetAutomationTask(client, input),
    createOrGetRun: (input) => createOrGetAutomationRun(client, input),
    loadPromotion: async (promotionApplicationId) => {
      const { data: application, error } = await client.from("backlink_promotion_applications")
        .select("id, workspace_id, run_id, promotion_task_id, domain_id, opportunity_id, promoted_by")
        .eq("id", promotionApplicationId).maybeSingle();
      if (error != null || application == null) return null;
      try {
        const [task, domain, opportunity] = await Promise.all([
          getAutomationTaskByIdInRun(client, { workspaceId: application.workspace_id, runId: application.run_id, taskId: application.promotion_task_id }),
          getBacklinkDomainById(client, application.workspace_id, application.domain_id),
          getBacklinkOpportunityById(client, application.workspace_id, application.opportunity_id),
        ]);
        if (task?.taskKind !== "backlinks.promotion.preview" || task.status !== "completed") return null;
        return { applicationId: application.id, workspaceId: application.workspace_id, runId: application.run_id, promotionTaskId: application.promotion_task_id, promotionTaskKind: "backlinks.promotion.preview" as const, promotionTaskStatus: "completed" as const, domainId: application.domain_id, opportunityId: application.opportunity_id, actorUserId: application.promoted_by, applied: true as const, domain: { id: domain.id, workspaceId: domain.workspace_id, hostname: domain.hostname, archivedAt: domain.archived_at }, opportunity: { id: opportunity.id, workspaceId: opportunity.workspace_id, domainId: opportunity.domain_id, archivedAt: opportunity.archived_at } };
      } catch { return null; }
    },
    runWorker: (input) => runOneBacklinkAutonomyWorkerTask({
      ...general.workerDependencies,
      // The pilot can never authorize paid mailbox verification, independently of env state.
      runtimeConfig: () => ({ autonomyEnabled: true, paidMailboxVerificationAuthorized: false }),
    }, input),
  };
}
