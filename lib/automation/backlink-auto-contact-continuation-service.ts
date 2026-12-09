import { createHash } from "node:crypto";
import { AutoContactPostgresError } from "./backlink-auto-contact-postgres";
import type { BacklinkPromotionResolutionControl } from "./backlink-promotion-resolution-entry";
import { isBacklinkAutoContactContinuationEnabled } from "./backlink-auto-contact-selection-config";

/**
 * Automatic contact CONTINUATION (AUTO-CONTACT-ALT-01-C-02-B-03): after an undeliverable selection, PostgreSQL excludes
 * the address, re-evaluates and writes a successor decision. This module only chains the existing RPCs. It holds no
 * eligibility, score, threshold or business delay: every disposition, schedule and counter comes from SQL.
 *
 * Every port call is ONE committed transaction (dedicated writer login). Protocol, per decision:
 *   begin_preparation -> COMMIT -> prepare(token) -> COMMIT ; begin_attempt -> COMMIT -> writer(token) -> COMMIT.
 * - confirmed failure (nothing committed): report the failure with the SAME token;
 * - uncertain outcome (COMMIT or reply lost): replay the SAME call with the SAME token once (results are immutable per
 *   token), then report with it. An uncertain outcome is never treated as a rollback;
 * - lost acquisition (the begin reply): no token is known; none is guessed or reused from the unproven call. The server
 *   lease is the only recovery.
 * Nothing is remembered between ticks: durability beyond the SQL tokens needs the additive migration of C-02-B-05.
 *
 * Off unless BACKLINK_AUTO_CONTACT_CONTINUATION_ENABLED is exactly "true": then no port is called at all.
 * Successors are resumed by the existing ORCHESTRATOR-02 lane, not here. Operator notes are never written here.
 */

export const AUTO_CONTACT_DISCOVERY_DISPOSITIONS = [
  "ELIGIBLE", "DECISION_NOT_FOUND", "ALREADY_CONTINUED", "HUMAN_DECISION_EXISTS", "TRIGGER_NOT_ELIGIBLE", "DECISION_ADDRESS_UNPROVEN",
  "UNDELIVERABLE_PROOF_MISSING", "OUTREACH_EXISTS", "CHAIN_LIMIT_REACHED", "CONTACT_SELECTION_CONTEXT_INVALID",
] as const;
export const AUTO_CONTACT_PREPARATION_BEGIN_DISPOSITIONS = [
  "READY", "IN_PROGRESS", "EXPIRED", "ADMISSIBILITY_UNPROVEN", "ALREADY_PREPARED", "TERMINAL", "NOT_DUE", "SUSPENDED", "NOT_ELIGIBLE", "NOT_FOUND",
] as const;
export const AUTO_CONTACT_PREPARATION_DISPOSITIONS = [
  "created", "replayed", "TERMINAL", "NOT_FOUND", "NOT_ELIGIBLE", "WORKSPACE_AUTONOMY_DISABLED", "RETRY_LATER", "ADMISSIBILITY_UNPROVEN",
] as const;
export const AUTO_CONTACT_ATTEMPT_BEGIN_DISPOSITIONS = ["READY", "IN_PROGRESS", "EXPIRED", "TERMINAL", "SUSPENDED", "NOT_DUE"] as const;
export const AUTO_CONTACT_EXECUTION_DISPOSITIONS = [
  "created", "replayed", "NOT_SELECTED", "TERMINAL", "NOT_DUE", "NOT_PREPARED", "NOT_FOUND", "LOCK_TIMEOUT", "RETRY_LATER", "WORKSPACE_AUTONOMY_DISABLED",
] as const;
export const AUTO_CONTACT_CONTINUATION_STATES = ["pending", "retry_scheduled", "deferred", "continued", "blocked", "supervision_required"] as const;
export const AUTO_CONTACT_NOTICE_CATEGORIES = ["protected_stop", "contact_limit", "business_limit", "technical_limit", "repairable", "no_candidate", "definitive_stop"] as const;

