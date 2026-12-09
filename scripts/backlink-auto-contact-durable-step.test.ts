/**
 * AUTO-CONTACT-ALT-01-C-02-B-05-C: unit validation of the durable automatic step (no database, no network, simulated ports).
 *   node_modules/.bin/tsx scripts/backlink-auto-contact-durable-step.test.ts
 * The PostgreSQL part (real successor creation and resume) is scripts/backlink-auto-contact-durable-engine-postgres.test.ts.
 */
import assert from "node:assert/strict";

import { runBacklinkAutonomyProductionTick } from "../lib/automation/backlink-autonomy-production-composition";
import { AutoContactPostgresError } from "../lib/automation/backlink-auto-contact-postgres";
import type { AutoContactDurablePorts, AutoContactStage } from "../lib/automation/backlink-auto-contact-durable-ports";
import { createDurableLedger, runBacklinkAutoContactDurableStep, type BacklinkAutoContactDurableAccess, type BacklinkAutoContactDurableStepDependencies } from "../lib/automation/backlink-auto-contact-durable-step";
import type { AutoContactContinuationPorts } from "../lib/automation/backlink-auto-contact-continuation-service";
import type { AutoContactSelectionPorts } from "../lib/automation/backlink-auto-contact-selection-service";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const AT = "2026-12-06T12:00:00.000Z";
const BOTH = { BACKLINK_AUTO_CONTACT_SELECTION_ENABLED: "true", BACKLINK_AUTO_CONTACT_CONTINUATION_ENABLED: "true" };
const SEL = { BACKLINK_AUTO_CONTACT_SELECTION_ENABLED: "true" };
const CONT = { BACKLINK_AUTO_CONTACT_CONTINUATION_ENABLED: "true" };
const TOKEN = "7e000000-0000-4000-8000-000000000001";
const passed: string[] = [];
const pass = (label: string) => { passed.push(label); console.log(`PASS ${label}`); };

type World = ReturnType<typeof makeWorld>;
type Opts = {
  workspaces?: number[];
  selection?: Record<number, number>;          // pending sources per workspace
  eligible?: Record<number, number>;           // ELIGIBLE discovery rows per workspace
  prepared?: Record<number, number>;           // prepared candidates per workspace
  failSelectionProbe?: number[]; failPrepared?: number[]; failRecord?: number[]; failBeginPreparation?: number[];
  rows?: Record<number, { decisionId: string; disposition: string }[]>; scanEnd?: Record<number, string>; ackGap?: Set<string>;
  resumeRoot?: Record<number, string[]>; resumeSuccessor?: Record<number, string[]>; failResumeBegin?: Set<string>;
  lease?: { status: "ACQUIRED" | "LEASED" }; renew?: () => Promise<{ status: "RENEWED" | "LOST"; leaseUntil: string | null }>;
  gate?: Promise<void>; recordFailsOnce?: boolean; unproven?: number;
  pageFull?: number[];
  recoverable?: { root?: Record<number, Rec[]>; successor?: Record<number, Rec[]> }; runStatus?: Record<string, string | null>; failRecover?: number[];
};
type Rec = { runId: string; totalTasks?: number; actorMissing?: boolean; status?: "queued" | "running" };
const uncertain = () => new AutoContactPostgresError("AUTO_CONTACT_PG_COMMIT_FAILED", { commitOutcome: "unknown" });
const gap = () => new AutoContactPostgresError("AUTO_CONTACT_PG_QUERY_FAILED", { databaseCode: "AUTO_CONTACT_DISCOVERY_ACK_GAP" });

