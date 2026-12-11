import type { CreateAutomationRunInput, CreateAutomationTaskInput } from "./types";
import { buildContactValidationTask } from "./backlink-autonomy-foundation";
import type { BacklinkPromotionResolutionControl } from "./backlink-promotion-resolution-entry";
import { isBacklinkAutoContactSelectionEnabled } from "./backlink-auto-contact-selection-config";

/**
 * Automatic contact selection for a completed contact resolution with several candidates (the sources the master
 * orchestrator stops at CONTACT_SELECTION_REQUIRED). This module never scores or picks a contact: PostgreSQL does.
 *
 * Every database port is bound by the composition to a DEDICATED PostgreSQL login:
 *  - evaluate                     -> norixo_contact_selection_evaluator (evaluate_backlink_contact_selection)
 *  - record, listCandidates, recordAttempt, listDecisionsForResume,
 *    beginResume, completeResume,
 *    recordResumeError            -> norixo_auto_contact_selection_writer (record_authoritative_backlink_auto_contact_decision, ...)
 *  - createOrGetRun/createOrGetTask/listWorkspaceControls -> the existing automation repositories (same path as the human resume).
 * Off unless BACKLINK_AUTO_CONTACT_SELECTION_ENABLED is exactly "true".
 */

export const AUTO_CONTACT_SELECTION_RUN_KIND = "backlinks.autonomy";

export function autoContactSelectionIdempotencyKey(sourceResolutionTaskId: string): string {
  return `auto-contact-selection:${sourceResolutionTaskId}:v1`;
}

export function autoContactSelectionResumeRunKey(decisionId: string): string {
  return `backlinks-autonomy:auto-contact-selection-resume:${decisionId}`;
}

export type AutoContactWriterDisposition =
  | "created" | "replayed" | "IDEMPOTENCY_CONFLICT" | "SOURCE_ALREADY_DECIDED" | "PRECONDITION_FAILED" | "NOT_SELECTED" | "LOCK_TIMEOUT" | "RETRY_LATER";
export type AutoContactOutcome = "AUTO_SELECTED" | "DEFERRED" | "BLOCKED";

export type AutoContactWriterResult = {
  decisionId: string | null;
  disposition: AutoContactWriterDisposition;
  outcome: AutoContactOutcome | null;
  snapshotDigest: string | null;
  reasonCodes: readonly string[];
};

export type AutoContactAttemptRecord = {
  state: "decided" | "retry_scheduled" | "blocked";
  nextAttemptAt: string | null;
  attemptCount: number;
  effectiveDecisionKind: "human" | "automatic" | null;
  effectiveDecisionId: string | null;
};

/**
 * Server-side resume lifecycle (ORCHESTRATOR-02): begin re-validates and classifies; only READY may build the chain.
 * RESUMED carries the chain already proven in the database. Terminal: RESUMED, REFUSED, ALTERNATIVE_REQUIRED.
 */
export type AutoContactResumeBegin =
  | { status: "READY"; sourceAutonomyRunId: string; sourceResolutionTaskId: string; promotionApplicationId: string; domainId: string; opportunityId: string; selectedContactId: string }
  | { status: "RESUMED"; resumeRunId: string; resumeTaskId: string }
  | { status: "IN_PROGRESS" | "NOT_DUE" | "RETRY_SCHEDULED" | "REFUSED" | "ALTERNATIVE_REQUIRED" | "NOT_FOUND"; reasonCodes: readonly string[]; nextAttemptAt: string | null };

