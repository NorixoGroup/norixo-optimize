import { randomUUID } from "node:crypto";

import {
  AutoContactPostgresError,
} from "./backlink-auto-contact-postgres";
import {
  AUTO_CONTACT_LEASE_TTL_SECONDS, AUTO_CONTACT_WINDOW_RETRY_SLOTS, AUTO_CONTACT_WINDOW_SIZE,
  type AutoContactDeferralKind, type AutoContactDeferralCause, type AutoContactDiscoveryPage, type AutoContactDurablePorts,
  type AutoContactEngineLease, type AutoContactResumeOrigin, type AutoContactStage,
} from "./backlink-auto-contact-durable-ports";
import {
  isBacklinkAutoContactContinuationEnabled, isBacklinkAutoContactSelectionEnabled,
} from "./backlink-auto-contact-selection-config";
import {
  runBacklinkAutoContactContinuationTick, type AutoContactContinuationPorts, type AutoContactContinuationTickResult,
} from "./backlink-auto-contact-continuation-service";
import {
  emptyAutoContactSelectionCounters, runAutoContactResumeStep, runAutoContactSelectionStep,
  type AutoContactActionLane, type AutoContactActionLedger, type AutoContactSelectionPorts,
} from "./backlink-auto-contact-selection-service";
import type { BacklinkPromotionResolutionControl } from "./backlink-promotion-resolution-entry";
import type { AutoContactRecoveryPorts } from "./backlink-auto-contact-recovery-ports";
import type { BacklinkAutoContactStepSummary } from "./backlink-autonomy-production-composition";

/**
 * AUTO-CONTACT-ALT-01-C-02-B-05-C: the durable-fairness automatic contact step. It replaces the statistical rotation of B-04 with
 * the B-05-B persistence: one renewable global lease with a fencing token, durable windows and cursors per stage, a 6/4 action budget
 * with local per-workspace protection, continuation first, flag-independent resume by origin, durable idempotent deferrals and
 * acknowledged discovery. It never throws: whatever fails is counted, and the historical worker still runs.
 *
 * What this step does NOT claim: the budget is local to this tick (no distributed counter was approved); the fencing token protects
 * only the writes of the B-05-B RPCs, not business effects that do not check it; reaching the end of a window is not completion of
 * any mission (a workspace may have been inspected, deferred or served without its work being finished).
 */

export const AUTO_CONTACT_DURABLE_STEP_VERSION = "b05c-1";
export const AUTO_CONTACT_DURABLE_BUDGET = {
  total: 10, perWorkspace: 5, selectionPool: 6, continuationPool: 4, selectionPerWorkspace: 3, continuationGuaranteePerWorkspace: 2,
} as const;
/** Resume (ORCH-02) is not an action: its own hard bounds. */
export const AUTO_CONTACT_DURABLE_RESUME_BEGINS_PER_TICK = 10;
export const AUTO_CONTACT_DURABLE_RESUME_BEGINS_PER_WORKSPACE = 5;
export const AUTO_CONTACT_DURABLE_STEP_DEADLINE_MS = 30_000;
/** Recovery hands over already-built runs: bounded, and independent of the 10-action budget. */
export const AUTO_CONTACT_DURABLE_RECOVERY_RUNS_PER_TICK = 10;
export const AUTO_CONTACT_DURABLE_RECOVERY_RUNS_PER_WORKSPACE = 5;
/** Renew the lease every third of its TTL; the local validity horizon keeps a safety margin. */
export const AUTO_CONTACT_DURABLE_LEASE_SAFETY_MS = 10_000;
export const AUTO_CONTACT_DURABLE_SELECTION_PROBE = 3;
export const AUTO_CONTACT_DURABLE_DISCOVERY_LIMIT = 25;

type Control = BacklinkPromotionResolutionControl & { workspaceId: string };
const control = (workspaceId: string): Control => ({ workspaceId, backlinksEnabled: true, backlinkAutonomyEnabled: true, disabledReason: null });

export type BacklinkAutoContactDurableAccess =
  | {
    status: "enabled";
    selection: AutoContactSelectionPorts;
    continuation: AutoContactContinuationPorts;
    durable: AutoContactDurablePorts;
    /** Own connection: renewal must progress while a long business call occupies the main writer connection. */
    lease: Pick<AutoContactDurablePorts, "acquireLease" | "renewLease" | "releaseLease">;
    /** C-02-C: durable recovery of the runs the automatic resume built (F6). Absent: no recovery, nothing else changes. */
    recovery?: AutoContactRecoveryPorts;
    /** Fresh read of a run just before it is handed to the worker: a terminal run is never handed over. */
    getRun?: (workspaceId: string, runId: string) => Promise<{ status: string } | null>;
    close: () => Promise<void>;
  }
  | { status: "disabled"; reason: string };

export type BacklinkAutoContactDurableStepDependencies = {
  env?: Readonly<Record<string, string | undefined>>;
  openDedicatedAccess: () => BacklinkAutoContactDurableAccess | Promise<BacklinkAutoContactDurableAccess>;
  /** Monotonic milliseconds. Default: performance.now(). Never Date.now(): a wall-clock step must not move the deadline. */
  monotonicNow?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
  deadlineMs?: number;
  leaseTtlSeconds?: number;
  windowSize?: number;
  retrySlots?: number;
  /** Test seam: periodic timer. Returns the cancel function. */
  schedule?: (callback: () => void, milliseconds: number) => () => void;
  newEventId?: () => string;
};

export type AutoContactDemand = "absent" | "present" | "unknown";

// ---------------------------------------------------------------------------------------------------------------------------
// Budget ledger: one per tick, local to this process (NOT a distributed cap).
// ---------------------------------------------------------------------------------------------------------------------------
export type DurableLedger = AutoContactActionLedger & {
  setContinuationWorkspaceCap: (workspaceId: string, cap: number) => void;
  noteContinuationDemand: (workspaceId: string, demand: AutoContactDemand) => void;
  lendSelectionToContinuation: (n: number) => void;
  lendContinuationToSelection: (n: number) => void;
  poolRemaining: (pool: "selection" | "continuation") => number;
  workspaceUsed: (workspaceId: string, lane: "selection" | "continuation") => number;
  markDispatched: (lane: AutoContactActionLane) => void;
  markConfirmed: (lane: AutoContactActionLane) => void;
  markUncertain: () => void;
  markNotAcquired: () => void;
  deniedFor: (workspaceId: string) => number;
  detail: () => DurableBudgetSummary;
};
export type DurableBudgetSummary = {
  reserved: Record<AutoContactActionLane, number>; dispatched: number; confirmed: number; uncertain: number; reservedNotAcquired: number;
  denied: Record<string, number>; loans: { continuationToSelection: number; selectionToContinuation: number }; usedTotal: number;
  limits: { total: number; perWorkspace: number; selectionPool: number; continuationPool: number };
};