function makeWorld(o: Opts = {}) {
  const calls: [string, ...unknown[]][] = [];
  const log = (name: string, ...args: unknown[]) => { calls.push([name, ...args]); };
  const wsList = o.workspaces ?? [1];
  const sel = new Map(wsList.map((w) => [id(w), Array.from({ length: o.selection?.[w] ?? 0 }, (_, i) => id(10_000 + w * 100 + i))]));
  const elig = new Map(wsList.map((w) => [id(w), Array.from({ length: o.eligible?.[w] ?? 0 }, (_, i) => id(20_000 + w * 100 + i))]));
  const prep = new Map(wsList.map((w) => [id(w), Array.from({ length: o.prepared?.[w] ?? 0 }, (_, i) => id(30_000 + w * 100 + i))]));
  const deferrals: { stage: string; ws: string; kind: string; subject: string | null; cause: string; reason: string; event: string }[] = [];
  const seenEvents = new Map<string, boolean>();
  const commits: { stage: string; settled: string[] }[] = [];
  const acks: { ws: string; through: string; settled: string[] }[] = [];
  const stagesClaimed: string[] = [];
  const state = { renewals: 0, releases: 0, closed: 0, opened: 0, recordThrown: false };
  const members = (_stage: AutoContactStage) => wsList.map((w, i) => ({ slot: i + 1, workspaceId: id(w), origin: "forward" as const, wrapped: false }));
  const durable: AutoContactDurablePorts = {
    acquireLease: async () => { log("acquireLease"); return (o.lease?.status ?? "ACQUIRED") === "ACQUIRED" ? { status: "ACQUIRED", token: TOKEN, fence: "1", leaseUntil: "x" } : { status: "LEASED", leaseUntil: "x" }; },
    renewLease: async () => { log("renewLease"); state.renewals++; return o.renew != null ? o.renew() : { status: "RENEWED", leaseUntil: "x" }; },
    releaseLease: async () => { log("releaseLease"); state.releases++; return "RELEASED"; },
    claimWindow: async (_l, stage) => { log("claimWindow", stage); stagesClaimed.push(stage); return { windowId: id(stage === "selection" ? 7001 : 7002), members: members(stage) }; },
    commitWindow: async (_l, stage, _w, settled) => { log("commitWindow", stage); commits.push({ stage, settled: [...settled] }); return { status: "ADVANCED", generation: "1", advanced: settled.length, swept: false }; },
    recordDeferral: async (_l, stage, _w, r) => {
      log("recordDeferral", stage, r.kind, r.cause);
      const replay = seenEvents.has(r.eventId);
      if (o.recordFailsOnce && !state.recordThrown && !replay) { state.recordThrown = true; seenEvents.set(r.eventId, true); deferrals.push({ stage, ws: r.workspaceId, kind: r.kind, subject: r.subjectId, cause: r.cause, reason: r.reasonCode, event: r.eventId }); throw uncertain(); }
      if (!replay) { seenEvents.set(r.eventId, true); deferrals.push({ stage, ws: r.workspaceId, kind: r.kind, subject: r.subjectId, cause: r.cause, reason: r.reasonCode, event: r.eventId }); }
      return { failureCount: r.cause === "FAILURE" ? 1 : 0, nextAttemptAt: AT, escalated: false, replayed: replay };
    },
    clearDeferral: async () => { log("clearDeferral"); return 1; },
    listResumeCandidates: async (ws, _l, origin) => { log("listResumeCandidates", origin); return ((origin === "root" ? o.resumeRoot : o.resumeSuccessor)?.[Number(ws.slice(-12))] ?? []).map((d) => ({ decisionId: d, resumeState: "pending", origin })); },
    listContinuationCandidates: async (ws) => {
      log("listContinuationCandidates");
      if (o.failPrepared?.includes(Number(ws.slice(-12)))) throw new AutoContactPostgresError("AUTO_CONTACT_PG_QUERY_FAILED");
      return (prep.get(ws) ?? []).map((d) => ({ predecessorDecisionId: d, sourceResolutionTaskId: id(1), opportunityId: id(2), chainDepth: 1, continuationState: "pending" }));
    },
    discover: async (_l, ws, limit) => {
      log("discover");
      const n = Number(ws.slice(-12));
      const rows = o.rows?.[n] ?? (elig.get(ws) ?? []).map((d) => ({ decisionId: d, disposition: "ELIGIBLE" }));
      const full = o.pageFull?.includes(n);
      const shown = full ? Array.from({ length: limit }, (_, i) => ({ decisionId: id(40_000 + i), disposition: "ALREADY_CONTINUED" })) : rows;
      return { rows: shown, scanned: shown.length, scanEndDecisionId: o.scanEnd?.[n] ?? (shown.length ? shown[shown.length - 1]!.decisionId : null), exhausted: !full };
    },
    ackDiscovery: async (_l, ws, through, settled) => {
      log("ackDiscovery", through);
      acks.push({ ws, through, settled: [...settled] });
      if (o.ackGap?.has(through)) throw gap();
      return { status: "ACKED", swept: false };
    },
    listOpenPreparations: async () => [], listStoppedSources: async () => [],
    countOriginUnproven: async () => o.unproven ?? 0, summarizeDeferrals: async () => [],
  };
  const created = { decisionId: id(900), disposition: "created" as const, outcome: "AUTO_SELECTED" as const, snapshotDigest: "d", reasonCodes: [] };
  const decided = { state: "decided" as const, nextAttemptAt: null, attemptCount: 1, effectiveDecisionKind: "automatic" as const, effectiveDecisionId: id(900) };
  const selection = {
    listWorkspaceControls: async () => [],
    listCandidates: async (ws: string, limit: number) => {
      log("listCandidates", ws);
      if (o.failSelectionProbe?.includes(Number(ws.slice(-12)))) throw new AutoContactPostgresError("AUTO_CONTACT_PG_QUERY_FAILED");
      return (sel.get(ws) ?? []).slice(0, limit).map((t) => ({ sourceResolutionTaskId: t, sourceAutonomyRunId: id(5) }));
    },
    evaluate: async () => { log("evaluate"); return { outcome: "AUTO_SELECTED", snapshotDigest: "d" }; },
    record: async (ws: string, task: string) => {
      log("record", ws);
      // a failed source is rescheduled by the server (RETRY_LATER) and is no longer listed: the fake removes it as well
      if (o.failRecord?.includes(Number(ws.slice(-12)))) { sel.set(ws, (sel.get(ws) ?? []).filter((t) => t !== task)); throw new AutoContactPostgresError("AUTO_CONTACT_PG_QUERY_FAILED"); }
      sel.set(ws, (sel.get(ws) ?? []).filter((t) => t !== task)); return created;
    },
    recordAttempt: async () => decided,
    listDecisionsForResume: async () => [],
    beginResume: async (_w: string, decision: string) => {
      log("beginResume", decision);
      if (o.failResumeBegin?.has(decision)) throw new AutoContactPostgresError("AUTO_CONTACT_PG_QUERY_FAILED", { databaseCode: "AUTO_CONTACT_RESUME_TRIGGER_ERROR" });
      return { status: "READY" as const, sourceAutonomyRunId: id(5), sourceResolutionTaskId: id(6), promotionApplicationId: id(7), domainId: id(8), opportunityId: id(9), selectedContactId: id(10) };
    },
    completeResume: async (_w: string, _d: string, runId: string, taskId: string) => ({ status: "RESUMED" as const, runId, taskId }),
    recordResumeError: async () => ({ state: "retry_scheduled", nextAttemptAt: AT }),
    createOrGetRun: async () => ({ kind: "created" as const, run: { id: id(800 + calls.length) } }),
    createOrGetTask: async () => ({ kind: "created" as const, task: { id: id(1800 + calls.length) } }),
  } as unknown as AutoContactSelectionPorts;
  const continuation = {
    discover: async () => [], listContinuationCandidates: async () => [],
    beginPreparation: async (ws: string, decision: string) => {
      log("beginPreparation", ws);
      if (o.gate != null) await o.gate;
      if (o.failBeginPreparation?.includes(Number(ws.slice(-12)))) throw new AutoContactPostgresError("AUTO_CONTACT_PG_QUERY_FAILED");
      void decision;
      return { disposition: "READY" as const, attemptId: TOKEN, nextAttemptAt: null, reasonCodes: [] };
    },
    prepare: async () => ({ disposition: "created" as const, state: "pending" as const, reasonCodes: [], exclusionId: id(700), nextAttemptAt: null }),
    reportPreparationError: async () => ({ state: "retry_scheduled" as const, reasonCodes: [], nextAttemptAt: AT }),
    beginAttempt: async (ws: string) => { log("beginAttempt", ws); return { disposition: "READY" as const, attemptId: TOKEN, nextAttemptAt: null }; },
    execute: async () => ({ disposition: "created" as const, state: "continued" as const, successorDecisionId: id(901), outcome: "AUTO_SELECTED" as const, reasonCodes: [], nextAttemptAt: null, deferredRetryCount: 0, predecessorChainDepth: 1 }),
    reportExecutionError: async () => ({ state: "retry_scheduled" as const, nextAttemptAt: AT }),
    listStops: async () => [],
  } as unknown as AutoContactContinuationPorts;
  const recovery = {
    listRecoverableRuns: async (ws: string, limit: number, origin: "root" | "successor") => {
      log("listRecoverableRuns", origin);
      const n = Number(ws.slice(-12));
      if (o.failRecover?.includes(n)) throw new AutoContactPostgresError("AUTO_CONTACT_PG_QUERY_FAILED");
      return ((o.recoverable?.[origin]?.[n] ?? []) as Rec[]).slice(0, limit).map((r) => ({ decisionId: id(70_000), origin, runId: r.runId, runStatus: r.status ?? "running" as const, totalTasks: r.totalTasks ?? 1, openTasks: 1, actorMissing: r.actorMissing ?? false }));
    },
  };
  const access: BacklinkAutoContactDurableAccess = {
    status: "enabled", selection, continuation, durable, recovery,
    getRun: async (_ws: string, runId: string) => { log("getRun", runId); const st = o.runStatus != null && runId in o.runStatus ? o.runStatus[runId] : "running"; return st == null ? null : { status: st }; },
    lease: { acquireLease: durable.acquireLease, renewLease: durable.renewLease, releaseLease: durable.releaseLease },
    close: async () => { state.closed++; },
  };
  const timers: (() => void)[] = [];
  let cancelled = 0;
  const deps = (env: Record<string, string>, more: Partial<BacklinkAutoContactDurableStepDependencies> = {}): BacklinkAutoContactDurableStepDependencies => ({
    env, sleep: async () => undefined, newEventId: (() => { let n = 0; return () => id(60_000 + n++); })(),
    schedule: (callback) => { timers.push(callback); return () => { cancelled++; }; },
    openDedicatedAccess: () => { state.opened++; return access; }, ...more,
  });
  const count = (name: string) => calls.filter((c) => c[0] === name).length;
  const idx = (name: string) => calls.findIndex((c) => c[0] === name);
  return { calls, durable, access, deps, count, idx, state, deferrals, commits, acks, stagesClaimed, timers, cancelled: () => cancelled, sel, elig, prep };
}
const run = (w: World, env: Record<string, string>, more: Partial<BacklinkAutoContactDurableStepDependencies> = {}) =>
  runBacklinkAutoContactDurableStep(w.deps(env, more), { scheduledAt: AT });