export type AutoContactSelectionPorts = {
  listWorkspaceControls: (limit: number) => Promise<readonly (BacklinkPromotionResolutionControl & { workspaceId: string })[]>;
  listCandidates: (workspaceId: string, limit: number) => Promise<readonly { sourceResolutionTaskId: string; sourceAutonomyRunId: string }[]>;
  evaluate: (workspaceId: string, sourceResolutionTaskId: string) => Promise<{ outcome: string; snapshotDigest: string | null }>;
  record: (workspaceId: string, sourceResolutionTaskId: string, idempotencyKey: string, expectedSnapshotDigest: string | null) => Promise<AutoContactWriterResult>;
  recordAttempt: (workspaceId: string, sourceResolutionTaskId: string, result: AutoContactWriterResult) => Promise<AutoContactAttemptRecord>;
  listDecisionsForResume: (workspaceId: string, limit: number) => Promise<readonly string[]>;
  beginResume: (workspaceId: string, decisionId: string) => Promise<AutoContactResumeBegin>;
  completeResume: (workspaceId: string, decisionId: string, runId: string, taskId: string) => Promise<{ status: "RESUMED"; runId: string; taskId: string }>;
  recordResumeError: (workspaceId: string, decisionId: string) => Promise<{ state: string; nextAttemptAt: string | null }>;
  createOrGetRun: (input: CreateAutomationRunInput) => Promise<{ kind: "created" | "existing"; run: { id: string } }>;
  createOrGetTask: (input: CreateAutomationTaskInput) => Promise<{ kind: "created" | "existing"; task: { id: string } }>;
};

export type AutoContactResumeResult = {
  decisionId: string;
  outcome: "disabled" | "in_progress" | "not_due" | "retry_scheduled" | "refused" | "alternative_required" | "resumed" | "run_created" | "run_existing" | "error";
  reasonCodes: readonly string[];
  runId: string | null;
  taskId: string | null;
  /** Only on "error": the idempotent chain was fully built but its completion was not proven (F2). Never a completed resume. */
  unprovenChain?: { runId: string; taskId: string };
};

/**
 * Per-tick action ledger shared by every lane (OD-4). One slot is reserved BEFORE the call that can produce a durable
 * effect and is never released: not on failure, not on an uncertain COMMIT. Replays and reports for the same token or
 * source are attached to the initial action and reserve nothing. Reads are bounded separately and never reserve.
 */
export type AutoContactActionLane = "selection" | "preparation" | "execution";
export type AutoContactActionLedger = {
  reserve: (workspaceId: string, lane: AutoContactActionLane) => boolean;
  remaining: (workspaceId: string) => number;
  remainingTotal: () => number;
  snapshot: () => { used: number; byLane: Readonly<Record<AutoContactActionLane, number>>; denied: number };
};

export const AUTO_CONTACT_ACTIONS_PER_WORKSPACE = 5;
export const AUTO_CONTACT_ACTIONS_TOTAL = 10;
export const AUTO_CONTACT_RESUME_LIST_LIMIT = 25;
export const AUTO_CONTACT_RESUME_BEGIN_TARGET = 5;

export function createAutoContactActionLedger(limits: { perWorkspace?: number; total?: number } = {}): AutoContactActionLedger {
  const perWorkspace = Math.max(0, Math.floor(limits.perWorkspace ?? AUTO_CONTACT_ACTIONS_PER_WORKSPACE));
  const total = Math.max(0, Math.floor(limits.total ?? AUTO_CONTACT_ACTIONS_TOTAL));
  const used = new Map<string, number>();
  const byLane: Record<AutoContactActionLane, number> = { selection: 0, preparation: 0, execution: 0 };
  let spent = 0;
  let denied = 0;
  const remaining = (workspaceId: string) => Math.max(0, Math.min(perWorkspace - (used.get(workspaceId) ?? 0), total - spent));
  return {
    reserve: (workspaceId, lane) => {
      if (remaining(workspaceId) <= 0) { denied++; return false; }
      used.set(workspaceId, (used.get(workspaceId) ?? 0) + 1);
      byLane[lane]++;
      spent++;
      return true;
    },
    remaining,
    remainingTotal: () => Math.max(0, total - spent),
    snapshot: () => ({ used: spent, byLane: { ...byLane }, denied }),
  };
}