export function createDurableLedger(options: { mayStart?: () => boolean; limits?: Partial<typeof AUTO_CONTACT_DURABLE_BUDGET> } = {}): DurableLedger {
  const cfg = { ...AUTO_CONTACT_DURABLE_BUDGET, ...options.limits };
  const mayStart = options.mayStart ?? (() => true);
  const used = new Map<string, number>(), selectionUsed = new Map<string, number>(), continuationUsed = new Map<string, number>();
  const continuationCap = new Map<string, number>(), demand = new Map<string, AutoContactDemand>(), deniedByWs = new Map<string, number>();
  const reserved: Record<AutoContactActionLane, number> = { selection: 0, preparation: 0, execution: 0 };
  const denied: Record<string, number> = {};
  const loans = { continuationToSelection: 0, selectionToContinuation: 0 };
  const counters = { dispatched: 0, confirmed: 0, uncertain: 0, notAcquired: 0 };
  let spent = 0;
  const get = (map: Map<string, number>, key: string) => map.get(key) ?? 0;
  const selectionLimit = () => cfg.selectionPool + loans.continuationToSelection;
  const continuationLimit = () => cfg.continuationPool + loans.selectionToContinuation;
  const selUsedTotal = () => reserved.selection;
  const contUsedTotal = () => reserved.preparation + reserved.execution;

  const check = (workspaceId: string, lane: AutoContactActionLane): string | null => {
    if (!mayStart()) return "STOPPED";
    if (spent >= cfg.total) return "TOTAL";
    if (get(used, workspaceId) >= cfg.perWorkspace) return "WS_CAP";
    if (lane === "selection") {
      if (get(selectionUsed, workspaceId) >= cfg.selectionPerWorkspace) return "WS_SELECTION_CAP";
      // local protection (not a global guarantee): keep places for an admissible continuation of THIS workspace
      if (demand.get(workspaceId) === "present" && get(used, workspaceId) + 1 > cfg.perWorkspace - Math.max(0, cfg.continuationGuaranteePerWorkspace - get(continuationUsed, workspaceId))) return "WS_CONTINUATION_PROTECTION";
      if (selUsedTotal() >= selectionLimit()) return "POOL";
      return null;
    }
    if (get(continuationUsed, workspaceId) >= (continuationCap.get(workspaceId) ?? Infinity)) return "WS_CONTINUATION_SHARE";
    if (contUsedTotal() >= continuationLimit()) return "POOL";
    return null;
  };
  const room = (workspaceId: string, lane: AutoContactActionLane) => check(workspaceId, lane) == null;
  return {
    reserve: (workspaceId, lane) => {
      const reason = check(workspaceId, lane);
      if (reason != null) { denied[reason] = (denied[reason] ?? 0) + 1; deniedByWs.set(workspaceId, get(deniedByWs, workspaceId) + 1); return false; }
      used.set(workspaceId, get(used, workspaceId) + 1);
      (lane === "selection" ? selectionUsed : continuationUsed).set(workspaceId, get(lane === "selection" ? selectionUsed : continuationUsed, workspaceId) + 1);
      reserved[lane]++; spent++;
      return true;
    },
    remaining: (workspaceId) => {
      if (!room(workspaceId, "selection")) return 0;
      return Math.max(0, Math.min(cfg.perWorkspace - get(used, workspaceId), cfg.selectionPerWorkspace - get(selectionUsed, workspaceId), selectionLimit() - selUsedTotal(), cfg.total - spent));
    },
    remainingTotal: () => Math.max(0, cfg.total - spent),
    snapshot: () => ({ used: spent, byLane: { ...reserved }, denied: Object.values(denied).reduce((a, b) => a + b, 0) }),
    setContinuationWorkspaceCap: (workspaceId, cap) => { continuationCap.set(workspaceId, cap); },
    noteContinuationDemand: (workspaceId, value) => { demand.set(workspaceId, value); },
    lendSelectionToContinuation: (n) => { loans.selectionToContinuation = Math.max(0, Math.min(Math.floor(n), cfg.selectionPool - selUsedTotal())); },
    lendContinuationToSelection: (n) => { loans.continuationToSelection = Math.max(0, Math.min(Math.floor(n), cfg.continuationPool - contUsedTotal())); },
    poolRemaining: (pool) => (pool === "selection" ? selectionLimit() - selUsedTotal() : continuationLimit() - contUsedTotal()),
    workspaceUsed: (workspaceId, lane) => get(lane === "selection" ? selectionUsed : continuationUsed, workspaceId),
    markDispatched: () => { counters.dispatched++; },
    markConfirmed: () => { counters.confirmed++; },
    markUncertain: () => { counters.uncertain++; },
    markNotAcquired: () => { counters.notAcquired++; },
    deniedFor: (workspaceId) => get(deniedByWs, workspaceId),
    detail: () => ({
      reserved: { ...reserved }, dispatched: counters.dispatched, confirmed: counters.confirmed, uncertain: counters.uncertain, reservedNotAcquired: counters.notAcquired,
      denied: { ...denied }, loans: { ...loans }, usedTotal: spent,
      limits: { total: cfg.total, perWorkspace: cfg.perWorkspace, selectionPool: cfg.selectionPool, continuationPool: cfg.continuationPool },
    }),
  };
}