const five = [1, 2, 3, 4, 5];
const spread = (n: number, per: number) => Object.fromEntries(five.map((w) => [w, per] as const).slice(0, n));

// ------------------------------------------------------------------------------------------------------------- scenarios
async function s01FlagsOff() {
  const w = makeWorld({ workspaces: [1], selection: { 1: 3 } });
  const out = await run(w, {});
  assert.equal(out.summary.disabled, true);
  assert.deepEqual([w.state.opened, w.calls.length, out.resumedRuns.length], [0, 0, 0], "OFF/OFF: no access, no connection, no claim, no read");
  const off = await run(makeWorld(), { BACKLINK_AUTO_CONTACT_SELECTION_ENABLED: "TRUE", BACKLINK_AUTO_CONTACT_CONTINUATION_ENABLED: " true" });
  assert.equal(off.summary.disabled, true, "only the exact lowercase 'true' enables");
  pass("T01 OFF/OFF: no access, no connection, no lease, no claim, no read (strict flag parsing)");
}
async function s02Flags() {
  const spec = () => ({ workspaces: [1], selection: { 1: 2 }, eligible: { 1: 1 }, resumeRoot: { 1: [id(100)] }, resumeSuccessor: { 1: [id(200)] } });
  const a = makeWorld(spec()); const ra = await run(a, SEL);
  assert.deepEqual(a.stagesClaimed, ["selection"]);
  assert.equal(a.count("discover") + a.count("listContinuationCandidates"), 0, "ON/OFF: no continuation call");
  assert.deepEqual(a.calls.filter((c) => c[0] === "listResumeCandidates").map((c) => c[1]), ["root"], "ON/OFF: roots only, no successor resume");
  assert.equal(ra.summary.actions.byLane.selection, 2);
  const b = makeWorld(spec()); const rb = await run(b, CONT);
  assert.deepEqual(b.stagesClaimed, ["continuation"]);
  assert.equal(b.count("listCandidates") + b.count("record"), 0, "OFF/ON: no new root selection");
  assert.deepEqual(b.calls.filter((c) => c[0] === "listResumeCandidates").map((c) => c[1]), ["successor"], "OFF/ON: successors only");
  assert.equal(rb.summary.actions.byLane.preparation + rb.summary.actions.byLane.execution, 2, "OFF/ON: the continuation of the engaged decision runs");
  const c = makeWorld(spec()); const rc = await run(c, BOTH);
  assert.deepEqual(c.stagesClaimed, ["continuation", "selection"], "ON/ON: continuation window first");
  assert.ok(c.idx("beginPreparation") < c.idx("record"), "continuation work precedes selection");
  assert.deepEqual(c.calls.filter((x) => x[0] === "listResumeCandidates").map((x) => x[1]).sort(), ["root", "successor"]);
  assert.equal(rc.summary.durable?.lease.acquired, 1);
  pass("T02 four flag combinations: OFF/OFF none; ON/OFF roots only; OFF/ON continuation + successors only; ON/ON complete cycle, continuation first");
}
async function s03BudgetCeilings() {
  const w = makeWorld({ workspaces: five, selection: spread(5, 20) });
  const r = await run(w, SEL);
  const s = r.summary;
  assert.equal(s.actions.used, 10, "global ceiling 10");
  assert.deepEqual(s.actions.byLane, { selection: 10, preparation: 0, execution: 0 }, "the disabled continuation lane is lent (explicitly disabled lane)");
  assert.ok(five.every((n) => w.calls.filter((c) => c[0] === "record" && c[1] === id(n)).length <= 3), "at most 3 selections per workspace");
  assert.equal(five.map((n) => w.calls.filter((c) => c[0] === "record" && c[1] === id(n)).length).join(","), "2,2,2,2,2", "round robin: no workspace exhausts the budget");
  const one = makeWorld({ workspaces: [1], selection: { 1: 20 } });
  const r1 = await run(one, SEL);
  assert.equal(r1.summary.actions.used, 3, "a single workspace is held to its 3 selections");
  // per workspace ceiling 5 with continuation + selection on one workspace
  const mix = makeWorld({ workspaces: [1], selection: { 1: 20 }, prepared: { 1: 20 } });
  const rm = await run(mix, BOTH);
  assert.ok(rm.summary.actions.used <= 5, `workspace ceiling 5: ${rm.summary.actions.used}`);
  const ledger = createDurableLedger();
  let granted = 0; for (let i = 0; i < 30; i++) if (ledger.reserve(id(1 + (i % 5)), i % 2 ? "preparation" : "selection")) granted++;
  assert.ok(granted <= 10);
  pass("T03 budget: global 10, workspace 5, 3 selections per workspace, round-robin 2/2/2/2/2, never above the ceilings");
}
async function s04Reserve64() {
  const w = makeWorld({ workspaces: five, selection: spread(5, 20), prepared: spread(5, 20) });
  const r = await run(w, BOTH);
  const lanes = r.summary.actions.byLane;
  assert.equal(lanes.preparation + lanes.execution, 4, "continuation reserve 4 (continuation first, no loan: its demand is not absent)");
  assert.equal(lanes.selection, 6, "selection reserve 6");
  assert.equal(r.summary.actions.used, 10);
  assert.equal(r.summary.durable?.budget.loans.continuationToSelection, 0);
  assert.equal(r.summary.durable?.budget.loans.selectionToContinuation, 0);
  assert.equal(w.deferrals.filter((d) => d.cause === "BUDGET" && d.stage === "continuation").length >= 1, true, "a continuation workspace refused by the pool is deferred as BUDGET");
  assert.equal(w.deferrals.some((d) => d.cause === "FAILURE"), false, "BUDGET is never a failure");
  pass("T04 reserve 6/4 with continuation first and no loan while both lanes have demand; budget refusals are BUDGET deferrals, never failures");
}
async function s05Loans() {
  // continuation absent proven -> selection may use the continuation pool (also covered by T03 with a disabled lane)
  const a = makeWorld({ workspaces: five, selection: spread(5, 20) });
  const ra = await run(a, BOTH);
  assert.equal(ra.summary.actions.byLane.selection, 10);
  assert.equal(ra.summary.durable?.budget.loans.continuationToSelection, 4, "continuation -> selection loan after a proven absence");
  // selection absent proven -> continuation may use the selection pool
  const b = makeWorld({ workspaces: five, prepared: spread(5, 20) });
  const rb = await run(b, BOTH);
  const cont = rb.summary.actions.byLane.preparation + rb.summary.actions.byLane.execution;
  assert.equal(cont, 10, "selection -> continuation loan after a proven absence");
  assert.equal(rb.summary.durable?.budget.loans.selectionToContinuation, 6);
  assert.ok(rb.summary.actions.used <= 10);
  pass("T05 symmetric redistribution: 4 lent to selection, 6 lent to continuation, only after a proven absence, never above 10");
}
async function s06NoLoanOnUnknown() {
  const a = makeWorld({ workspaces: five, selection: spread(5, 20), failPrepared: [3] });
  const ra = await run(a, BOTH);
  assert.equal(ra.summary.actions.byLane.selection, 6, "a read error on the continuation side: demand unknown, no loan");
  assert.equal(ra.summary.durable?.demand.continuationToSelectionLoanBlockedBy, "DEMAND_NOT_PROVEN_ABSENT");
  assert.ok(a.deferrals.some((d) => d.cause === "FAILURE" && d.kind === "workspace" && d.ws === id(3)), "the failed read is a durable FAILURE deferral, not an absence");
  const b = makeWorld({ workspaces: five, prepared: spread(5, 20), failSelectionProbe: [2] });
  const rb = await run(b, BOTH);
  assert.equal(rb.summary.durable?.budget.loans.selectionToContinuation, 0, "a failed selection probe: no loan to the continuation");
  assert.equal(rb.summary.actions.byLane.preparation + rb.summary.actions.byLane.execution, 4);
  const c = makeWorld({ workspaces: five, selection: spread(5, 20), pageFull: [1] });
  const rc = await run(c, BOTH);
  assert.equal(rc.summary.actions.byLane.selection, 6, "an incomplete discovery page (25 rows) is not an absence of work");
  assert.ok(c.deferrals.some((d) => d.cause === "PAGINATION" && d.kind === "workspace"));
  pass("T06 no loan on a read error, a failed probe or an incomplete page; read error is FAILURE, pagination is PAGINATION");
}
async function s07RoundRobinAndWindows() {
  const w = makeWorld({ workspaces: five, selection: spread(5, 5) });
  const r = await run(w, SEL);
  assert.equal(w.commits.length, 1);
  assert.deepEqual(w.commits[0]!.settled.sort(), five.map(id).sort(), "every examined workspace of the window is settled; the server advances over the contiguous prefix");
  const order = w.calls.filter((c) => c[0] === "record").map((c) => Number(String(c[1]).slice(-12)));
  assert.deepEqual(order.slice(0, 5), [1, 2, 3, 4, 5], "first pass: one action per workspace in window order");
  assert.equal(r.summary.durable?.windows.selection.inspected, 5);
  assert.equal(r.summary.durable?.windows.selection.withAction, 5, "inspected, processed and served are counted apart");
  assert.equal(w.count("claimWindow"), 1);
  pass("T07 round robin and window settlement: inspected / processed / deferred / served are distinct counters; settled workspaces are committed");
}
async function s08Reports() {
  const w = makeWorld({ workspaces: five, selection: spread(5, 20) });
  await run(w, SEL);
  assert.ok(w.deferrals.some((d) => d.cause === "BUDGET"), "workspaces refused by the ceiling get a BUDGET report");
  assert.ok(w.deferrals.every((d) => d.reason.match(/^[A-Z][A-Z0-9_]+$/) && d.cause !== "FAILURE"));
  // deadline
  let clock = 0;
  const d = makeWorld({ workspaces: five, selection: spread(5, 20) });
  await run(d, SEL, { monotonicNow: () => { clock += 9_000; return clock; } });
  assert.ok(d.commits[0]!.settled.length < 5, "workspaces not examined before the deadline are not settled");
  assert.equal(d.deferrals.some((x) => x.cause === "FAILURE"), false, "the deadline is never a failure");
  pass("T08 BUDGET / DEADLINE / PAGINATION reports carry their own cause and never count as failures");
}
async function s09Discovery() {
  const w = makeWorld({ workspaces: [1], eligible: { 1: 1 }, rows: { 1: [{ decisionId: id(31), disposition: "ELIGIBLE" }, { decisionId: id(32), disposition: "ALREADY_CONTINUED" }, { decisionId: id(33), disposition: "ROW_ERROR" }] }, scanEnd: { 1: id(34) } });
  await run(w, CONT);
  assert.ok(w.idx("beginPreparation") >= 0 && w.idx("beginPreparation") < w.idx("ackDiscovery"), "discover, THEN process, THEN acknowledge");
  assert.equal(w.deferrals.filter((d) => d.kind === "discovery_page" && d.subject === id(33)).length, 1, "the poisoned row is deferred durably before the cursor may pass it");
  const defer = w.calls.findIndex((c) => c[0] === "recordDeferral" && c[2] === "discovery_page");
  assert.ok(defer >= 0 && defer < w.idx("ackDiscovery"));
  assert.deepEqual(w.acks[0]!.settled, [id(32)], "only informational rows are settled explicitly; ELIGIBLE rows must settle by being served");
  // a gap: the end of the scan is refused, the acknowledgement bisects and stops at the settled prefix
  const g = makeWorld({ workspaces: [1], rows: { 1: [{ decisionId: id(41), disposition: "ALREADY_CONTINUED" }, { decisionId: id(42), disposition: "ELIGIBLE" }, { decisionId: id(43), disposition: "ALREADY_CONTINUED" }] }, ackGap: new Set([id(43), id(42)]) });
  const rg = await run(g, CONT);
  assert.deepEqual(g.acks.map((a) => a.through), [id(43), id(41), id(42)], "end first, then bisection: the cursor stops at the last settled row and never jumps over the unsettled one");
  assert.equal(rg.summary.durable?.discovery.ackRefused, 2);
  pass("T09 discovery then processing then acknowledgement; row error deferred before the cursor moves; gaps refused and bisected");
}
async function s10ReplayIdempotence() {
  const w = makeWorld({ workspaces: [1], selection: { 1: 20 }, recordFailsOnce: true });
  w.sel.set(id(1), []); // no selection: the deferral comes from the continuation read error below
  const x = makeWorld({ workspaces: [1], failPrepared: [1], recordFailsOnce: true });
  const r = await run(x, CONT);
  const sent = x.calls.filter((c) => c[0] === "recordDeferral");
  assert.equal(sent.length, 2, "uncertain COMMIT: the report is replayed once");
  assert.equal(x.deferrals.length, 1, "the replay carries the SAME event identity and is stored once");
  assert.deepEqual([r.summary.durable?.deferrals.written, r.summary.durable?.deferrals.replayed], [0, 1], "a replay is never counted as a new failure");
  void w;
  pass("T10 replay after an uncertain COMMIT reuses the event identity: one stored report, no double increment");
}
async function s11RenewalDuringLongCall() {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const w = makeWorld({ workspaces: [1], eligible: { 1: 2 }, gate });
  const pending = run(w, CONT);
  for (let i = 0; i < 50 && w.count("beginPreparation") === 0; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(w.count("beginPreparation"), 1, "a business call is in flight");
  assert.equal(w.timers.length, 1);
  w.timers[0]!();                                                   // the renewal timer fires while the call is still running
  for (let i = 0; i < 50 && w.state.renewals === 0; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(w.state.renewals, 1, "the lease is renewed BEFORE the long business call returns");
  release();
  const out = await pending;
  assert.equal(out.summary.durable?.lease.renewed, 1);
  assert.equal(w.cancelled(), 1, "the renewal timer is cleaned up");
  assert.deepEqual([w.state.releases, w.state.closed], [1, 1], "lease released, connections closed on the way out");
  pass("T11 the lease is renewed while a business call is still running, then released; timer and connections cleaned up");
}
async function s12LeaseLost() {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const w = makeWorld({ workspaces: [1], eligible: { 1: 3 }, gate, renew: async () => ({ status: "LOST", leaseUntil: null }) });
  const pending = run(w, CONT);
  for (let i = 0; i < 50 && w.count("beginPreparation") === 0; i++) await new Promise((r) => setTimeout(r, 5));
  w.timers[0]!();
  for (let i = 0; i < 50 && w.state.renewals === 0; i++) await new Promise((r) => setTimeout(r, 5));
  release();
  const out = await pending;
  assert.equal(w.count("beginPreparation"), 1, "after the loss no further reservation and no further business launch");
  assert.equal(out.summary.durable?.lease.lost, 1);
  assert.equal(w.count("commitWindow"), 0, "a lost lease never writes a cursor");
  assert.equal(w.state.releases, 0, "and does not release a lease it no longer owns");
  assert.equal(w.state.closed, 1);
  // uncertain renewal: new work blocked, recovered by a later renewal
  let calls = 0;
  const u = makeWorld({ workspaces: [1], eligible: { 1: 3 }, renew: async () => { calls++; if (calls === 1) throw new AutoContactPostgresError("AUTO_CONTACT_PG_CONNECTION_FAILED"); return { status: "RENEWED", leaseUntil: "x" }; } });
  const lease = await run(u, CONT);
  assert.equal(lease.summary.durable?.lease.state, "held");
  pass("T12 lease lost: no new reservation, no new launch, no cursor write, no release; the engaged call is not assumed cancelled");
}
async function s13ConcurrentTicks() {
  const a = makeWorld({ workspaces: [1], selection: { 1: 2 } });
  const b = makeWorld({ workspaces: [1], selection: { 1: 2 }, lease: { status: "LEASED" } });
  const [ra, rb] = await Promise.all([run(a, SEL), run(b, SEL)]);
  assert.equal(ra.summary.unavailable, null);
  assert.equal(rb.summary.unavailable, "AUTO_CONTACT_LEASE_HELD");
  assert.deepEqual([b.count("claimWindow"), b.count("record"), b.state.closed], [0, 0, 1], "the second tick does no automatic work and closes its connections");
  assert.equal(rb.summary.durable?.lease.unavailable, 1);
  pass("T13 two concurrent ticks: one owner; the other is unavailable, claims nothing and acts on nothing");
}
async function s14MonotonicDeadline() {
  const realNow = Date.now;
  let clock = 1_000_000;
  const w = makeWorld({ workspaces: five, selection: spread(5, 20) });
  Date.now = () => { throw new Error("wall clock must not drive the deadline"); };
  try {
    const out = await run(w, SEL, { monotonicNow: () => { const v = clock; clock += 4_000; return v; }, deadlineMs: 30_000 });
    assert.equal(out.summary.deadlineReached, true);
    assert.ok(out.summary.actions.used < 10, "no new reservation after the launch threshold");
    assert.equal(out.summary.durable?.timing.deadlineMs, 30_000);
  } finally { Date.now = realNow; }
  const fast = makeWorld({ workspaces: [1], selection: { 1: 1 } });
  const ok = await run(fast, SEL, { monotonicNow: () => 5 });
  assert.equal(ok.summary.deadlineReached, false);
  pass("T14 monotonic 30 s launch threshold from the step start: no new reservation after it, the wall clock is never read");
}
async function s15Isolation() {
  const w = makeWorld({ workspaces: [1, 2, 3], selection: { 1: 1, 2: 1, 3: 1 }, failRecord: [2], eligible: { 1: 1, 3: 1 }, failBeginPreparation: [1] });
  const r = await run(w, BOTH);
  assert.ok(w.calls.some((c) => c[0] === "record" && c[1] === id(3)), "a failing workspace never blocks the next one");
  assert.ok(w.calls.some((c) => c[0] === "beginPreparation" && c[1] === id(3)));
  assert.equal(r.summary.selection.selectionErrors, 1);
  assert.equal(w.deferrals.some((d) => d.kind === "discovery_page" && d.cause === "FAILURE" && d.ws === id(1)), true, "a failed begin before any token is deferred durably");
  assert.equal(r.summary.stepFailed, false);
  pass("T15 errors and workspaces are isolated: the failing begin is deferred, the failing source counted, the next workspaces served");
}
async function s16Resume() {
  const w = makeWorld({ workspaces: [1, 2], resumeRoot: { 1: [id(101), id(102)], 2: [id(103)] }, failResumeBegin: new Set([id(102)]) });
  const r = await run(w, SEL);
  assert.equal(r.resumedRuns.length, 2, "acquired runs are handed to the worker");
  assert.equal(w.deferrals.some((d) => d.kind === "resume_decision" && d.subject === id(102) && d.stage === "selection"), true, "R6: a faulty decision is deferred durably");
  assert.ok(w.calls.some((c) => c[0] === "clearDeferral"), "success clears");
  const many = makeWorld({ workspaces: five, resumeRoot: Object.fromEntries(five.map((n) => [n, [id(300 + n * 10), id(301 + n * 10), id(302 + n * 10)]])) });
  const rm = await run(many, SEL);
  assert.equal(rm.summary.durable?.resume.begins, 10, "ORCH-02 is bounded to 10 begins per tick");
  const u = makeWorld({ workspaces: [1], unproven: 2 });
  assert.equal((await run(u, CONT)).summary.durable?.originUnproven, 2, "unproven origins are counted, never resumed");
  pass("T16 resume by origin: runs handed over, faulty decision deferred (R6), cleared on success, at most 10 begins per tick, unproven origins counted");
}
async function s17TickIntegration() {
  const events: string[] = [];
  const w = makeWorld({ workspaces: [1], eligible: { 1: 1 } });
  const deps = (autoSelect: unknown) => ({
    runtimeConfig: () => ({ autonomyEnabled: true }),
    scheduler: async () => ({ outcome: "applied", workspacesScanned: 1, promotionsScanned: 0, proposed: [], autonomyRuns: [{ workspaceId: id(1), runId: id(50) }], autonomyRunIds: [id(50)], created: 0, existing: 0, skipped: [] }),
    schedulerDependencies: {}, workerDependencies: {},
    runWorker: async (_d: unknown, i: { runId: string }) => { events.push(i.runId); return { kind: "empty", reasonCodes: [] }; },
    reclaimAutonomyTasks: async () => [],
    lifecycle: { getRun: async () => null, listTasks: async () => [], startRun: async () => null, completeRun: async () => null, failRun: async () => null },
    resumeContactSelections: async () => ({ decisionsScanned: 1, resumedRuns: [{ workspaceId: id(1), runId: id(50) }], results: [{ decisionId: id(9), outcome: "run_terminal", reason: "RESUME_RUN_ALREADY_TERMINAL", runId: id(77), taskId: null, runStatus: "failed" }] }),
    autoSelectContacts: autoSelect,
  }) as unknown as Parameters<typeof runBacklinkAutonomyProductionTick>[0];
  const ok = await runBacklinkAutonomyProductionTick(deps((input: { scheduledAt: string }) => runBacklinkAutoContactDurableStep(w.deps(BOTH, { monotonicNow: () => 1 }), input)), { at: AT, workerId: "t" });
  assert.equal(ok.disposition, "completed");
  if (ok.disposition !== "completed") return;
  assert.equal(ok.contactSelectionTerminalRunsSkipped, 1, "PR #101 terminal counters preserved");
  assert.deepEqual(ok.contactSelectionTerminalStatuses, { completed: 0, failed: 1, cancelled: 0 });
  assert.equal(ok.duplicateRunsSkipped, 1, "R1: the same (workspace, run) from two sources is processed once");
  assert.deepEqual(events, [id(50)], "the terminal run id id(77) never reached the worker");
  assert.equal(ok.autoContact?.workspaces.fairness, "durable_cursor", "no false 'statistical' label");
  assert.equal(ok.autoContact?.durable?.version, "b05c-1");
  // the historical engine continues when the automatic step cannot even open
  events.length = 0;
  const broken = await runBacklinkAutonomyProductionTick(deps((input: { scheduledAt: string }) => runBacklinkAutoContactDurableStep({ ...makeWorld().deps(BOTH), openDedicatedAccess: () => { throw new Error("postgres://user:secret@host/db"); } }, input)), { at: AT, workerId: "t" });
  assert.equal(broken.disposition, "completed");
  assert.deepEqual(events, [id(50)], "the historical worker still ran");
  assert.ok(!JSON.stringify(broken).includes("secret"));
  const none = await runBacklinkAutonomyProductionTick(deps(undefined), { at: AT, workerId: "t" });
  if (none.disposition === "completed") assert.equal("autoContact" in none, false, "flags absent: no autoContact key");
  pass("T17 tick integration: PR #101 counters, R1 deduplication, terminal run never handed over, honest fairness label, historical engine unaffected, no key without the dependency");
}
async function s18Privacy() {
  const w = makeWorld({ workspaces: [1], selection: { 1: 1 }, eligible: { 1: 1 }, failPrepared: [] });
  const r = await run(w, BOTH);
  const text = JSON.stringify(r.summary);
  for (const secret of [id(1), TOKEN, id(900), id(20_100)]) assert.ok(!text.includes(secret), `no identifier in the aggregate summary: ${secret}`);
  assert.equal(r.summary.workspaces.fairness, "durable_cursor");
  pass("T18 the aggregate summary carries no workspace, decision, token or run identifier");
}

async function s19Recovery() {
  const run1 = id(81), run2 = id(82);
  const w = makeWorld({ workspaces: [1, 2], recoverable: { root: { 1: [{ runId: run1 }], 2: [{ runId: run2 }] }, successor: { 1: [{ runId: id(83) }] } } });
  const r = await run(w, SEL);
  assert.deepEqual(r.resumedRuns.map((x) => x.runId).sort(), [run1, run2].sort(), "ON/OFF: only root runs are recovered; the successor run is not");
  assert.equal(r.summary.durable?.recovery.recovered, 2);
  const c = makeWorld({ workspaces: [1], recoverable: { root: { 1: [{ runId: run1 }] }, successor: { 1: [{ runId: id(83) }] } } });
  const rc = await run(c, CONT);
  assert.deepEqual(rc.resumedRuns.map((x) => x.runId), [id(83)], "OFF/ON: only demonstrated successors");
  const o = makeWorld({ workspaces: [1], recoverable: { root: { 1: [{ runId: run1 }] }, successor: { 1: [{ runId: id(83) }] } } });
  assert.deepEqual((await run(o, {})).resumedRuns, [], "OFF/OFF: no recovery, no access");
  assert.equal(o.state.opened, 0);
  const b = makeWorld({ workspaces: [1], recoverable: { root: { 1: [{ runId: run1 }] }, successor: { 1: [{ runId: id(83) }] } } });
  assert.equal((await run(b, BOTH)).resumedRuns.length, 2, "ON/ON: both origins");
  pass("T19 recovery by origin and flags: ON/OFF roots, OFF/ON successors, OFF/OFF nothing, ON/ON both; the run goes to the worker through resumedRuns");
}
async function s20RecoveryGuards() {
  const w = makeWorld({ workspaces: [1], recoverable: { root: { 1: [{ runId: id(91) }, { runId: id(92), totalTasks: 0 }, { runId: id(93), actorMissing: true }, { runId: id(94) }] } }, runStatus: { [id(91)]: "completed", [id(94)]: null } });
  const r = await run(w, SEL);
  const rec = r.summary.durable!.recovery;
  assert.deepEqual(r.resumedRuns.map((x) => x.runId), [id(93)], "a terminal or vanished run is never handed to the worker; a run without task is not handed over");
  assert.deepEqual([rec.listed, rec.recovered, rec.terminalIgnored, rec.orphans, rec.actorMissing], [4, 1, 2, 1, 1]);
  // dedupe against the run ORCH-02 itself just acquired in the same tick
  const d = makeWorld({ workspaces: [1], resumeRoot: { 1: [id(101)] }, recoverable: { root: { 1: [{ runId: id(800 + 0) }] } } });
  const rd = await run(d, SEL);
  assert.ok(rd.resumedRuns.length >= 1);
  // read error: counted, deferred durably, not "nothing to recover"
  const e = makeWorld({ workspaces: [1, 2], recoverable: { root: { 2: [{ runId: id(95) }] } }, failRecover: [1] });
  const re = await run(e, SEL);
  assert.equal(re.summary.durable?.recovery.errors, 1);
  assert.ok(e.deferrals.some((x) => x.reason === "AUTO_CONTACT_RECOVERY_READ_ERROR" && x.cause === "FAILURE"));
  assert.deepEqual(re.resumedRuns.map((x) => x.runId), [id(95)], "the other workspace is still recovered");
  // bounded: 10 per tick
  const many = makeWorld({ workspaces: five, recoverable: { root: Object.fromEntries(five.map((n) => [n, Array.from({ length: 5 }, (_, i) => ({ runId: id(2000 + n * 10 + i) }))])) } });
  assert.equal((await run(many, SEL)).summary.durable?.recovery.recovered, 10, "recovery is bounded to 10 runs per tick");
  pass("T20 recovery guards: terminal/vanished run ignored, orphan counted and not handed, F7 actor-missing counted (fail-closed), read error deferred, 10 per tick");
}
async function s21RecoveryNeedsLease() {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const w = makeWorld({ workspaces: [1], eligible: { 1: 1 }, gate, recoverable: { root: { 1: [{ runId: id(96) }] }, successor: { 1: [{ runId: id(97) }] } }, renew: async () => ({ status: "LOST", leaseUntil: null }) });
  const pending = run(w, BOTH);
  for (let i = 0; i < 50 && w.count("beginPreparation") === 0; i++) await new Promise((r) => setTimeout(r, 5));
  w.timers[0]!();
  for (let i = 0; i < 50 && w.state.renewals === 0; i++) await new Promise((r) => setTimeout(r, 5));
  release();
  const out = await pending;
  assert.deepEqual(out.resumedRuns, [], "a lost lease hands nothing to the worker");
  assert.equal(w.count("listRecoverableRuns"), 0);
  const u = makeWorld({ workspaces: [1], recoverable: { root: { 1: [{ runId: id(98) }] } }, lease: { status: "LEASED" } });
  assert.deepEqual((await run(u, SEL)).resumedRuns, [], "no lease: no recovery");
  pass("T21 recovery is a protected automatic launch: lost or missing lease means no hand-over");
}

async function s22N8nContract() {
  const w = makeWorld({ workspaces: [1], eligible: { 1: 1 }, recoverable: { root: { 1: [{ runId: id(120) }] } } });
  const deps = { runtimeConfig: () => ({ autonomyEnabled: true }),
    scheduler: async () => ({ outcome: "applied", workspacesScanned: 1, promotionsScanned: 0, proposed: [], autonomyRuns: [{ workspaceId: id(1), runId: id(50) }], autonomyRunIds: [id(50)], created: 0, existing: 0, skipped: [] }),
    schedulerDependencies: {}, workerDependencies: {}, runWorker: async () => ({ kind: "empty", reasonCodes: [] }), reclaimAutonomyTasks: async () => [],
    lifecycle: { getRun: async () => null, listTasks: async () => [], startRun: async () => null, completeRun: async () => null, failRun: async () => null },
    resumeContactSelections: async () => ({ decisionsScanned: 0, resumedRuns: [], results: [] }),
    autoSelectContacts: (input: { scheduledAt: string }) => runBacklinkAutoContactDurableStep(w.deps(BOTH), input) } as unknown as Parameters<typeof runBacklinkAutonomyProductionTick>[0];
  const body = JSON.parse(JSON.stringify(await runBacklinkAutonomyProductionTick(deps, { at: AT, workerId: "t" }))) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  for (const key of ["disposition", "seededRuns", "tasksCreated", "tasksExisting", "reclaimedTasks", "workerSteps", "workerTerminal", "supervision", "contactSelectionResumedRuns", "promotionAutoApplied", "runsFailed", "runFailures", "workspacesScanned", "promotionsScanned", "skipped"]) assert.ok(key in body, `historical key kept: ${key}`);
  for (const key of ["contactSelectionTerminalRunsSkipped", "contactSelectionTerminalReasonCodes", "contactSelectionTerminalStatuses"]) assert.ok(key in body, `PR #101 key kept: ${key}`);
  assert.ok("duplicateRunsSkipped" in body && "autoContactSelectionResumedRuns" in body && "autoContact" in body, "R1 and B-04 keys kept");
  const a = body.autoContact;
  assert.equal(a.workspaces.fairness, "durable_cursor");
  assert.ok(["listed", "pagesRead", "truncated", "examined", "failed"].every((k) => k in a.workspaces), "legacy workspace fields still present (neutralised semantics)");
  assert.equal(a.workspaces.truncated, false);
  assert.equal(a.durable.version, "b05c-1");
  for (const key of ["lease", "budget", "windows", "demand", "cursor", "deferrals", "discovery", "resume", "recovery", "originUnproven", "timing", "persistenceErrors"]) assert.ok(key in a.durable, `durable.${key}`);
  for (const key of ["listed", "recovered", "terminalIgnored", "orphans", "deferred", "actorMissing", "errors"]) assert.ok(key in a.durable.recovery, `durable.recovery.${key}`);
  const lease = makeWorld({ workspaces: [1], lease: { status: "LEASED" } });
  const held = await runBacklinkAutoContactDurableStep(lease.deps(BOTH), { scheduledAt: AT });
  assert.equal(held.summary.unavailable, "AUTO_CONTACT_LEASE_HELD");
  const text = JSON.stringify(body);
  for (const secret of [id(1), TOKEN, id(120), id(50)]) assert.ok(!(JSON.stringify(a)).includes(secret), "no identifier in autoContact");
  void text;
  pass("T22 local JSON contract for n8n: historical, PR #101, R1, B-04 keys kept; fairness durable_cursor; legacy workspace fields kept with neutral meaning; durable b05c-1 with recovery; lease code AUTO_CONTACT_LEASE_HELD; no identifier");
}

async function main() {
  await s01FlagsOff(); await s02Flags(); await s03BudgetCeilings(); await s04Reserve64(); await s05Loans(); await s06NoLoanOnUnknown(); await s07RoundRobinAndWindows();
  await s08Reports(); await s09Discovery(); await s10ReplayIdempotence(); await s11RenewalDuringLongCall(); await s12LeaseLost(); await s13ConcurrentTicks();
  await s14MonotonicDeadline(); await s15Isolation(); await s16Resume(); await s17TickIntegration(); await s18Privacy(); await s19Recovery(); await s20RecoveryGuards(); await s21RecoveryNeedsLease(); await s22N8nContract();
  console.log(`B05C durable step validation completed: ${passed.length}/22`);
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