export type AutoContactContinuationState = (typeof AUTO_CONTACT_CONTINUATION_STATES)[number];
export type AutoContactDiscovery = { decisionId: string; disposition: (typeof AUTO_CONTACT_DISCOVERY_DISPOSITIONS)[number] };
export type AutoContactContinuationCandidate = {
  predecessorDecisionId: string; sourceResolutionTaskId: string; opportunityId: string; chainDepth: number; state: AutoContactContinuationState;
};
export type AutoContactPreparationBegin = {
  disposition: (typeof AUTO_CONTACT_PREPARATION_BEGIN_DISPOSITIONS)[number]; attemptId: string | null; nextAttemptAt: string | null; reasonCodes: readonly string[];
};
export type AutoContactPreparation = {
  disposition: (typeof AUTO_CONTACT_PREPARATION_DISPOSITIONS)[number]; state: AutoContactContinuationState | null;
  reasonCodes: readonly string[]; exclusionId: string | null; nextAttemptAt: string | null;
};
export type AutoContactPreparationReport = { state: AutoContactContinuationState | null; reasonCodes: readonly string[]; nextAttemptAt: string | null };
export type AutoContactAttemptBegin = {
  disposition: (typeof AUTO_CONTACT_ATTEMPT_BEGIN_DISPOSITIONS)[number]; attemptId: string | null; nextAttemptAt: string | null;
};
export type AutoContactExecution = {
  disposition: (typeof AUTO_CONTACT_EXECUTION_DISPOSITIONS)[number]; state: AutoContactContinuationState | null; successorDecisionId: string | null;
  outcome: "AUTO_SELECTED" | "DEFERRED" | "BLOCKED" | null; reasonCodes: readonly string[]; nextAttemptAt: string | null;
  deferredRetryCount: number | null; predecessorChainDepth: number | null;
};
export type AutoContactExecutionReport = { state: AutoContactContinuationState | null; nextAttemptAt: string | null };
export type AutoContactStopNotice = {
  noticeId: string; decisionId: string; category: (typeof AUTO_CONTACT_NOTICE_CATEGORIES)[number]; reason: string;
  firstDetectedAt: string; state: AutoContactContinuationState | null;
};

/** The only ports the service can call. Compatibility supervision page and operator notes are deliberately absent. */
export type AutoContactContinuationPorts = {
  listWorkspaceControls: (limit: number) => Promise<readonly (BacklinkPromotionResolutionControl & { workspaceId: string })[]>;
  discover: (workspaceId: string, limit: number) => Promise<readonly AutoContactDiscovery[]>;
  listContinuationCandidates: (workspaceId: string, limit: number) => Promise<readonly AutoContactContinuationCandidate[]>;
  beginPreparation: (workspaceId: string, decisionId: string) => Promise<AutoContactPreparationBegin>;
  prepare: (workspaceId: string, decisionId: string, attemptId: string) => Promise<AutoContactPreparation>;
  reportPreparationError: (workspaceId: string, decisionId: string, attemptId: string) => Promise<AutoContactPreparationReport>;
  beginAttempt: (workspaceId: string, decisionId: string) => Promise<AutoContactAttemptBegin>;
  execute: (workspaceId: string, decisionId: string, attemptId: string) => Promise<AutoContactExecution>;
  reportExecutionError: (workspaceId: string, decisionId: string, attemptId: string) => Promise<AutoContactExecutionReport>;
  listStops: (workspaceId: string, limit: number, afterNoticeId: string) => Promise<readonly AutoContactStopNotice[]>;
};

/** Proposed per-tick values of C-02-B-01 ARCHITECTURE §5. OD-4: the definitive values are confirmed before C-02-B-04. */
export const AUTO_CONTACT_CONTINUATION_DEFAULT_BUDGETS = {
  workspaces: 5,
  actionsPerWorkspace: 5,
  actionsTotal: 10,
  discoveryLimit: 25,
  preparationBeginsPerWorkspace: 10,
} as const;
export type AutoContactContinuationBudgets = { -readonly [K in keyof typeof AUTO_CONTACT_CONTINUATION_DEFAULT_BUDGETS]: number };