// ---------------------------------------------------------------------------------------------------------------------------
// Summary (additive extension of the B-04 summary: every earlier key keeps its meaning)
// ---------------------------------------------------------------------------------------------------------------------------
export type DurableSection = {
  version: string;
  lease: { acquired: number; renewed: number; renewErrors: number; lost: number; unavailable: number; released: number; releaseErrors: number; state: "none" | "held" | "uncertain" | "lost" };
  budget: DurableBudgetSummary;
  windows: Record<AutoContactStage, { claimed: boolean; unavailable: boolean; members: number; retry: number; wrapped: number; inspected: number; processed: number; deferred: number; withAction: number; settled: number }>;
  demand: { continuationToSelectionLoanBlockedBy: string | null; selection: Record<AutoContactDemand, number>; continuation: Record<AutoContactDemand, number> };
  cursor: { advanced: number; notAdvanced: number; commitErrors: number; stale: number; alreadyApplied: number };
  deferrals: { written: number; replayed: number; cleared: number; escalated: number; writeErrors: number };
  discovery: { acked: number; ackRefused: number; rowErrors: number };
  resume: { begins: number; byOrigin: Record<AutoContactResumeOrigin, number>; deferred: number };
  /** C-02-C (additive): durable recovery of resumed, non-terminal runs. */
  recovery: { listed: number; recovered: number; terminalIgnored: number; orphans: number; deferred: number; actorMissing: number; errors: number; originUnproven: number };
  originUnproven: number;
  timing: { elapsedMs: number; lastLaunchOffsetMs: number; deadlineMs: number; deadlineReached: boolean; closeOverrunMs: number };
  persistenceErrors: Record<string, number>;
};

const emptyContinuation = (): Omit<AutoContactContinuationTickResult, "disabled"> => ({
  aborted: false, workspacesScanned: 0, workspacesFailed: 0, discovered: {}, preparationBegins: {}, preparations: {},
  executionBegins: {}, executions: {}, actionsUsed: 0, successorsCreated: 0, uncertainOutcomes: 0, replays: 0, reports: 0, reportErrors: 0,
  leaseFallbacks: 0, acquisitionsUnknown: 0, preTokenErrors: 0, tokenAnomalies: 0, admissibilityUnproven: 0, circuitBreakerTrips: 0,
  deadlineReached: false, notices: {}, noticesResolved: 0, supervisionErrors: 0, supervisionTruncated: false, errorCodes: {},
});

function mergeContinuation(total: Omit<AutoContactContinuationTickResult, "disabled">, part: AutoContactContinuationTickResult) {
  const target = total as unknown as Record<string, unknown>;
  for (const [key, value] of Object.entries(part)) {
    if (key === "disabled") continue;
    if (typeof value === "number") target[key] = (target[key] as number) + value;
    else if (typeof value === "boolean") target[key] = (target[key] as boolean) || value;
    else for (const [k, v] of Object.entries(value as Record<string, number>)) (target[key] as Record<string, number>)[k] = ((target[key] as Record<string, number>)[k] ?? 0) + v;
  }
}
const sum = (counts: Record<string, number>) => Object.values(counts).reduce((a, b) => a + b, 0);
const add = (counts: Record<string, number>, key: string, n = 1) => { counts[key] = (counts[key] ?? 0) + n; };
const stageWindow = () => ({ claimed: false, unavailable: false, members: 0, retry: 0, wrapped: 0, inspected: 0, processed: 0, deferred: 0, withAction: 0, settled: 0 });

function emptyDurableSummary(flags: { selection: boolean; continuation: boolean }): BacklinkAutoContactStepSummary & { durable: DurableSection } {
  const c = emptyAutoContactSelectionCounters();
  return {
    disabled: !flags.selection && !flags.continuation, unavailable: null, stepFailed: false, flags,
    workspaces: { listed: 0, pagesRead: 0, truncated: false, examined: 0, failed: 0, fairness: "durable_cursor" },
    actions: { used: 0, denied: 0, byLane: { selection: 0, preparation: 0, execution: 0 }, perWorkspaceLimit: AUTO_CONTACT_DURABLE_BUDGET.perWorkspace, totalLimit: AUTO_CONTACT_DURABLE_BUDGET.total },
    selection: { selectionAttempts: 0, selectionErrors: 0, technicalDeferrals: c.technicalDeferrals, attemptReportErrors: 0, listErrors: 0, budgetDenied: 0, deadlineReached: false, selectionsByDisposition: c.selectionsByDisposition, byOutcome: {} },
    resume: { listed: 0, byOutcome: {}, errors: 0, limitReached: false, runsHandedToWorker: 0 },
    continuation: emptyContinuation(),
    continuationSkippedNoBudget: 0, deadlineReached: false, closeFailed: false,
    durable: {
      version: AUTO_CONTACT_DURABLE_STEP_VERSION,
      lease: { acquired: 0, renewed: 0, renewErrors: 0, lost: 0, unavailable: 0, released: 0, releaseErrors: 0, state: "none" },
      budget: createDurableLedger().detail(),
      windows: { selection: stageWindow(), continuation: stageWindow() },
      demand: { continuationToSelectionLoanBlockedBy: null, selection: { absent: 0, present: 0, unknown: 0 }, continuation: { absent: 0, present: 0, unknown: 0 } },
      cursor: { advanced: 0, notAdvanced: 0, commitErrors: 0, stale: 0, alreadyApplied: 0 },
      deferrals: { written: 0, replayed: 0, cleared: 0, escalated: 0, writeErrors: 0 },
      discovery: { acked: 0, ackRefused: 0, rowErrors: 0 },
      resume: { begins: 0, byOrigin: { root: 0, successor: 0 }, deferred: 0 },
      recovery: { listed: 0, recovered: 0, terminalIgnored: 0, orphans: 0, deferred: 0, actorMissing: 0, errors: 0, originUnproven: 0 },
      originUnproven: 0,
      timing: { elapsedMs: 0, lastLaunchOffsetMs: 0, deadlineMs: AUTO_CONTACT_DURABLE_STEP_DEADLINE_MS, deadlineReached: false, closeOverrunMs: 0 },
      persistenceErrors: {},
    },
  };
}

const errorCode = (error: unknown): string => error instanceof AutoContactPostgresError ? error.databaseCode ?? error.code : "UNEXPECTED";
const uncertainCommit = (error: unknown) => error instanceof AutoContactPostgresError && error.commitOutcome === "unknown";