function controlStop(control: BacklinkPromotionResolutionControl): string | null {
  if (control.backlinksEnabled !== true) return "BACKLINKS_DISABLED";
  if (control.disabledReason != null) return "AUTOMATION_DISABLED_REASON";
  if (control.backlinkAutonomyEnabled !== true) return "BACKLINK_AUTONOMY_DISABLED";
  return null;
}

const RESUME_STOPS = {
  IN_PROGRESS: "in_progress", NOT_DUE: "not_due", RETRY_SCHEDULED: "retry_scheduled", REFUSED: "refused",
  ALTERNATIVE_REQUIRED: "alternative_required", NOT_FOUND: "refused",
} as const;

/**
 * Bridges ONE persisted AUTO_SELECTED decision into a sibling dry-run autonomy run with one contact-validation task.
 * 1. beginResume: PostgreSQL re-validates on the current facts, classifies any refusal and takes a 5-minute in-flight lease;
 * 2. createOrGetRun / createOrGetTask: idempotent (run keyed by the decision id, task by run/opportunity/contact);
 * 3. completeResume: PostgreSQL verifies the chain before marking the resume done.
 * An interruption anywhere leaves a non-terminal state that a later tick replays to the SAME run and task.
 * No human is attributed: requestedBy stays null.
 */
export async function resumeAutoContactDecision(
  ports: Pick<AutoContactSelectionPorts, "beginResume" | "completeResume" | "recordResumeError" | "createOrGetRun" | "createOrGetTask">,
  input: { workspaceId: string; decisionId: string; control: BacklinkPromotionResolutionControl; scheduledAt: string },
): Promise<AutoContactResumeResult> {
  const stop = controlStop(input.control);
  if (stop != null) return { decisionId: input.decisionId, outcome: "disabled", reasonCodes: [stop], runId: null, taskId: null };
  const begun = await ports.beginResume(input.workspaceId, input.decisionId);
  if (begun.status === "RESUMED") return { decisionId: input.decisionId, outcome: "resumed", reasonCodes: [], runId: begun.resumeRunId, taskId: begun.resumeTaskId };
  if (begun.status !== "READY") return { decisionId: input.decisionId, outcome: RESUME_STOPS[begun.status], reasonCodes: begun.reasonCodes, runId: null, taskId: null };

  let built: { runId: string; taskId: string } | null = null;
  try {
    const run = await ports.createOrGetRun({
      workspaceId: input.workspaceId,
      system: "backlinks",
      runKind: AUTO_CONTACT_SELECTION_RUN_KIND,
      idempotencyKey: autoContactSelectionResumeRunKey(input.decisionId),
      mode: "dry_run",
      triggerSource: "internal",
      requestedBy: null,
      scheduledAt: input.scheduledAt,
      input: {
        version: 1,
        sourceAutonomyRunId: begun.sourceAutonomyRunId,
        sourceResolutionTaskId: begun.sourceResolutionTaskId,
        autoContactDecisionId: input.decisionId,
        promotionApplicationId: begun.promotionApplicationId,
        domainId: begun.domainId,
        opportunityId: begun.opportunityId,
      },
    });
    const task = await ports.createOrGetTask(buildContactValidationTask({
      workspaceId: input.workspaceId,
      runId: run.run.id,
      dependsOnTaskId: null,
      domainId: begun.domainId,
      opportunityId: begun.opportunityId,
      contactId: begun.selectedContactId,
      scheduledAt: input.scheduledAt,
    }));
    built = { runId: run.run.id, taskId: task.task.id };
    await ports.completeResume(input.workspaceId, input.decisionId, run.run.id, task.task.id);
    return { decisionId: input.decisionId, outcome: run.kind === "created" ? "run_created" : "run_existing", reasonCodes: [], runId: run.run.id, taskId: task.task.id };
  } catch {
    // temporary: scheduled with the progressive delay; if even this report fails, the in-flight lease expires and a later tick replays
    try { await ports.recordResumeError(input.workspaceId, input.decisionId); } catch { /* lease fallback */ }
    return { decisionId: input.decisionId, outcome: "error", reasonCodes: ["RESUME_CHAIN_ERROR"], runId: null, taskId: null, ...(built == null ? {} : { unprovenChain: built }) };
  }
}