/** Local safety limits, not configurable. */
export const AUTO_CONTACT_CONTINUATION_WORKSPACE_SCAN = 100;
export const AUTO_CONTACT_CONTINUATION_CANDIDATE_LIST = 25;
export const AUTO_CONTACT_CONTINUATION_REPORTS_PER_TOKEN = 3;
export const AUTO_CONTACT_CONTINUATION_UNPROVEN_EXTRA_REPORTS = 2;
export const AUTO_CONTACT_CONTINUATION_REPORT_WAIT_MS = 200;
export const AUTO_CONTACT_CONTINUATION_CONTENTION_BREAKER = 2;
export const AUTO_CONTACT_CONTINUATION_SUPERVISION_PAGES = 5;
export const AUTO_CONTACT_CONTINUATION_SUPERVISION_PAGE_SIZE = 100;

const UNPROVEN = "PREPARATION_ADMISSIBILITY_UNPROVEN";
const TOKEN_UNKNOWN = new Set(["CONTINUATION_ATTEMPT_NOT_FOUND", "CONTINUATION_PREPARATION_ATTEMPT_NOT_FOUND"]);
const UNREACHABLE = new Set(["AUTO_CONTACT_PG_CONNECTION_FAILED", "AUTO_CONTACT_PG_IDENTITY_MISMATCH", "AUTO_CONTACT_PG_CLOSED", "AUTO_CONTACT_PG_INVALID_OPTIONS"]);

type Counts = Record<string, number>;
/** Aggregates only: no decision identifier, token, address or message. */
export type AutoContactContinuationTickResult = {
  disabled: boolean;
  /** The step stopped early: the workspace list or the dedicated login was unavailable. */
  aborted: boolean;
  workspacesScanned: number;
  workspacesFailed: number;
  discovered: Counts;
  preparationBegins: Counts;
  preparations: Counts;
  executionBegins: Counts;
  executions: Counts;
  actionsUsed: number;
  successorsCreated: number;
  uncertainOutcomes: number;
  replays: number;
  reports: number;
  reportErrors: number;
  leaseFallbacks: number;
  acquisitionsUnknown: number;
  preTokenErrors: number;
  tokenAnomalies: number;
  admissibilityUnproven: number;
  circuitBreakerTrips: number;
  deadlineReached: boolean;
  notices: Counts;
  noticesResolved: number;
  supervisionErrors: number;
  supervisionTruncated: boolean;
  errorCodes: Counts;
};

export type AutoContactContinuationTickInput = {
  scheduledAt: string;
  env?: Readonly<Record<string, string | undefined>>;
  budgets?: Partial<AutoContactContinuationBudgets>;
  /** No new token and no discovery at or after this instant (epoch milliseconds). */
  deadlineAtMs?: number;
  now?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
};

function emptyResult(disabled: boolean): AutoContactContinuationTickResult {
  return {
    disabled, aborted: false, workspacesScanned: 0, workspacesFailed: 0,
    discovered: {}, preparationBegins: {}, preparations: {}, executionBegins: {}, executions: {},
    actionsUsed: 0, successorsCreated: 0, uncertainOutcomes: 0, replays: 0, reports: 0, reportErrors: 0, leaseFallbacks: 0,
    acquisitionsUnknown: 0, preTokenErrors: 0, tokenAnomalies: 0, admissibilityUnproven: 0, circuitBreakerTrips: 0,
    deadlineReached: false, notices: {}, noticesResolved: 0, supervisionErrors: 0, supervisionTruncated: false, errorCodes: {},
  };
}

function budgets(overrides: Partial<AutoContactContinuationBudgets> = {}): AutoContactContinuationBudgets {
  const merged: AutoContactContinuationBudgets = { ...AUTO_CONTACT_CONTINUATION_DEFAULT_BUDGETS, ...overrides };
  for (const key of Object.keys(merged) as (keyof AutoContactContinuationBudgets)[]) {
    // 100 is the SQL page bound; an unreadable value spends nothing
    merged[key] = Number.isInteger(merged[key]) ? Math.min(Math.max(merged[key], 0), 100) : 0;
  }
  return merged;
}