// ---------------------------------------------------------------------------------------------------------------------------
// The step
// ---------------------------------------------------------------------------------------------------------------------------
export async function runBacklinkAutoContactDurableStep(
  deps: BacklinkAutoContactDurableStepDependencies,
  input: { scheduledAt: string },
): Promise<{ resumedRuns: { workspaceId: string; runId: string }[]; summary: BacklinkAutoContactStepSummary }> {
  const flags = { selection: isBacklinkAutoContactSelectionEnabled(deps.env), continuation: isBacklinkAutoContactContinuationEnabled(deps.env) };
  const summary = emptyDurableSummary(flags);
  const d = summary.durable;
  const resumedRuns: { workspaceId: string; runId: string }[] = [];
  // flags absent: no access, no connection, no claim, no read
  if (summary.disabled) return { resumedRuns, summary };

  const mono = deps.monotonicNow ?? (() => performance.now());
  const t0 = mono();
  const deadlineMs = deps.deadlineMs ?? AUTO_CONTACT_DURABLE_STEP_DEADLINE_MS;
  d.timing.deadlineMs = deadlineMs;
  const ttl = deps.leaseTtlSeconds ?? AUTO_CONTACT_LEASE_TTL_SECONDS;
  const windowSize = deps.windowSize ?? AUTO_CONTACT_WINDOW_SIZE;
  const retrySlots = deps.retrySlots ?? AUTO_CONTACT_WINDOW_RETRY_SLOTS;
  const newEvent = deps.newEventId ?? randomUUID;
  const schedule = deps.schedule ?? ((callback: () => void, ms: number) => {
    const timer = setInterval(callback, ms);
    (timer as { unref?: () => void }).unref?.();
    return () => clearInterval(timer);
  });
  const persistenceError = (error: unknown) => add(d.persistenceErrors, errorCode(error));

  // ---- lease guard --------------------------------------------------------------------------------------------------------
  let leaseState = "none" as DurableSection["lease"]["state"];
  let lease: AutoContactEngineLease | null = null;
  let validUntil = 0;
  let renewing: Promise<void> | null = null;
  let cancelRenewal: (() => void) | null = null;
  const sync = () => { d.lease.state = leaseState; };
  const mayAct = () => leaseState === "held" && mono() < validUntil;
  const isLost = () => leaseState === "lost";
  /** New reservations and new business actions need: a held lease AND the launch threshold not passed. */
  const mayStart = () => {
    if (mono() - t0 >= deadlineMs) { d.timing.deadlineReached = true; return false; }
    if (!mayAct()) return false;
    d.timing.lastLaunchOffsetMs = Math.max(d.timing.lastLaunchOffsetMs, Math.round(mono() - t0));
    return true;
  };

  let access: BacklinkAutoContactDurableAccess | null = null;
  try {
    try { access = await deps.openDedicatedAccess(); } catch { summary.unavailable = "AUTO_CONTACT_ACCESS_OPEN_FAILED"; return { resumedRuns, summary }; }
    if (access.status === "disabled") {
      summary.unavailable = /^[A-Z][A-Z0-9_]+$/.test(access.reason) ? `AUTO_CONTACT_ACCESS_${access.reason}` : "AUTO_CONTACT_ACCESS_DISABLED";
      return { resumedRuns, summary };
    }
    const ports = access;
    if (ports.durable == null || ports.lease == null) { summary.unavailable = "AUTO_CONTACT_DURABLE_PORTS_MISSING"; return { resumedRuns, summary }; }
    const durable = ports.durable;

    // acquisition: LEASED / error ⇒ the automatic sub-engine is unavailable this tick; the historical worker is unaffected
    try {
      const got = await ports.lease.acquireLease(ttl);
      if (got.status !== "ACQUIRED") { d.lease.unavailable++; summary.unavailable = "AUTO_CONTACT_LEASE_HELD"; return { resumedRuns, summary }; }
      lease = { token: got.token, fence: got.fence };
      leaseState = "held"; validUntil = mono() + ttl * 1000 - AUTO_CONTACT_DURABLE_LEASE_SAFETY_MS; d.lease.acquired++; sync();
    } catch (error) {
      d.lease.unavailable++; persistenceError(error); summary.unavailable = "AUTO_CONTACT_LEASE_ACQUIRE_FAILED"; return { resumedRuns, summary };
    }
    const owned = lease;
    // renewal runs on its own timer and its own connection: it never waits for a business call
    const renewOnce = async () => {
      if (leaseState === "lost") return;
      try {
        const result = await ports.lease.renewLease(owned, ttl);
        if (result.status === "RENEWED") { leaseState = "held"; validUntil = mono() + ttl * 1000 - AUTO_CONTACT_DURABLE_LEASE_SAFETY_MS; d.lease.renewed++; }
        else { leaseState = "lost"; d.lease.lost++; }
      } catch (error) {
        // uncertain: block new work; a later successful renewal restores it, a LOST answer ends it
        if (leaseState === "held") leaseState = "uncertain";
        d.lease.renewErrors++; persistenceError(error);
      }
      sync();
    };
    cancelRenewal = schedule(() => { if (renewing == null) renewing = renewOnce().finally(() => { renewing = null; }); }, Math.max(1000, Math.floor(ttl * 1000 / 3)));
    /** A write refused for a stale or expired lease ends the lease for this tick. */
    const guardWrite = (error: unknown) => {
      persistenceError(error);
      if (errorCode(error) === "AUTO_CONTACT_DURABLE_LEASE_INVALID" && leaseState !== "lost") { leaseState = "lost"; d.lease.lost++; sync(); }
    };

    // ---- durable helpers --------------------------------------------------------------------------------------------------
    const windows: Partial<Record<AutoContactStage, { id: string; members: { workspaceId: string; origin: "retry" | "forward"; wrapped: boolean }[] }>> = {};
    const settled: Record<AutoContactStage, Set<string>> = { selection: new Set(), continuation: new Set() };
    const stages: AutoContactStage[] = [...(flags.continuation ? ["continuation" as const] : []), ...(flags.selection ? ["selection" as const] : [])];

    const defer = async (stage: AutoContactStage, workspaceId: string, kind: AutoContactDeferralKind, subjectId: string | null, cause: AutoContactDeferralCause, reasonCode: string): Promise<boolean> => {
      const window = windows[stage];
      if (window == null) return false;
      const eventId = newEvent();
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          // a replay after an uncertain COMMIT reuses the SAME event identity: never counted twice
          const result = await durable.recordDeferral(owned, stage, window.id, { workspaceId, kind, subjectId, cause, reasonCode, eventId });
          if (result.replayed) d.deferrals.replayed++; else d.deferrals.written++;
          if (result.escalated && cause === "FAILURE" && !result.replayed) d.deferrals.escalated++;
          return true;
        } catch (error) {
          guardWrite(error);
          if (attempt === 0 && uncertainCommit(error) && leaseState !== "lost") continue;
          d.deferrals.writeErrors++;
          return false;
        }
      }
      return false;
    };
    const clear = async (stage: AutoContactStage, workspaceId: string, kind: AutoContactDeferralKind, subjectId: string | null) => {
      const window = windows[stage];
      if (window == null || !mayAct()) return;
      try { d.deferrals.cleared += await durable.clearDeferral(owned, stage, window.id, { workspaceId, kind, subjectId }); } catch (error) { guardWrite(error); }
    };

    // ---- P1: windows --------------------------------------------------------------------------------------------------------
    for (const stage of stages) {
      if (!mayStart()) break;
      try {
        const claimed = await durable.claimWindow(owned, stage, windowSize, retrySlots);
        windows[stage] = { id: claimed.windowId, members: claimed.members.map((m) => ({ workspaceId: m.workspaceId, origin: m.origin, wrapped: m.wrapped })) };
        const w = d.windows[stage];
        w.claimed = true; w.members = claimed.members.length; w.retry = claimed.members.filter((m) => m.origin === "retry").length; w.wrapped = claimed.members.filter((m) => m.wrapped).length;
        summary.workspaces.listed += claimed.members.length; summary.workspaces.pagesRead++;
      } catch (error) {
        guardWrite(error); d.windows[stage].unavailable = true; summary.unavailable ??= "AUTO_CONTACT_WINDOW_CLAIM_FAILED"; // no fallback to the statistical rotation
      }
    }

    const ledger = createDurableLedger({ mayStart });
    const counters = emptyAutoContactSelectionCounters();
    const examine = (stage: AutoContactStage, workspaceId: string) => { d.windows[stage].inspected++; summary.workspaces.examined++; return workspaceId; };

    // outcome per (stage, workspace): decides settle / defer
    type Outcome = { stage: AutoContactStage; workspaceId: string; cause: "none" | "BUDGET" | "FAILURE" | "DEADLINE" | "PAGINATION"; acted: boolean; processed: boolean };
    const finish = async (o: Outcome) => {
      const w = d.windows[o.stage];
      const member = windows[o.stage]?.members.find((m) => m.workspaceId === o.workspaceId);
      if (o.processed) w.processed++;
      if (o.acted) w.withAction++;
      if (o.cause === "none") {
        if (member?.origin === "retry") await clear(o.stage, o.workspaceId, "workspace", null);
        settled[o.stage].add(o.workspaceId); w.settled++; return;
      }
      const reason = ({ BUDGET: "AUTO_CONTACT_BUDGET_EXHAUSTED", FAILURE: "AUTO_CONTACT_WORKSPACE_ERROR", DEADLINE: "AUTO_CONTACT_DEADLINE_REACHED", PAGINATION: "AUTO_CONTACT_PAGINATION_INCOMPLETE" } as const)[o.cause];
      if (await defer(o.stage, o.workspaceId, "workspace", null, o.cause, reason)) { settled[o.stage].add(o.workspaceId); w.settled++; w.deferred++; }
    };

    // ---- selection candidate probe (reads only): decides whether the selection pool may be lent -----------------------------
    const selectionDemand = new Map<string, AutoContactDemand>();
    if (flags.selection && flags.continuation && windows.selection != null) {
      for (const m of windows.selection.members) {
        if (!mayStart()) { selectionDemand.set(m.workspaceId, "unknown"); continue; }
        try {
          const found = await ports.selection.listCandidates(m.workspaceId, AUTO_CONTACT_DURABLE_SELECTION_PROBE);
          selectionDemand.set(m.workspaceId, found.length === 0 ? "absent" : "present");
        } catch (error) { persistenceError(error); selectionDemand.set(m.workspaceId, "unknown"); }
      }
    }
    for (const v of selectionDemand.values()) d.demand.selection[v]++;
    const selectionLaneProvenAbsent = !flags.selection || (windows.selection != null && windows.selection.members.length > 0 && [...selectionDemand.values()].every((v) => v === "absent") && selectionDemand.size === windows.selection.members.length);
    if (flags.continuation && selectionLaneProvenAbsent) ledger.lendSelectionToContinuation(AUTO_CONTACT_DURABLE_BUDGET.selectionPool);

    // ---- discovery wrapper: pages are remembered per workspace so that the acknowledgement follows the processing --------------
    const pages = new Map<string, AutoContactDiscoveryPage>();
    const ackPage = async (workspaceId: string) => {
      const page = pages.get(workspaceId);
      pages.delete(workspaceId);
      if (page == null || page.scanned === 0 || page.scanEndDecisionId == null || !mayAct()) return;
      for (const row of page.rows) if (row.disposition === "ROW_ERROR") {
        d.discovery.rowErrors++;
        await defer("continuation", workspaceId, "discovery_page", row.decisionId, "FAILURE", "AUTO_CONTACT_DISCOVERY_ROW_ERROR");
      }
      const explicit = page.rows.filter((r) => r.disposition !== "ELIGIBLE" && r.disposition !== "ROW_ERROR").map((r) => r.decisionId);
      const through = [...page.rows.map((r) => r.decisionId)];
      if (through[through.length - 1] !== page.scanEndDecisionId) through.push(page.scanEndDecisionId);
      const tryAck = async (decision: string): Promise<boolean> => {
        try {
          const r = await durable.ackDiscovery(owned, workspaceId, decision, explicit);
          if (r.status === "ACKED") d.discovery.acked++;
          return true;
        } catch (error) {
          if (errorCode(error) === "AUTO_CONTACT_DISCOVERY_ACK_GAP" || errorCode(error) === "AUTO_CONTACT_DISCOVERY_ACK_OUT_OF_RANGE") { d.discovery.ackRefused++; return false; }
          guardWrite(error); return true;
        }
      };
      // the settled prefix is monotone: try the end first, then bisect (each success advances the durable cursor, never beyond a gap)
      let lo = 0, hi = through.length - 1;
      if (await tryAck(through[hi]!)) return;
      hi -= 1;
      while (lo <= hi && mayAct()) {
        const mid = Math.floor((lo + hi) / 2);
        if (await tryAck(through[mid]!)) lo = mid + 1; else hi = mid - 1;
      }
    };
    const continuationPorts = (workspaceId: string, tallies: { denied: { preparation: number; execution: number } }): AutoContactContinuationPorts => ({
      ...ports.continuation,
      listWorkspaceControls: async () => [control(workspaceId)],
      discover: async (ws, limit) => {
        const page = await durable.discover(owned, ws, limit);
        pages.set(ws, page);
        return page.rows.filter((r) => r.disposition !== "ROW_ERROR").map((r) => ({ decisionId: r.decisionId, disposition: r.disposition as never }));
      },
      listContinuationCandidates: async (ws, limit) => (await durable.listContinuationCandidates(ws, limit)).map((c) => ({
        predecessorDecisionId: c.predecessorDecisionId, sourceResolutionTaskId: c.sourceResolutionTaskId, opportunityId: c.opportunityId,
        chainDepth: c.chainDepth, state: c.continuationState as never,
      })),
      beginPreparation: async (ws, decisionId) => {
        if (!ledger.reserve(ws, "preparation")) { tallies.denied.preparation++; return { disposition: "NOT_DUE", attemptId: null, nextAttemptAt: null, reasonCodes: ["LOCAL_ACTION_BUDGET_EXHAUSTED"] }; }
        ledger.markDispatched("preparation");
        try {
          const begun = await ports.continuation.beginPreparation(ws, decisionId);
          if (begun.disposition === "READY") ledger.markConfirmed("preparation"); else ledger.markNotAcquired();
          return begun;
        } catch (error) {
          ledger.markUncertain();
          // a failure before any token leaves no server-side trace: make it durable so one row cannot block the discovery sweep
          await defer("continuation", ws, "discovery_page", decisionId, "FAILURE", "AUTO_CONTACT_BEGIN_PREPARATION_ERROR");
          throw error;
        }
      },
      beginAttempt: async (ws, decisionId) => {
        if (!ledger.reserve(ws, "execution")) { tallies.denied.execution++; return { disposition: "NOT_DUE", attemptId: null, nextAttemptAt: null }; }
        ledger.markDispatched("execution");
        try {
          const begun = await ports.continuation.beginAttempt(ws, decisionId);
          if (begun.disposition === "READY") ledger.markConfirmed("execution"); else ledger.markNotAcquired();
          return begun;
        } catch (error) {
          ledger.markUncertain();
          await defer("continuation", ws, "begin_attempt", decisionId, "FAILURE", "AUTO_CONTACT_BEGIN_ATTEMPT_ERROR");
          throw error;
        }
      },
    });

    // ---- P2: continuation first ---------------------------------------------------------------------------------------------
    const continuationState = new Map<string, { cause: Outcome["cause"]; acted: boolean; demand: AutoContactDemand }>();
    const runContinuation = async (workspaceId: string, cap: number) => {
      ledger.setContinuationWorkspaceCap(workspaceId, cap);
      const before = ledger.workspaceUsed(workspaceId, "continuation");
      const tallies = { denied: { preparation: 0, execution: 0 } };
      let part: AutoContactContinuationTickResult;
      try {
        part = await runBacklinkAutoContactContinuationTick(continuationPorts(workspaceId, tallies), {
          scheduledAt: input.scheduledAt, env: deps.env, deadlineAtMs: t0 + deadlineMs, now: mono, sleep: deps.sleep,
          // the durable ledger is the ceiling: the service-local counters are lifted so they never bind a second time
          budgets: { workspaces: 1, actionsPerWorkspace: 100, actionsTotal: 100, discoveryLimit: AUTO_CONTACT_DURABLE_DISCOVERY_LIMIT, preparationBeginsPerWorkspace: 10 },
        });
      } catch (error) {
        persistenceError(error); summary.workspaces.failed++;
        continuationState.set(workspaceId, { cause: "FAILURE", acted: false, demand: "unknown" });
        return;
      }
      if (part.disabled) return;
      const denied = tallies.denied.preparation + tallies.denied.execution;
      discount(part.preparationBegins, "NOT_DUE", tallies.denied.preparation);
      discount(part.executionBegins, "NOT_DUE", tallies.denied.execution);
      mergeContinuation(summary.continuation, part);
      await ackPage(workspaceId);
      const used = ledger.workspaceUsed(workspaceId, "continuation") - before;
      const errors = part.preTokenErrors + part.acquisitionsUnknown + part.workspacesFailed + part.tokenAnomalies + part.supervisionErrors;
      const stopped = part.aborted || part.deadlineReached || part.circuitBreakerTrips > 0;
      const pageFull = sum(part.discovered) >= AUTO_CONTACT_DURABLE_DISCOVERY_LIMIT;
      let cause: Outcome["cause"] = "none"; let demand: AutoContactDemand = "absent";
      if (errors > 0) { cause = "FAILURE"; demand = "unknown"; }
      else if (stopped) { cause = part.deadlineReached ? "DEADLINE" : "FAILURE"; demand = "unknown"; }
      else if (denied > 0) { cause = "BUDGET"; demand = "present"; }
      else if (pageFull) { cause = "PAGINATION"; demand = "unknown"; }
      const prev = continuationState.get(workspaceId);
      continuationState.set(workspaceId, { cause: prev != null && prev.cause !== "none" && cause === "none" ? prev.cause : cause, acted: (prev?.acted ?? false) || used > 0, demand });
      ledger.noteContinuationDemand(workspaceId, demand);
      if (part.aborted || part.circuitBreakerTrips > 0) continuationStopped = true;
    };
    let continuationStopped = false;
    if (flags.continuation && windows.continuation != null) {
      const members = windows.continuation.members;
      const share = Math.max(1, Math.floor(ledger.poolRemaining("continuation") / Math.max(1, members.length)));
      // pass 1: an equal share per workspace (round robin by workspace); pass 2: whoever hit its share may use what is left
      for (const m of members) {
        if (!mayStart() || continuationStopped) break;
        examine("continuation", m.workspaceId);
        await runContinuation(m.workspaceId, share);
      }
      for (const m of members) {
        const st = continuationState.get(m.workspaceId);
        if (!mayStart() || continuationStopped || st == null || st.cause !== "BUDGET" || ledger.poolRemaining("continuation") <= 0) continue;
        continuationState.set(m.workspaceId, { ...st, cause: "none" });
        await runContinuation(m.workspaceId, Infinity);
      }
      for (const m of members) {
        const st = continuationState.get(m.workspaceId);
        if (st == null) continue; // not examined: stays unsettled
        d.demand.continuation[st.demand]++;
        await finish({ stage: "continuation", workspaceId: m.workspaceId, cause: st.cause, acted: st.acted, processed: true });
      }
      summary.continuationSkippedNoBudget = members.filter((m) => continuationState.get(m.workspaceId)?.cause === "BUDGET").length;
    }

    // continuation → selection loan: only an ABSENT demand proven on every workspace of the window, or a disabled lane
    const continuationLaneProvenAbsent = !flags.continuation || (windows.continuation != null && windows.continuation.members.length > 0
      && windows.continuation.members.every((m) => continuationState.get(m.workspaceId)?.demand === "absent"));
    if (flags.selection) {
      if (continuationLaneProvenAbsent) ledger.lendContinuationToSelection(AUTO_CONTACT_DURABLE_BUDGET.continuationPool);
      else d.demand.continuationToSelectionLoanBlockedBy = windows.continuation == null ? "WINDOW_UNAVAILABLE" : "DEMAND_NOT_PROVEN_ABSENT";
    }

    // ---- P3: selection, round robin -----------------------------------------------------------------------------------------
    const selectionState = new Map<string, { cause: Outcome["cause"]; acted: boolean }>();
    if (flags.selection && windows.selection != null) {
      const members = windows.selection.members;
      for (let pass = 0; pass < AUTO_CONTACT_DURABLE_BUDGET.selectionPerWorkspace; pass++) {
        let progressed = false;
        for (const m of members) {
          if (!mayStart()) break;
          if (pass === 0) examine("selection", m.workspaceId);
          const st = selectionState.get(m.workspaceId) ?? { cause: "none" as Outcome["cause"], acted: false };
          if (st.cause === "FAILURE") continue;
          const attemptsBefore = counters.selectionAttempts, listErrorsBefore = counters.listErrors;
          const results = await runAutoContactSelectionStep(ports.selection, { control: control(m.workspaceId), candidateLimit: 1, ledger, mayStart, counters });
          const acted = counters.selectionAttempts > attemptsBefore;
          if (acted) { progressed = true; ledger.markDispatched("selection"); for (const r of results) { if (r.disposition === "error") ledger.markUncertain(); else ledger.markConfirmed("selection"); } }
          for (const r of results) add(summary.selection.byOutcome, r.outcome ?? "NONE");
          // a failed READ is never an absence of work; a failed source is already rescheduled durably by ORCH-01 itself
          if (counters.listErrors > listErrorsBefore) st.cause = "FAILURE";
          selectionState.set(m.workspaceId, { cause: st.cause, acted: st.acted || acted });
        }
        if (!progressed) break;
      }
      for (const m of members) {
        const st = selectionState.get(m.workspaceId);
        if (st == null) continue;
        let cause = st.cause;
        if (cause === "none" && ledger.deniedFor(m.workspaceId) > 0) cause = "BUDGET";
        // a workspace that was served may still have work the ceilings left behind: one read tells (a failed read is not an absence)
        if (cause === "none" && st.acted && mayAct()) {
          try { if ((await ports.selection.listCandidates(m.workspaceId, 1)).length > 0) cause = "BUDGET"; } catch (error) { persistenceError(error); cause = "FAILURE"; }
        }
        if (cause === "none" && (counters.deadlineReached || !mayAct())) cause = counters.deadlineReached ? "DEADLINE" : "FAILURE";
        await finish({ stage: "selection", workspaceId: m.workspaceId, cause, acted: st.acted, processed: true });
      }
    }

    // ---- P5: resume by origin (not an action; bounded) ---------------------------------------------------------------------
    let resumeBegins = 0;
    const resumePorts = (origin: AutoContactResumeOrigin): Pick<AutoContactSelectionPorts, "listDecisionsForResume" | "beginResume" | "completeResume" | "recordResumeError" | "createOrGetRun" | "createOrGetTask"> => ({
      listDecisionsForResume: async (ws, limit) => (await durable.listResumeCandidates(ws, limit, origin)).map((c) => c.decisionId),
      beginResume: ports.selection.beginResume, completeResume: ports.selection.completeResume, recordResumeError: ports.selection.recordResumeError,
      createOrGetRun: ports.selection.createOrGetRun, createOrGetTask: ports.selection.createOrGetTask,
    });
    const resumeStage = async (stage: AutoContactStage, origin: AutoContactResumeOrigin) => {
      const window = windows[stage];
      if (window == null) return;
      for (const m of window.members) {
        if (!settled[stage].has(m.workspaceId) && !(stage === "selection" ? selectionState.has(m.workspaceId) : continuationState.has(m.workspaceId))) continue;
        if (!mayStart() || resumeBegins >= AUTO_CONTACT_DURABLE_RESUME_BEGINS_PER_TICK) { counters.resumeLimitReached = resumeBegins >= AUTO_CONTACT_DURABLE_RESUME_BEGINS_PER_TICK; break; }
        const target = Math.min(AUTO_CONTACT_DURABLE_RESUME_BEGINS_PER_WORKSPACE, AUTO_CONTACT_DURABLE_RESUME_BEGINS_PER_TICK - resumeBegins);
        const results = await runAutoContactResumeStep(resumePorts(origin), { control: control(m.workspaceId), scheduledAt: input.scheduledAt, beginTarget: target, mayStart, counters, runs: resumedRuns });
        for (const r of results) {
          if (r.outcome === "error") {
            if (await defer(stage, m.workspaceId, "resume_decision", r.decisionId, "FAILURE", "AUTO_CONTACT_RESUME_ERROR")) d.resume.deferred++;
          } else { resumeBegins++; d.resume.byOrigin[origin]++; await clear(stage, m.workspaceId, "resume_decision", r.decisionId); }
        }
      }
    };
    if (flags.continuation) await resumeStage("continuation", "successor");
    if (flags.selection) await resumeStage("selection", "root");
    d.resume.begins = resumeBegins;

    // ---- P5b: durable recovery of resumed runs (F6) ------------------------------------------------------------------------
    // Handing a run that is ALREADY built to the worker is the recovery of engaged work, not a new action: it reserves nothing, but it
    // is a protected automatic operation, so it needs the lease and the launch threshold like every other launch. Bounded, idempotent
    // (a run stays listed until it is terminal; leases and R1 deduplication absorb repeats), and never a terminal run.
    let handedBack = 0;
    const recoverStage = async (stage: AutoContactStage, origin: AutoContactResumeOrigin) => {
      const window = windows[stage];
      const recovery = ports.recovery;
      if (window == null || recovery == null) return;
      for (const m of window.members) {
        if (!(stage === "selection" ? selectionState.has(m.workspaceId) : continuationState.has(m.workspaceId))) continue;
        if (!mayStart() || handedBack >= AUTO_CONTACT_DURABLE_RECOVERY_RUNS_PER_TICK) break;
        let rows: Awaited<ReturnType<AutoContactRecoveryPorts["listRecoverableRuns"]>>;
        try { rows = await recovery.listRecoverableRuns(m.workspaceId, Math.min(AUTO_CONTACT_DURABLE_RECOVERY_RUNS_PER_WORKSPACE, AUTO_CONTACT_DURABLE_RECOVERY_RUNS_PER_TICK - handedBack), origin); } catch (error) {
          // a failed read is never "nothing to recover": counted and retried through the durable workspace deferral
          d.recovery.errors++; persistenceError(error);
          if (await defer(stage, m.workspaceId, "workspace", null, "FAILURE", "AUTO_CONTACT_RECOVERY_READ_ERROR")) d.recovery.deferred++;
          continue;
        }
        d.recovery.listed += rows.length;
        for (const row of rows) {
          if (!mayStart()) break;
          if (row.actorMissing) d.recovery.actorMissing++;
          if (row.totalTasks === 0) { d.recovery.orphans++; continue; } // nothing a worker could claim: supervised, never recreated here
          if (resumedRuns.some((r) => r.workspaceId === m.workspaceId && r.runId === row.runId)) continue;
          let fresh: { status: string } | null = null;
          try { fresh = ports.getRun == null ? { status: row.runStatus } : await ports.getRun(m.workspaceId, row.runId); } catch (error) { d.recovery.errors++; persistenceError(error); continue; }
          if (fresh == null || (fresh.status !== "queued" && fresh.status !== "running")) { d.recovery.terminalIgnored++; continue; }
          resumedRuns.push({ workspaceId: m.workspaceId, runId: row.runId });
          d.recovery.recovered++; handedBack++;
        }
      }
    };
    if (flags.continuation) await recoverStage("continuation", "successor");
    if (flags.selection) await recoverStage("selection", "root");
    if (flags.continuation && windows.continuation != null && mayAct()) {
      for (const m of windows.continuation.members) {
        try { d.originUnproven += await durable.countOriginUnproven(m.workspaceId); } catch (error) { guardWrite(error); break; }
      }
    }

    // ---- P6: close windows (settled prefix only) ---------------------------------------------------------------------------
    const closeStart = mono();
    for (const stage of stages) {
      const window = windows[stage];
      if (window == null) continue;
      // a lost lease never writes again: the window is simply re-served after its own expiry
      if (isLost()) { d.cursor.notAdvanced++; continue; }
      try {
        const result = await durable.commitWindow(owned, stage, window.id, [...settled[stage]]);
        if (result.status === "ADVANCED") d.cursor.advanced += result.advanced; else if (result.status === "STALE") d.cursor.stale++; else if (result.status === "ALREADY_APPLIED") d.cursor.alreadyApplied++; else d.cursor.notAdvanced++;
      } catch (error) { guardWrite(error); d.cursor.commitErrors++; }
    }
    d.timing.closeOverrunMs = Math.max(0, Math.round(mono() - closeStart));
    // aggregate the legacy-shaped counters
    const spent = ledger.snapshot();
    summary.actions.used = spent.used; summary.actions.denied = spent.denied; summary.actions.byLane = spent.byLane;
    d.budget = ledger.detail();
    const { selectionAttempts, selectionErrors, technicalDeferrals, attemptReportErrors, listErrors, budgetDenied, selectionsByDisposition } = counters;
    Object.assign(summary.selection, { selectionAttempts, selectionErrors, technicalDeferrals, attemptReportErrors, listErrors, budgetDenied, selectionsByDisposition });
    summary.resume = { listed: counters.resumesListed, byOutcome: counters.resumesByOutcome, errors: counters.resumeErrors, limitReached: counters.resumeLimitReached, runsHandedToWorker: resumedRuns.length };
    summary.deadlineReached = counters.deadlineReached || summary.continuation.deadlineReached || d.timing.deadlineReached;
    d.timing.deadlineReached = summary.deadlineReached;
  } catch (error) {
    summary.stepFailed = true; persistenceError(error);
  } finally {
    cancelRenewal?.();
    if (renewing != null) { try { await renewing; } catch { /* counted by the renewal itself */ } }
    if (lease != null && access?.status === "enabled" && leaseState !== "lost") {
      try { await access.lease?.releaseLease(lease); d.lease.released++; } catch (error) { d.lease.releaseErrors++; persistenceError(error); }
    }
    sync();
    if (access?.status === "enabled") { try { await access.close(); } catch { summary.closeFailed = true; } }
    d.timing.elapsedMs = Math.round(mono() - t0);
  }
  return { resumedRuns, summary };
}

function discount(counts: Record<string, number>, key: string, by: number) {
  if (by <= 0 || counts[key] == null) return;
  counts[key] = Math.max(0, counts[key]! - by);
  if (counts[key] === 0) delete counts[key];
}