export type AutoContactSelectionResult = {
  workspaceId: string;
  sourceResolutionTaskId: string;
  disposition: AutoContactWriterDisposition | "error";
  outcome: AutoContactOutcome | null;
  decisionId: string | null;
  attempt: AutoContactAttemptRecord | null;
  reasonCodes: readonly string[];
};

/** One source: PostgreSQL proposal (evaluator login), then the authoritative write (writer login), then the server-side schedule. */
export async function selectContactAutomatically(
  ports: Pick<AutoContactSelectionPorts, "evaluate" | "record" | "recordAttempt">,
  input: { workspaceId: string; sourceResolutionTaskId: string },
): Promise<AutoContactSelectionResult> {
  const proposal = await ports.evaluate(input.workspaceId, input.sourceResolutionTaskId);
  const written = await ports.record(input.workspaceId, input.sourceResolutionTaskId, autoContactSelectionIdempotencyKey(input.sourceResolutionTaskId), proposal.snapshotDigest);
  const attempt = await ports.recordAttempt(input.workspaceId, input.sourceResolutionTaskId, written);
  return {
    workspaceId: input.workspaceId,
    sourceResolutionTaskId: input.sourceResolutionTaskId,
    disposition: written.disposition,
    outcome: written.outcome,
    decisionId: written.decisionId ?? (attempt.effectiveDecisionKind === "automatic" ? attempt.effectiveDecisionId : null),
    attempt,
    reasonCodes: written.reasonCodes,
  };
}

export const AUTO_CONTACT_SELECTION_PORT_ERROR = "AUTO_CONTACT_SELECTION_PORT_ERROR";
/** F3: a source whose evaluation or write failed is rescheduled by the SERVER (existing RPC), never left at the head of the list. */
const PORT_ERROR_ATTEMPT: AutoContactWriterResult = {
  decisionId: null, disposition: "RETRY_LATER", outcome: null, snapshotDigest: null, reasonCodes: [AUTO_CONTACT_SELECTION_PORT_ERROR],
};

export const AUTO_CONTACT_TECHNICAL_DEFERRAL_CODES = ["CANONICAL_READ_FAILED", "CANONICAL_SNAPSHOT_INVALID"] as const;

export type AutoContactSelectionCounters = {
  workspacesExamined: number;
  selectionAttempts: number;
  selectionsByDisposition: Record<string, number>;
  selectionErrors: number;
  /** Subset of the deferrals that are NOT a business answer: the canonical facts could not be read or were malformed. */
  technicalDeferrals: Record<"total" | (typeof AUTO_CONTACT_TECHNICAL_DEFERRAL_CODES)[number], number>;
  attemptReportErrors: number;
  listErrors: number;
  budgetDenied: number;
  deadlineReached: boolean;
  resumesListed: number;
  resumeBegins: number;
  resumesByOutcome: Record<string, number>;
  resumeErrors: number;
  resumeLimitReached: boolean;
};

export function emptyAutoContactSelectionCounters(): AutoContactSelectionCounters {
  return {
    workspacesExamined: 0, selectionAttempts: 0, selectionsByDisposition: {}, selectionErrors: 0, attemptReportErrors: 0, listErrors: 0,
    technicalDeferrals: { total: 0, CANONICAL_READ_FAILED: 0, CANONICAL_SNAPSHOT_INVALID: 0 },
    budgetDenied: 0, deadlineReached: false, resumesListed: 0, resumeBegins: 0, resumesByOutcome: {}, resumeErrors: 0, resumeLimitReached: false,
  };
}