function enabled(control: BacklinkPromotionResolutionControl): boolean {
  return control.backlinksEnabled === true && control.disabledReason == null && control.backlinkAutonomyEnabled === true;
}

/**
 * The tick is stateless: the window start is derived from the scheduled minute. A hash avoids the resonance a plain
 * modulo has with a regular schedule; fairness is statistical, a durable cursor would need server state.
 */
export function autoContactContinuationWorkspaceWindow(workspaceIds: readonly string[], scheduledAt: string, size: number): readonly string[] {
  const sorted = [...workspaceIds].sort((a, b) => a.localeCompare(b));
  if (sorted.length <= size) return sorted;
  const minute = Math.floor(Date.parse(scheduledAt) / 60_000);
  const start = createHash("sha256").update(String(Number.isFinite(minute) ? minute : 0)).digest().readUInt32BE(0) % sorted.length;
  return Array.from({ length: size }, (_, index) => sorted[(start + index) % sorted.length]!);
}

const add = (counts: Counts, key: string) => { counts[key] = (counts[key] ?? 0) + 1; };

type Answer<T> =
  | { kind: "result"; value: T }
  | { kind: "reported"; value: { state: AutoContactContinuationState | null } }
  | { kind: "unproven" }
  | { kind: "lease" }
  | { kind: "anomaly" };

export async function runBacklinkAutoContactContinuationTick(
  ports: AutoContactContinuationPorts,
  input: AutoContactContinuationTickInput,
): Promise<AutoContactContinuationTickResult> {
  if (!isBacklinkAutoContactContinuationEnabled(input.env)) return emptyResult(true);
  const result = emptyResult(false);
  const limits = budgets(input.budgets);
  const now = input.now ?? Date.now;
  const sleep = input.sleep ?? ((milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds)));
  let contention = 0;

  const expired = () => {
    if (input.deadlineAtMs != null && now() >= input.deadlineAtMs) result.deadlineReached = true;
    return result.deadlineReached;
  };
  const tripped = () => result.circuitBreakerTrips > 0;
  const mayAcquire = () => !result.aborted && !tripped() && !expired();
  const contended = () => {
    contention++;
    if (contention === AUTO_CONTACT_CONTINUATION_CONTENTION_BREAKER) result.circuitBreakerTrips++;
  };

  /** Records a constant code only. */
  const note = (error: unknown) => {
    add(result.errorCodes, error instanceof AutoContactPostgresError ? error.databaseCode ?? error.code : "UNEXPECTED");
  };
  const uncertain = (error: unknown) => !(error instanceof AutoContactPostgresError) || error.commitOutcome === "unknown";
  const unknownToken = (error: unknown) => error instanceof AutoContactPostgresError && error.databaseCode != null && TOKEN_UNKNOWN.has(error.databaseCode);
  /** A failure before any token exists persists nothing server-side: one call, counted, never retried in this tick. */
  const preToken = (error: unknown, acquisition: boolean) => {
    note(error);
    if (acquisition && uncertain(error)) result.acquisitionsUnknown++;
    else result.preTokenErrors++;
    if (error instanceof AutoContactPostgresError && UNREACHABLE.has(error.code)) result.aborted = true;
  };

  /** Bounded reports with the SAME token. `unproven` answers charged nothing and left the token open. */
  async function report<T>(send: () => Promise<{ state: AutoContactContinuationState | null; reasonCodes?: readonly string[] }>, budget: number, alreadyUnproven: boolean): Promise<Answer<T>> {
    let unproven = alreadyUnproven;
    for (let attempt = 0; attempt < budget; attempt++) {
      if (attempt > 0 || alreadyUnproven) await sleep(AUTO_CONTACT_CONTINUATION_REPORT_WAIT_MS);
      result.reports++;
      try {
        const value = await send();
        if (!value.reasonCodes?.includes(UNPROVEN)) return { kind: "reported", value };
        unproven = true;
        result.admissibilityUnproven++;
      } catch (error) {
        note(error);
        result.reportErrors++;
        if (unknownToken(error)) { result.tokenAnomalies++; return { kind: "anomaly" }; }
      }
    }
    result.leaseFallbacks++;
    return { kind: unproven ? "unproven" : "lease" };
  }

  async function settle<T>(call: () => Promise<T>, send: () => Promise<{ state: AutoContactContinuationState | null; reasonCodes?: readonly string[] }>): Promise<Answer<T>> {
    try {
      return { kind: "result", value: await call() };
    } catch (error) {
      note(error);
      if (unknownToken(error)) { result.tokenAnomalies++; return { kind: "anomaly" }; }
      if (uncertain(error)) {
        // the effect may be durable: ask again with the same token, never assume it was rolled back
        result.uncertainOutcomes++;
        result.replays++;
        try {
          return { kind: "result", value: await call() };
        } catch (replayError) {
          note(replayError);
        }
      }
      return report<T>(send, AUTO_CONTACT_CONTINUATION_REPORTS_PER_TOKEN, false);
    }
  }

  type Workspace = { id: string; slots: number; suspended: boolean; attempted: Set<string> };
  const mayWork = (workspace: Workspace) => workspace.slots > 0 && result.actionsUsed < limits.actionsTotal && !workspace.suspended && mayAcquire();

  /** Execution phase of one prepared decision. Only a READY token spends an action slot, shared by both lanes. */
  async function executeOne(workspace: Workspace, decisionId: string) {
    if (!mayWork(workspace) || workspace.attempted.has(decisionId)) return;
    workspace.attempted.add(decisionId);
    let begun: AutoContactAttemptBegin;
    try { begun = await ports.beginAttempt(workspace.id, decisionId); } catch (error) { preToken(error, true); return; }
    add(result.executionBegins, begun.disposition);
    if (begun.disposition === "SUSPENDED") { workspace.suspended = true; return; }
    if (begun.disposition !== "READY") return;
    const token = begun.attemptId!;
    workspace.slots--;
    result.actionsUsed++;
    const answer = await settle(
      () => ports.execute(workspace.id, decisionId, token),
      () => ports.reportExecutionError(workspace.id, decisionId, token),
    );
    if (answer.kind === "result") {
      const { disposition } = answer.value;
      add(result.executions, disposition);
      if (disposition === "created" || disposition === "replayed") result.successorsCreated++;
      if (disposition === "WORKSPACE_AUTONOMY_DISABLED") workspace.suspended = true;
      else if (disposition === "RETRY_LATER" || disposition === "LOCK_TIMEOUT") contended();
      else contention = 0;
    } else if (answer.kind === "reported") {
      add(result.executions, `reported:${answer.value.state ?? "none"}`);
      // a stored success answers the report: the successor was committed by this token
      if (answer.value.state === "continued") { result.successorsCreated++; contention = 0; }
      else if (answer.value.state === "retry_scheduled") contended();
    } else {
      add(result.executions, answer.kind);
      if (answer.kind !== "anomaly") contended();
    }
  }

  /** Preparation phase of one discovered decision, followed by its execution while a slot remains. */
  async function prepareOne(workspace: Workspace, decisionId: string) {
    let begun: AutoContactPreparationBegin;
    try { begun = await ports.beginPreparation(workspace.id, decisionId); } catch (error) { preToken(error, true); return; }
    add(result.preparationBegins, begun.disposition);
    if (begun.disposition === "SUSPENDED") { workspace.suspended = true; return; }
    if (begun.disposition === "ADMISSIBILITY_UNPROVEN") { result.admissibilityUnproven++; contended(); return; }
    if (begun.disposition === "ALREADY_PREPARED") return executeOne(workspace, decisionId);
    if (begun.disposition !== "READY") return;
    const token = begun.attemptId!;
    const send = () => ports.reportPreparationError(workspace.id, decisionId, token);
    let answer = await settle(() => ports.prepare(workspace.id, decisionId, token), send);
    if (answer.kind === "result" && answer.value.disposition === "ADMISSIBILITY_UNPROVEN") {
      add(result.preparations, "ADMISSIBILITY_UNPROVEN");
      result.admissibilityUnproven++;
      answer = await report(send, AUTO_CONTACT_CONTINUATION_UNPROVEN_EXTRA_REPORTS, true);
    }
    if (answer.kind === "result") {
      const { disposition, state } = answer.value;
      add(result.preparations, disposition);
      if (disposition === "WORKSPACE_AUTONOMY_DISABLED") workspace.suspended = true;
      else if (disposition === "RETRY_LATER") contended();
      else if ((disposition === "created" || disposition === "replayed") && state !== "continued") await executeOne(workspace, decisionId);
    } else if (answer.kind === "reported") {
      // a prepared decision is listed by the prepared lane of the next tick
      add(result.preparations, `reported:${answer.value.state ?? "none"}`);
      if (answer.value.state === "retry_scheduled") contended();
    } else {
      add(result.preparations, answer.kind);
      if (answer.kind !== "anomaly") contended();
    }
  }

  /** Read only. A full sweep from the start every time; resolved stops are counted, not raised again line by line. */
  async function supervise(workspaceId: string) {
    let after = "0";
    try {
      for (let page = 0; page < AUTO_CONTACT_CONTINUATION_SUPERVISION_PAGES; page++) {
        const rows = await ports.listStops(workspaceId, AUTO_CONTACT_CONTINUATION_SUPERVISION_PAGE_SIZE, after);
        for (const row of rows) {
          if (row.state === "continued") result.noticesResolved++;
          else add(result.notices, row.category);
        }
        if (rows.length < AUTO_CONTACT_CONTINUATION_SUPERVISION_PAGE_SIZE) return;
        after = rows[rows.length - 1]!.noticeId;
      }
      result.supervisionTruncated = true;
    } catch (error) {
      note(error);
      result.supervisionErrors++;
    }
  }

  let window: readonly string[];
  try {
    const controls = await ports.listWorkspaceControls(AUTO_CONTACT_CONTINUATION_WORKSPACE_SCAN);
    window = autoContactContinuationWorkspaceWindow(controls.filter(enabled).map((control) => control.workspaceId), input.scheduledAt, limits.workspaces);
  } catch (error) {
    note(error);
    result.aborted = true;
    return result;
  }

  for (const id of window) {
    if (result.aborted) break;
    result.workspacesScanned++;
    const workspace: Workspace = { id, slots: limits.actionsPerWorkspace, suspended: false, attempted: new Set() };
    try {
      // 1. prepared lane first: discovery can never take its slots
      if (mayWork(workspace)) {
        let candidates: readonly AutoContactContinuationCandidate[] = [];
        try { candidates = await ports.listContinuationCandidates(id, AUTO_CONTACT_CONTINUATION_CANDIDATE_LIST); } catch (error) { preToken(error, false); }
        // more rows than slots: a head decision that cannot get a token does not starve the next ones
        for (const candidate of candidates) {
          if (!mayWork(workspace)) break;
          await executeOne(workspace, candidate.predecessorDecisionId);
        }
      }
      // 2. preparation lane, only with remaining slots; one discovery call per workspace and per tick
      if (mayWork(workspace) && limits.discoveryLimit > 0 && limits.preparationBeginsPerWorkspace > 0) {
        let rows: readonly AutoContactDiscovery[] = [];
        try { rows = await ports.discover(id, limits.discoveryLimit); } catch (error) { preToken(error, false); }
        for (const row of rows) add(result.discovered, row.disposition);
        // one preparation acquisition per decision and per tick, even if a page repeated it
        const begun = new Set<string>();
        for (const row of rows) {
          if (row.disposition !== "ELIGIBLE" || begun.has(row.decisionId)) continue;
          if (!mayWork(workspace) || begun.size >= limits.preparationBeginsPerWorkspace) break;
          begun.add(row.decisionId);
          await prepareOne(workspace, row.decisionId);
        }
      }
      // 3. supervision, also after the breaker: it acquires nothing
      if (!result.aborted && !workspace.suspended) await supervise(id);
    } catch {
      result.workspacesFailed++;
    }
  }
  return result;
}