const bump = (counts: Record<string, number>, key: string) => { counts[key] = (counts[key] ?? 0) + 1; };

export type AutoContactSelectionTickResult = {
  disabled: boolean;
  selections: readonly AutoContactSelectionResult[];
  resumes: readonly AutoContactResumeResult[];
  resumedRuns: readonly { workspaceId: string; runId: string }[];
  counters: AutoContactSelectionCounters;
};

export const AUTO_CONTACT_SELECTION_WORKSPACE_LIMIT = 5;
export const AUTO_CONTACT_SELECTION_CANDIDATE_LIMIT = 5;

type Control = BacklinkPromotionResolutionControl & { workspaceId: string };

/**
 * ORCHESTRATOR-01 for ONE workspace. Never throws: every source is isolated (a failing source is rescheduled by the
 * server), a list failure is counted, and the shared ledger is charged before each attempt, whatever its outcome.
 */
export async function runAutoContactSelectionStep(
  ports: Pick<AutoContactSelectionPorts, "listCandidates" | "evaluate" | "record" | "recordAttempt">,
  input: { control: Control; candidateLimit?: number; ledger?: AutoContactActionLedger; mayStart?: () => boolean; counters: AutoContactSelectionCounters },
): Promise<AutoContactSelectionResult[]> {
  const out: AutoContactSelectionResult[] = [];
  const { control, counters, ledger } = input;
  if (controlStop(control) != null) return out;
  const limit = Math.min(input.candidateLimit ?? AUTO_CONTACT_SELECTION_CANDIDATE_LIMIT, ledger?.remaining(control.workspaceId) ?? Infinity);
  if (!(limit > 0)) return out;
  let candidates: readonly { sourceResolutionTaskId: string }[] = [];
  try { candidates = await ports.listCandidates(control.workspaceId, limit); } catch { counters.listErrors++; return out; }
  for (const candidate of candidates.slice(0, limit)) {
    if (input.mayStart != null && !input.mayStart()) { counters.deadlineReached = true; break; }
    if (ledger != null && !ledger.reserve(control.workspaceId, "selection")) { counters.budgetDenied++; break; }
    counters.selectionAttempts++;
    try {
      const result = await selectContactAutomatically(ports, { workspaceId: control.workspaceId, sourceResolutionTaskId: candidate.sourceResolutionTaskId });
      bump(counters.selectionsByDisposition, result.disposition);
      const technical = AUTO_CONTACT_TECHNICAL_DEFERRAL_CODES.filter((code) => result.reasonCodes.includes(code));
      for (const code of technical) counters.technicalDeferrals[code]++;
      if (technical.length > 0) counters.technicalDeferrals.total++;
      out.push(result);
    } catch {
      counters.selectionErrors++;
      let attempt: AutoContactAttemptRecord | null = null;
      try { attempt = await ports.recordAttempt(control.workspaceId, candidate.sourceResolutionTaskId, PORT_ERROR_ATTEMPT); } catch { counters.attemptReportErrors++; }
      out.push({ workspaceId: control.workspaceId, sourceResolutionTaskId: candidate.sourceResolutionTaskId, disposition: "error", outcome: null, decisionId: null, attempt, reasonCodes: [AUTO_CONTACT_SELECTION_PORT_ERROR] });
    }
  }
  return out;
}

/**
 * ORCHESTRATOR-02 for ONE workspace. Lists up to `listLimit` due decisions and aims at `beginTarget` begins that did not
 * fail, so a failing decision at the head of the queue is skipped, not fatal (F5). Never throws; runs whose chain exists
 * are pushed to `runs` as soon as they are known, so nothing acquired is lost to a later failure (F2).
 */
export async function runAutoContactResumeStep(
  ports: Pick<AutoContactSelectionPorts, "listDecisionsForResume" | "beginResume" | "completeResume" | "recordResumeError" | "createOrGetRun" | "createOrGetTask">,
  input: {
    control: Control; scheduledAt: string; listLimit?: number; beginTarget?: number;
    mayStart?: () => boolean; counters: AutoContactSelectionCounters; runs: { workspaceId: string; runId: string }[];
  },
): Promise<AutoContactResumeResult[]> {
  const out: AutoContactResumeResult[] = [];
  const { control, counters } = input;
  if (controlStop(control) != null) return out;
  const listLimit = input.listLimit ?? AUTO_CONTACT_RESUME_LIST_LIMIT;
  const target = input.beginTarget ?? AUTO_CONTACT_RESUME_BEGIN_TARGET;
  let decisions: readonly string[] = [];
  try { decisions = await ports.listDecisionsForResume(control.workspaceId, listLimit); } catch { counters.listErrors++; return out; }
  counters.resumesListed += decisions.length;
  let begun = 0;
  for (const decisionId of decisions.slice(0, listLimit)) {
    if (begun >= target) { counters.resumeLimitReached = true; break; }
    if (input.mayStart != null && !input.mayStart()) { counters.deadlineReached = true; break; }
    let resumed: AutoContactResumeResult;
    try {
      resumed = await resumeAutoContactDecision(ports, { workspaceId: control.workspaceId, decisionId, control, scheduledAt: input.scheduledAt });
    } catch {
      resumed = { decisionId, outcome: "error", reasonCodes: ["AUTO_CONTACT_RESUME_PORT_ERROR"], runId: null, taskId: null };
    }
    bump(counters.resumesByOutcome, resumed.outcome);
    if (resumed.outcome === "error") counters.resumeErrors++; else begun++;
    out.push(resumed);
    const runId = resumed.runId ?? resumed.unprovenChain?.runId ?? null;
    // "resumed" = the server proved the chain earlier (it is never listed again): a worker still has to see its run
    if (runId != null && (resumed.outcome === "run_created" || resumed.outcome === "run_existing" || resumed.outcome === "resumed" || resumed.outcome === "error")) {
      input.runs.push({ workspaceId: control.workspaceId, runId });
    }
  }
  return out;
}

/**
 * Legacy single-sweep entry (kept for the existing harnesses and any caller without a composition). Bounded: at most
 * `candidateLimitPerWorkspace` selections per workspace; the ledger is optional and, when given, is the shared ceiling.
 */
export async function runBacklinkAutoContactSelectionTick(
  ports: AutoContactSelectionPorts,
  input: { scheduledAt: string; workspaceLimit?: number; candidateLimitPerWorkspace?: number; ledger?: AutoContactActionLedger; env?: Readonly<Record<string, string | undefined>> },
): Promise<AutoContactSelectionTickResult> {
  const counters = emptyAutoContactSelectionCounters();
  if (!isBacklinkAutoContactSelectionEnabled(input.env)) return { disabled: true, selections: [], resumes: [], resumedRuns: [], counters };
  const selections: AutoContactSelectionResult[] = [];
  const resumes: AutoContactResumeResult[] = [];
  const resumedRuns: { workspaceId: string; runId: string }[] = [];
  let controls: Control[] = [];
  try {
    controls = (await ports.listWorkspaceControls(input.workspaceLimit ?? AUTO_CONTACT_SELECTION_WORKSPACE_LIMIT))
      .slice().sort((a, b) => a.workspaceId.localeCompare(b.workspaceId));
  } catch { counters.listErrors++; }
  for (const control of controls) {
    counters.workspacesExamined++;
    selections.push(...await runAutoContactSelectionStep(ports, { control, candidateLimit: input.candidateLimitPerWorkspace, ledger: input.ledger, counters }));
    resumes.push(...await runAutoContactResumeStep(ports, { control, scheduledAt: input.scheduledAt, counters, runs: resumedRuns }));
  }
  return { disabled: false, selections, resumes, resumedRuns, counters };
}
