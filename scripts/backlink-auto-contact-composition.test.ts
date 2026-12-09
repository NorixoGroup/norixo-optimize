/**
 * AUTO-CONTACT-ALT-01-C-02-B-04: composition of the automatic contact step into the Autonomy tick, T-C01-T-C10 and the OD-4
 * budget scenarios. No database, no network: simulated ports. The PostgreSQL part runs through the existing ORCH-01/02 and
 * B-02/B-03 harnesses on the final code.
 *   node_modules/.bin/tsx scripts/backlink-auto-contact-composition.test.ts
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { inspect } from "node:util";
import { randomUUID } from "node:crypto";
import { Pool, type PoolConfig } from "pg";
import {
  BACKLINK_AUTO_CONTACT_STEP_BUDGETS, collectBacklinkAutoContactWorkspaces, createBacklinkAutonomyProductionDependencies, listAutonomyWorkspaceControlsPage,
  runBacklinkAutoContactAutonomyStep, runBacklinkAutonomyProductionTick,
  type BacklinkAutoContactDedicatedAccess, type BacklinkAutoContactStepDependencies,
} from "../lib/automation/backlink-autonomy-production-composition";
import {
  AUTO_CONTACT_EVALUATOR_ROLE, AUTO_CONTACT_WRITER_ROLE, AutoContactPostgresError, createAutoContactPostgres,
  type AutoContactPool, type AutoContactPoolClient, type AutoContactPostgres,
} from "../lib/automation/backlink-auto-contact-postgres";
import { createAutoContactContinuationPostgresPorts, createAutoContactPostgresPorts } from "../lib/automation/backlink-auto-contact-postgres-ports";
import { createOrGetAutomationRun } from "../lib/automation/repositories/automationRunsRepository";
import { createOrGetAutomationTask } from "../lib/automation/repositories/automationTasksRepository";
import type { BacklinkRepositoryClient } from "../lib/backlinks/repositories/repositoryClient";
import type { AutoContactContinuationPorts } from "../lib/automation/backlink-auto-contact-continuation-service";
import {
  createAutoContactActionLedger, runBacklinkAutoContactSelectionTick, type AutoContactSelectionPorts, type AutoContactWriterResult,
} from "../lib/automation/backlink-auto-contact-selection-service";
import { createBacklinkAutonomyCronHandler } from "../app/api/internal/cron/backlinks/autonomy/route";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const AT = "2026-12-06T12:00:00.000Z";
const BOTH = { BACKLINK_AUTO_CONTACT_SELECTION_ENABLED: "true", BACKLINK_AUTO_CONTACT_CONTINUATION_ENABLED: "true" };
const SELECTION = { BACKLINK_AUTO_CONTACT_SELECTION_ENABLED: "true" };
const TOKEN = "7e000000-0000-4000-8000-000000000001";
const passed: string[] = [];
const pass = (label: string) => { passed.push(label); console.log(`PASS ${label}`); };
const control = (n: number, over: Record<string, unknown> = {}) => ({ workspaceId: id(n), backlinksEnabled: true, disabledReason: null, backlinkAutonomyEnabled: true, ...over });
const created: AutoContactWriterResult = { decisionId: id(900), disposition: "created", outcome: "AUTO_SELECTED", snapshotDigest: "d", reasonCodes: [] };
const decided = { state: "decided" as const, nextAttemptAt: null, attemptCount: 1, effectiveDecisionKind: "automatic" as const, effectiveDecisionId: id(900) };

type Hooks = Partial<AutoContactSelectionPorts & AutoContactContinuationPorts>;
/** Every port records its call; behaviour can be overridden per test. Nothing outside these ports exists. */
function world(over: Hooks = {}, controls: ReturnType<typeof control>[] = [control(1)]) {
  const calls: [string, ...unknown[]][] = [];
  const base: AutoContactSelectionPorts & AutoContactContinuationPorts = {
    listWorkspaceControls: async () => controls,
    listCandidates: async () => [], evaluate: async () => ({ outcome: "AUTO_SELECTED", snapshotDigest: "d" }),
    record: async () => created, recordAttempt: async () => decided,
    listDecisionsForResume: async () => [], beginResume: async () => ({ status: "NOT_DUE", reasonCodes: [], nextAttemptAt: null }),
    completeResume: async (_w, _d, runId, taskId) => ({ status: "RESUMED", runId, taskId }),
    recordResumeError: async () => ({ state: "retry_scheduled", nextAttemptAt: AT }),
    createOrGetRun: async () => ({ kind: "created", run: { id: id(800) } }), createOrGetTask: async () => ({ kind: "created", task: { id: id(801) } }),
    discover: async () => [], listContinuationCandidates: async () => [],
    beginPreparation: async () => ({ disposition: "NOT_DUE", attemptId: null, nextAttemptAt: null, reasonCodes: [] }),
    prepare: async () => ({ disposition: "created", state: "pending", reasonCodes: [], exclusionId: id(700), nextAttemptAt: null }),
    reportPreparationError: async () => ({ state: "retry_scheduled", reasonCodes: [], nextAttemptAt: AT }),
    beginAttempt: async () => ({ disposition: "NOT_DUE", attemptId: null, nextAttemptAt: null }),
    execute: async () => ({ disposition: "created", state: "continued", successorDecisionId: id(901), outcome: "AUTO_SELECTED", reasonCodes: [], nextAttemptAt: null, deferredRetryCount: 0, predecessorChainDepth: 1 }),
    reportExecutionError: async () => ({ state: "retry_scheduled", nextAttemptAt: AT }),
    listStops: async () => [],
    ...over,
  };
  const ports = Object.fromEntries(Object.entries(base).map(([name, fn]) => [name, async (...args: unknown[]) => {
    calls.push([name, ...args]);
    return (fn as (...a: unknown[]) => unknown)(...args);
  }])) as unknown as AutoContactSelectionPorts & AutoContactContinuationPorts;
  let closed = 0, opened = 0;
  const access: BacklinkAutoContactDedicatedAccess = { status: "enabled", selection: ports, continuation: ports, close: async () => { closed++; } };
  const names = (...wanted: string[]) => calls.filter((c) => wanted.includes(c[0])).map((c) => c[0]);
  const count = (name: string) => calls.filter((c) => c[0] === name).length;
  const deps = (more: Partial<BacklinkAutoContactStepDependencies> = {}): BacklinkAutoContactStepDependencies => ({
    env: BOTH, sleep: async () => undefined,
    listWorkspaceControlsPage: async (after, limit) => controls.filter((c) => after == null || c.workspaceId > after).slice(0, limit),
    openDedicatedAccess: () => { opened++; return access; }, ...more,
  });
  return { calls, ports, names, count, deps, closed: () => closed, opened: () => opened };
}
const ready = (disposition: "READY" = "READY") => ({ disposition, attemptId: TOKEN, nextAttemptAt: null, reasonCodes: [] });

// ---------------------------------------------------------------------------------------------------------- tick doubles
function productionTick(autoSelectContacts: unknown, extra: { runs?: { workspaceId: string; runId: string }[]; order?: string[] } = {}) {
  const order = extra.order ?? [];
  const worker: string[] = [];
  const deps = {
    runtimeConfig: () => ({ autonomyEnabled: true }),
    scheduler: async () => { order.push("scheduler"); return { outcome: "applied", workspacesScanned: 1, promotionsScanned: 0, proposed: [], autonomyRuns: [{ workspaceId: id(1), runId: id(50) }], autonomyRunIds: [id(50)], created: 0, existing: 0, skipped: [] }; },
    schedulerDependencies: {},
    runWorker: async (_d: unknown, i: { runId: string }) => { order.push("worker"); worker.push(i.runId); return { kind: "empty", reasonCodes: [] }; },
    workerDependencies: {},
    reclaimAutonomyTasks: async () => [],
    lifecycle: { getRun: async () => null, listTasks: async () => [], startRun: async () => null, completeRun: async () => null, failRun: async () => null },
    ...(autoSelectContacts == null ? {} : { autoSelectContacts }),
  } as unknown as Parameters<typeof runBacklinkAutonomyProductionTick>[0];
  return { run: () => runBacklinkAutonomyProductionTick(deps, { at: AT, workerId: "t" }), worker, order };
}

// ------------------------------------------------------------------------------------------------------------ scenarios
async function c01() {
  const w = world({
    listCandidates: async () => [{ sourceResolutionTaskId: id(10), sourceAutonomyRunId: id(11) }],
    listContinuationCandidates: async () => [{ predecessorDecisionId: id(20), sourceResolutionTaskId: id(21), opportunityId: id(22), chainDepth: 1, state: "pending" }],
    beginAttempt: async () => ready(),
    discover: async () => [{ decisionId: id(30), disposition: "ELIGIBLE" }],
    beginPreparation: async () => ready(),
    listDecisionsForResume: async () => [id(900)],
    beginResume: async () => ({ status: "NOT_DUE", reasonCodes: [], nextAttemptAt: null }),
  });
  const order: string[] = [];
  const probe = productionTick((input: { scheduledAt: string }) => { order.push("autoStep"); return runBacklinkAutoContactAutonomyStep(w.deps(), input); }, { order });
  const result = await probe.run();
  assert.deepEqual(order, ["scheduler", "autoStep", "worker"], "scheduler -> automatic step -> worker");
  const sequence = w.names("listCandidates", "evaluate", "record", "recordAttempt", "listContinuationCandidates", "beginAttempt", "execute", "discover", "beginPreparation", "prepare", "listStops", "listDecisionsForResume", "beginResume");
  const first = (name: string) => sequence.indexOf(name);
  assert.ok(first("recordAttempt") < first("listContinuationCandidates") && first("listContinuationCandidates") < first("discover") && first("beginPreparation") < first("listStops") && first("listStops") < first("listDecisionsForResume"),
    `a) selection, b) prepared lane, c) preparation lane, e) supervision, d) resume: ${sequence.join(",")}`);
  assert.equal(result.autoContact?.actions.used, 4, "1 selection + 1 execution + 1 preparation + 1 execution after prepare");
  pass("T-C01 order: scheduler, automatic step (selection, prepared lane, preparation lane, supervision, ORCH-02 resume), then the worker");
}

async function c02() {
  // dedicated logins down in four ways: the worker and the scheduler are untouched, nothing throws, no value leaks
  const failures: [string, BacklinkAutoContactStepDependencies][] = [
    ["open throws", world().deps({ openDedicatedAccess: () => { throw new AutoContactPostgresError("AUTO_CONTACT_PG_INVALID_OPTIONS"); } })],
    ["URL absent", world().deps({ openDedicatedAccess: () => ({ status: "disabled", reason: "WRITER_URL_MISSING" }) })],
    ["workspace list fails", world().deps({ listWorkspaceControlsPage: async () => { throw new Error("postgres://user:secret@host/db"); } })],
  ];
  const dead = world(Object.fromEntries(["listCandidates", "listContinuationCandidates", "listDecisionsForResume", "discover"].map((name) => [name, async () => { throw new AutoContactPostgresError("AUTO_CONTACT_PG_CONNECTION_FAILED"); }])) as Hooks);
  failures.push(["every dedicated port fails", dead.deps()]);
  for (const [label, deps] of failures) {
    const probe = productionTick((input: { scheduledAt: string }) => runBacklinkAutoContactAutonomyStep(deps, input));
    const result = await probe.run();
    assert.equal(result.disposition, "completed", label);
    assert.deepEqual(probe.worker, [id(50)], `${label}: the worker still ran the seeded run`);
    assert.equal(result.runsFailed, 0, label);
    assert.ok(!JSON.stringify(result).includes("secret"), `${label}: no value leaks`);
  }
  const unavailable = await runBacklinkAutoContactAutonomyStep(failures[1]![1], { scheduledAt: AT });
  assert.equal(unavailable.summary.unavailable, "AUTO_CONTACT_ACCESS_WRITER_URL_MISSING");
  // the step itself throwing (defect) is also contained by the tick
  const probe = productionTick(async () => { throw new Error("boom"); });
  const result = await probe.run();
  assert.deepEqual([result.disposition, probe.worker, result.autoContact?.stepFailed, result.autoContactSelectionResumedRuns], ["completed", [id(50)], true, 0]);
  pass("T-C02 dedicated logins down (open, URL, list, every port) or a defective step: scheduler and worker intact, nothing thrown, no secret in the result");
}

async function c03() {
  // runs acquired for workspace 1 survive a failure in workspace 2 and a later list failure
  const w = world({
    listDecisionsForResume: async (ws) => { if (ws === id(2)) throw new Error("late"); return [id(901)]; },
    beginResume: async (ws) => {
      if (ws === id(3)) throw new Error("begin failed");
      return { status: "READY", sourceAutonomyRunId: id(11), sourceResolutionTaskId: id(12), promotionApplicationId: id(13), domainId: id(14), opportunityId: id(15), selectedContactId: id(16) };
    },
    createOrGetRun: async (input) => ({ kind: "created", run: { id: input.workspaceId === id(1) ? id(801) : id(802) } }),
  }, [control(1), control(2), control(3)]);
  const out = await runBacklinkAutoContactAutonomyStep(w.deps({ env: SELECTION }), { scheduledAt: AT });
  assert.ok(out.resumedRuns.some((run) => run.runId === id(801)), "workspace 1 run kept");
  assert.equal(out.summary.selection.listErrors + out.summary.resume.errors >= 2, true, "failures counted");
  // F2: the run exists but completion was not proven: it is still handed to the worker, never lost
  const lost = world({
    listDecisionsForResume: async () => [id(901)],
    beginResume: async () => ({ status: "READY", sourceAutonomyRunId: id(11), sourceResolutionTaskId: id(12), promotionApplicationId: id(13), domainId: id(14), opportunityId: id(15), selectedContactId: id(16) }),
    completeResume: async () => { throw new AutoContactPostgresError("AUTO_CONTACT_PG_COMMIT_FAILED", { commitOutcome: "unknown" }); },
  });
  const unproven = await runBacklinkAutoContactAutonomyStep(lost.deps({ env: SELECTION }), { scheduledAt: AT });
  assert.deepEqual(unproven.resumedRuns, [{ workspaceId: id(1), runId: id(800) }]);
  assert.equal(lost.count("recordResumeError"), 1, "and the server is told");
  // a resume already proven earlier (RESUMED) is handed to the worker as well
  const done = world({ listDecisionsForResume: async () => [id(901)], beginResume: async () => ({ status: "RESUMED", resumeRunId: id(803), resumeTaskId: id(804) }) });
  assert.deepEqual((await runBacklinkAutoContactAutonomyStep(done.deps({ env: SELECTION }), { scheduledAt: AT })).resumedRuns, [{ workspaceId: id(1), runId: id(803) }]);
  pass("T-C03 failures after acquired resumes: the acquired, unproven and already-resumed runs all reach the worker");
}

async function c04() {
  // F3: a failing source is rescheduled by the server and the next sources are still served
  const sources = [id(10), id(11), id(12)].map((s) => ({ sourceResolutionTaskId: s, sourceAutonomyRunId: id(13) }));
  const reported: unknown[][] = [];
  const w = world({
    listCandidates: async () => sources,
    evaluate: async (_w, source) => { if (source === id(10)) throw new AutoContactPostgresError("AUTO_CONTACT_PG_CONNECTION_FAILED"); return { outcome: "AUTO_SELECTED", snapshotDigest: "d" }; },
    recordAttempt: async (...args) => { reported.push(args); return args[2].disposition === "RETRY_LATER" ? { ...decided, state: "retry_scheduled", nextAttemptAt: AT, effectiveDecisionKind: null, effectiveDecisionId: null } : decided; },
  });
  const out = await runBacklinkAutoContactAutonomyStep(w.deps({ env: SELECTION }), { scheduledAt: AT });
  assert.equal(w.count("record"), 2, "sources 2 and 3 served");
  const failed = reported.find((args) => args[1] === id(10))!;
  assert.deepEqual([(failed[2] as AutoContactWriterResult).disposition, (failed[2] as AutoContactWriterResult).reasonCodes], ["RETRY_LATER", ["AUTO_CONTACT_SELECTION_PORT_ERROR"]]);
  assert.deepEqual([out.summary.selection.selectionErrors, out.summary.selection.selectionAttempts, out.summary.actions.used], [1, 3, 3], "the failed attempt still spent its slot");
  // even the report fails: counted, never thrown, the others are served
  const worse = world({ listCandidates: async () => sources, evaluate: async () => { throw new Error("x"); }, recordAttempt: async () => { throw new Error("y"); } });
  const bad = await runBacklinkAutoContactAutonomyStep(worse.deps({ env: SELECTION }), { scheduledAt: AT });
  assert.deepEqual([bad.summary.selection.selectionErrors, bad.summary.selection.attemptReportErrors, worse.count("evaluate")], [3, 3, 3]);
  // F5: five failing decisions at the head of the resume queue do not starve the next ones
  const queue = Array.from({ length: 12 }, (_, i) => id(950 + i));
  const begun: string[] = [];
  const resumeWorld = world({
    listDecisionsForResume: async () => queue,
    beginResume: async (_w, decision) => { begun.push(decision); if (queue.indexOf(decision) < 5) throw new Error("trigger"); return { status: "NOT_DUE", reasonCodes: [], nextAttemptAt: null }; },
  });
  const resumeOut = await runBacklinkAutoContactAutonomyStep(resumeWorld.deps({ env: SELECTION }), { scheduledAt: AT });
  assert.deepEqual([begun.length, resumeOut.summary.resume.errors, resumeOut.summary.resume.limitReached], [10, 5, true], "5 faulty skipped, 5 successful begins, then stop");
  pass("T-C04 F3/F5: a faulty source is rescheduled by the server (RETRY_LATER + constant code) and still spends its slot; 5 faulty resumes do not starve the queue");
}

async function c05() {
  let clock = 1_000;
  const w = world({
    listCandidates: async () => [id(10), id(11), id(12)].map((s) => ({ sourceResolutionTaskId: s, sourceAutonomyRunId: id(13) })),
    record: async () => { clock += 600; return created; },
    discover: async () => [{ decisionId: id(30), disposition: "ELIGIBLE" }],
    beginPreparation: async () => ready(),
  });
  const out = await runBacklinkAutoContactAutonomyStep(w.deps({ now: () => clock, deadlineMs: 1_000 }), { scheduledAt: AT });
  assert.equal(w.count("record"), 2, "the third attempt starts after the deadline: not made");
  assert.equal(out.summary.deadlineReached, true);
  assert.equal(w.count("beginPreparation") + w.count("beginAttempt") + w.count("discover"), 0, "no new durable call after the deadline");
  pass("T-C05 deadline: no new begin, discovery or selection after the technical deadline; the flag is reported");
}

async function c06c07c08() {
  // no send, campaign, outreach: only the allow-listed ports exist; runs are dry_run, internal, unattributed
  const seen: unknown[] = [];
  const w = world({
    listDecisionsForResume: async () => [id(901), id(901)],
    beginResume: async () => ({ status: "READY", sourceAutonomyRunId: id(11), sourceResolutionTaskId: id(12), promotionApplicationId: id(13), domainId: id(14), opportunityId: id(15), selectedContactId: id(16) }),
    createOrGetRun: async (input) => { seen.push(input); return { kind: "created", run: { id: id(800) } }; },
  });
  const out = await runBacklinkAutoContactAutonomyStep(w.deps({ env: SELECTION }), { scheduledAt: AT });
  assert.deepEqual(seen.map((run) => { const r = run as { mode: string; triggerSource: string; requestedBy: unknown }; return [r.mode, r.triggerSource, r.requestedBy]; }), [["dry_run", "internal", null], ["dry_run", "internal", null]]);
  assert.deepEqual(new Set(w.calls.map((c) => c[0])).has("send"), false);
  pass("T-C06 no send, campaign or outreach: the step reaches only the allow-listed ports; every run is dry_run, internal and unattributed");
  assert.equal(out.summary.resume.runsHandedToWorker, 2);
  pass("T-C07 uniqueness is delegated to the idempotent keys: the same decision listed twice builds the same run keys (SQL proves one run and one task)");
  // C08: the worker dependencies and authorizations of the production composition are the historical ones; since B-05-D (F7, owner-approved) the actor comes from the designated, revocable service actor instead of a constant null
  const source = readFileSync("lib/automation/backlink-autonomy-production-composition.ts", "utf8");
  assert.ok(source.includes("resolveBacklinkAutonomyServiceActor(client, { workspaceId, taskKind: task.taskKind })") && !source.includes("getActorUserId: async () => null") && source.includes("campaignApplyAuthorized: async") && source.includes("isBacklinkCampaignApplyAuthorizationEnabled()"));
  assert.ok(!/live|outreachSend|sendOutreach/i.test(source.slice(source.indexOf("AUTO-CONTACT-ALT-01-C-02-B-04"), source.indexOf("function blockedHandlers"))), "the step references no live path");
  pass("T-C08 dry_run and campaign authorizations untouched: worker dependencies unchanged, the step contains no live-send reference");
}

async function c09() {
  const w = world({
    listCandidates: async () => [{ sourceResolutionTaskId: id(10), sourceAutonomyRunId: id(11) }],
    discover: async () => [{ decisionId: id(30), disposition: "ELIGIBLE" }],
    beginPreparation: async () => ready(),
    listStops: async () => [{ noticeId: "7", decisionId: id(30), category: "technical_limit", reason: "someone@example.test", firstDetectedAt: AT, state: "pending" }],
  });
  const probe = productionTick((input: { scheduledAt: string }) => runBacklinkAutoContactAutonomyStep(w.deps(), input));
  const text = JSON.stringify(await probe.run());
  assert.ok(!/[0-9a-f]{8}-[0-9a-f]{4}-/.test(text.replace(/"workspaceId":"[^"]*"|"runId":"[^"]*"/g, "")), "no decision, token or other identifier");
  assert.ok(!text.includes("@") && !text.includes(TOKEN) && !text.includes("someone"), "no address, token or notice text");
  const keys = Object.keys(JSON.parse(text).autoContact).sort();
  assert.deepEqual(keys, ["actions", "closeFailed", "continuation", "continuationSkippedNoBudget", "deadlineReached", "disabled", "flags", "resume", "selection", "stepFailed", "unavailable", "workspaces"]);
  // the cron route warns with aggregates only
  const warnings: unknown[][] = [];
  const original = console.warn; console.warn = (...args: unknown[]) => { warnings.push(args); };
  try {
    const handler = createBacklinkAutonomyCronHandler({
      cronSecret: () => "s", runtimeConfig: () => ({ autonomyEnabled: true }) as never, now: () => AT,
      createProductionDependencies: () => ({}) as never,
      runTick: (async () => ({ disposition: "completed", runsFailed: 0, runFailures: [], autoContact: { ...(await runBacklinkAutoContactAutonomyStep(w.deps({ openDedicatedAccess: () => ({ status: "disabled", reason: "WRITER_URL_MISSING" }) }), { scheduledAt: AT })).summary } })) as never,
    });
    const response = await handler(new Request("http://x", { headers: { authorization: "Bearer s" } }) as never);
    assert.equal(response.status, 200);
  } finally { console.warn = original; }
  assert.equal(warnings.length, 1);
  assert.ok(!JSON.stringify(warnings).match(/[0-9a-f]{8}-[0-9a-f]{4}-|@/), "the warning carries codes and counts only");
  pass("T-C09 the cron response carries aggregate counters and constant codes only (no identifier, token, address or notice text); anomalies are warned the same way");
}

async function c10() {
  // legacy entry point: same shape for the ORCH-01/02 harnesses, flag-closed by default
  const w = world({ listCandidates: async () => [{ sourceResolutionTaskId: id(10), sourceAutonomyRunId: id(11) }] });
  const off = await runBacklinkAutoContactSelectionTick(w.ports, { scheduledAt: AT, env: {} });
  assert.deepEqual([off.disabled, off.selections, off.resumes, off.resumedRuns, w.calls.length], [true, [], [], [], 0]);
  const on = await runBacklinkAutoContactSelectionTick(w.ports, { scheduledAt: AT, env: SELECTION });
  assert.deepEqual(Object.keys(on).sort(), ["counters", "disabled", "resumedRuns", "resumes", "selections"]);
  assert.equal(on.selections[0]!.decisionId, id(900));
  pass("T-C10 legacy runBacklinkAutoContactSelectionTick keeps its shape and its flag gate (ORCH-01/02 harnesses re-run separately)");
}

async function flagsAbsent() {
  const w = world();
  for (const env of [{}, { BACKLINK_AUTO_CONTACT_SELECTION_ENABLED: "TRUE" }, { BACKLINK_AUTO_CONTACT_CONTINUATION_ENABLED: "1" }, { BACKLINK_AUTO_CONTACT_SELECTION_ENABLED: " true" }]) {
    const out = await runBacklinkAutoContactAutonomyStep(w.deps({ env }), { scheduledAt: AT });
    assert.deepEqual([out.summary.disabled, out.resumedRuns], [true, []]);
  }
  assert.deepEqual([w.calls.length, w.opened()], [0, 0], "no automatic call, no list, no connection");
  // historical contract at the factory: without flag the dependency is not composed and the result has no new key
  const saved = { ...process.env };
  process.env.SUPABASE_SERVICE_ROLE_KEY = "test-key-not-real"; process.env.NEXT_PUBLIC_SUPABASE_URL = "http://127.0.0.1:9";
  try {
    delete process.env.BACKLINK_AUTO_CONTACT_SELECTION_ENABLED; delete process.env.BACKLINK_AUTO_CONTACT_CONTINUATION_ENABLED;
    assert.equal(createBacklinkAutonomyProductionDependencies().autoSelectContacts, undefined);
    const result = await productionTick(undefined).run();
    assert.deepEqual(["autoContact", "autoContactSelectionResumedRuns"].filter((key) => key in result), []);
    process.env.BACKLINK_AUTO_CONTACT_CONTINUATION_ENABLED = "true";
    const composed = createBacklinkAutonomyProductionDependencies().autoSelectContacts;
    assert.equal(typeof composed, "function");
    // dedicated URLs absent: closed before any network or database call
    delete process.env.BACKLINK_AUTO_CONTACT_WRITER_DATABASE_URL; delete process.env.BACKLINK_AUTO_CONTACT_EVALUATOR_DATABASE_URL;
    const unavailable = await composed!({ scheduledAt: AT });
    assert.equal(unavailable.summary?.unavailable, "AUTO_CONTACT_ACCESS_WRITER_URL_MISSING");
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
  pass("T-C15 flags absent, false, TRUE, 1 or padded: zero call, zero connection, dependency not composed, historical result shape; flag on with URLs absent: closed before any network call");
}

async function pagination() {
  // more than 100 workspaces: every one is reachable through bounded keyset pages
  const all = Array.from({ length: 230 }, (_, i) => control(i + 1));
  const pages: [string | null, number][] = [];
  const list = async (after: string | null, limit: number) => { pages.push([after, limit]); return all.filter((c) => after == null || c.workspaceId > after).slice(0, limit); };
  const collected = await collectBacklinkAutoContactWorkspaces(list);
  assert.deepEqual([collected.controls.length, collected.pagesRead, collected.truncated, pages.every(([, limit]) => limit === 100)], [230, 3, false, true]);
  assert.equal(collected.controls[229]!.workspaceId, id(230), "the 230th workspace is read");
  const exact = await collectBacklinkAutoContactWorkspaces(async (after, limit) => all.filter((c) => after == null || c.workspaceId > after).slice(0, Math.min(limit, 100)).slice(0, 100), { pageSize: 100, maxPages: 2 });
  assert.deepEqual([exact.controls.length, exact.pagesRead, exact.truncated], [200, 2, true], "bounded: a third page is never read, truncation is flagged");
  // coverage of the window over consecutive ticks (statistical rotation, NOT durable fairness)
  const examined = new Set<string>();
  for (let tick = 0; tick < 600; tick++) {
    const examinedNow: string[] = [];
    const w = world({ listCandidates: async (ws) => { examinedNow.push(ws); return []; } }, all);
    const out = await runBacklinkAutoContactAutonomyStep(w.deps({ env: SELECTION }), { scheduledAt: new Date(Date.parse(AT) + tick * 60_000).toISOString() });
    assert.equal(out.summary.workspaces.examined, 5);
    assert.equal(out.summary.workspaces.pagesRead, 3);
    examinedNow.forEach((ws) => examined.add(ws));
  }
  assert.ok(examined.has(id(230)) && examined.has(id(101)) && examined.has(id(6)), "workspaces past the first 100 and past the first 5 are examined");
  assert.ok(examined.size >= 200, `600 ticks examined ${examined.size}/230 distinct workspaces (statistical)`);
  const summary = (await runBacklinkAutoContactAutonomyStep(world({}, all).deps({ env: SELECTION }), { scheduledAt: AT })).summary;
  assert.equal(summary.workspaces.fairness, "statistical_not_durable");
  pass(`T-C11 more than 100 workspaces: 3 bounded pages, the 230th is reachable, ${examined.size}/230 examined in 600 ticks; the summary states the fairness is statistical, not durable`);
}

async function budgets() {
  // shared ceilings: 5 per workspace, 10 in total, all lanes, one ledger
  const sources = Array.from({ length: 25 }, (_, i) => ({ sourceResolutionTaskId: id(100 + i), sourceAutonomyRunId: id(11) }));
  const w = world({
    listCandidates: async (_ws, limit) => sources.slice(0, limit),
    listContinuationCandidates: async () => [20, 21, 22].map((n) => ({ predecessorDecisionId: id(n), sourceResolutionTaskId: id(21), opportunityId: id(22), chainDepth: 1, state: "pending" as const })),
    beginAttempt: async () => ready(), discover: async () => Array.from({ length: 25 }, (_, i) => ({ decisionId: id(300 + i), disposition: "ELIGIBLE" as const })),
    beginPreparation: async () => ready(),
  }, [control(1), control(2), control(3)]);
  const out = await runBacklinkAutoContactAutonomyStep(w.deps(), { scheduledAt: AT });
  const used = w.count("evaluate") + w.count("beginAttempt") + w.count("beginPreparation");
  assert.equal(used, out.summary.actions.used);
  assert.ok(used <= 10, `total ceiling: ${used}`);
  assert.equal(w.count("evaluate"), 10, "the selection lane takes the first workspaces' 5 + 5");
  assert.deepEqual([w.count("beginPreparation"), w.count("beginAttempt")], [0, 0], "nothing is left for the continuation lane, which never goes over the ceiling");
  assert.equal(out.summary.continuationSkippedNoBudget >= 1, true);
  // preparation never bypasses the primary ceiling: 25 eligible decisions, 5 per workspace
  const prep = world({ discover: async () => Array.from({ length: 25 }, (_, i) => ({ decisionId: id(300 + i), disposition: "ELIGIBLE" as const })), beginPreparation: async () => ready(), prepare: async () => ({ disposition: "created" as const, state: "pending" as const, reasonCodes: [], exclusionId: id(700), nextAttemptAt: null }), beginAttempt: async () => ready() });
  const prepOut = await runBacklinkAutoContactAutonomyStep(prep.deps({ env: { BACKLINK_AUTO_CONTACT_CONTINUATION_ENABLED: "true" } }), { scheduledAt: AT });
  assert.ok(prep.count("beginPreparation") + prep.count("beginAttempt") <= 5, `5 per workspace: ${prep.count("beginPreparation")}+${prep.count("beginAttempt")}`);
  assert.equal(prepOut.summary.actions.used, 5);
  assert.deepEqual(prepOut.summary.actions.byLane.selection, 0);
  assert.ok(prepOut.summary.continuation.preparationBegins.NOT_DUE == null, "local denials are not reported as server answers");
  // the secondary preparation budget (10) is also honoured when the ceiling would allow more
  const wide = world({ discover: async () => Array.from({ length: 25 }, (_, i) => ({ decisionId: id(300 + i), disposition: "ELIGIBLE" as const })), beginPreparation: async () => ({ disposition: "NOT_DUE", attemptId: null, nextAttemptAt: null, reasonCodes: [] }) });
  await runBacklinkAutoContactAutonomyStep(wide.deps({ env: { BACKLINK_AUTO_CONTACT_CONTINUATION_ENABLED: "true" }, budgets: { actionsPerWorkspace: 20, actionsTotal: 20 } }), { scheduledAt: AT });
  assert.equal(wide.count("beginPreparation"), 10, "secondary cap: 10 preparation begins per workspace");
  pass("T-C12 OD-4: one ledger shared by the lanes (5 per workspace, 10 in total); preparation begins are actions and can never exceed the primary ceiling; the secondary cap (10) still holds");
  // uncertain COMMIT: the slot is spent before the call and is never freed, the replay of the same token costs nothing more
  const uncertain = world({
    listCandidates: async () => sources.slice(0, 3),
    record: async () => { throw new AutoContactPostgresError("AUTO_CONTACT_PG_COMMIT_FAILED", { commitOutcome: "unknown" }); },
  });
  const un = await runBacklinkAutoContactAutonomyStep(uncertain.deps({ env: SELECTION }), { scheduledAt: AT });
  assert.deepEqual([un.summary.actions.used, un.summary.selection.selectionErrors, uncertain.count("record")], [3, 3, 3], "three uncertain commits, three slots spent, none released");
  const ledger = createAutoContactActionLedger({ perWorkspace: 2, total: 3 });
  assert.deepEqual([ledger.reserve("a", "selection"), ledger.reserve("a", "execution"), ledger.reserve("a", "selection"), ledger.reserve("b", "preparation"), ledger.reserve("b", "selection")], [true, true, false, true, false]);
  assert.deepEqual(ledger.snapshot(), { used: 3, byLane: { selection: 1, preparation: 1, execution: 1 }, denied: 2 });
  pass("T-C13 uncertain COMMIT: the slot reserved before the call is never released (3 uncertain commits = 3 slots); denied reservations are counted");
}

async function isolation() {
  const w = world({
    listCandidates: async (ws) => { if (ws === id(2)) throw new AutoContactPostgresError("AUTO_CONTACT_PG_QUERY_FAILED"); return [{ sourceResolutionTaskId: id(10), sourceAutonomyRunId: id(11) }]; },
    listContinuationCandidates: async (ws) => { if (ws === id(3)) throw new Error("x"); return []; },
    record: async (ws) => { if (ws === id(1)) throw new Error("writer down"); return created; },
  }, [control(1), control(2), control(3), control(4)]);
  const out = await runBacklinkAutoContactAutonomyStep(w.deps({ env: BOTH, budgets: { workspaces: 4 } }), { scheduledAt: AT });
  assert.equal(out.summary.workspaces.examined, 4);
  assert.deepEqual([w.calls.filter((c) => c[0] === "listStops").length, out.summary.selection.listErrors, out.summary.selection.selectionErrors], [4 - 0, 1, 1]);
  assert.equal(w.closed(), 1, "the dedicated access is closed once, in finally");
  const closing = world();
  const failedClose = await runBacklinkAutoContactAutonomyStep(closing.deps({ openDedicatedAccess: () => ({ ...closing.deps().openDedicatedAccess() as { status: "enabled"; selection: AutoContactSelectionPorts; continuation: AutoContactContinuationPorts; close: () => Promise<void> }, close: async () => { throw new Error("close"); } }) }), { scheduledAt: AT });
  assert.equal(failedClose.summary.closeFailed, true);
  pass("T-C14 isolation by source, lane and workspace: one workspace failing never blocks the next; the access is closed once, a failing close is counted");
}


// ======================================================================================================== PostgreSQL 16
const SELF = "scripts/backlink-auto-contact-composition.test.ts";
const PG_BIN = "/usr/local/opt/postgresql@16/bin";
const CONTINUATION_MIGRATIONS = [
  "20260924000000_add_backlink_contact_mailbox_verifications.sql", "20261203000000_add_canonical_mailbox_undeliverable_exclusion.sql",
  "20261203100000_refine_auto_contact_resume_classification.sql", "20261203200000_add_auto_contact_continuation.sql",
];
const PG_SCENARIOS = 5;
/** Own launcher: a minimal allow-listed environment, the unchanged orchestrator setup, the effective migrations, then `run`. */
function launch() {
  assert.equal(process.env.ALT04_VALIDATION_AUTHORIZED, "yes", "Set only for an authorized validation mission");
  const repo = realpathSync(resolve(__dirname, ".."));
  const logs = realpathSync(process.env.ORCH_LOG_DIR ?? assert.fail("ORCH_LOG_DIR required"));
  assert.ok(!`${logs}/`.startsWith(`${repo}/`), "ORCH_LOG_DIR must be outside the worktree");
  const integration = `${logs}/integration`;
  mkdirSync(integration);
  const home = mkdtempSync("/private/tmp/norixo-alt04-env.");
  const env = {
    PATH: `${dirname(process.execPath)}:${PG_BIN}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: home, TMPDIR: home,
    LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8", ALT04_VALIDATION_AUTHORIZED: "yes", ORCH_LOG_DIR: integration,
  };
  const script = `set -euo pipefail
ALT04_DONE=no
source scripts/backlink-auto-contact-orchestrator-postgres-setup.sh
alt04_exit() { local rc=$?; trap - EXIT; set +e; cleanup; if [[ $rc -eq 0 && $ALT04_DONE != yes ]]; then rc=1; fi; echo "ALT04 harness exit=$rc"; exit "$rc"; }
trap alt04_exit EXIT
[[ $(q 'show server_version_num') =~ ^16[0-9]{4}$ ]] || die "PostgreSQL major 16 required"
[[ $(q 'show data_directory') = "$TASK_DIR/data" && $(q 'show unix_socket_directories') = "$TASK_DIR/socket" ]] || die "unexpected instance"
[[ $(q 'show port') = 55432 && -z $(q 'show listen_addresses') && -z $(q 'select inet_server_addr()') ]] || die "private socket without TCP required"
q 'alter table public.backlink_contacts add column last_verified_at timestamptz' >/dev/null
${CONTINUATION_MIGRATIONS.map((file) => `M ${file}`).join("\n")}
q 'select public._backlink_auto_contact_continuation_assert_acl()' >/dev/null
echo "PASS migrations through 20261203200000 installed; ACL assertion green"
ALT04_SOCKET="$TASK_DIR/socket" node_modules/.bin/tsx ${SELF} run 2>&1 | tee "$ORCH_LOG_DIR/run.log"
grep -q '^ALT04 integration validation completed: ${PG_SCENARIOS}/${PG_SCENARIOS}$' "$ORCH_LOG_DIR/run.log" || die "integration validation incomplete"
ALT04_DONE=yes`;
  let status: number | null = 1;
  try { status = spawnSync("/bin/bash", ["-c", script], { cwd: repo, env: env as unknown as NodeJS.ProcessEnv, stdio: "inherit" }).status; }
  finally { assert.match(home, /^\/private\/tmp\/norixo-alt04-env\./); rmSync(home, { recursive: true, force: true }); }
  writeFileSync(`${logs}/exit-code`, `${status}\n`);
  process.exitCode = status ?? 1;
}

const socket = process.env.ALT04_SOCKET ?? "";
const ws = id(1).replace(/^0{8}-0000-4000-8000-0{11}1$/, "00000000-0000-4000-8000-000000000001");
const lit = (v: unknown): string => v == null ? "null" : typeof v === "number" ? String(v) : `'${(typeof v === "object" ? JSON.stringify(v) : String(v)).replaceAll("'", "''")}'`;
const psqlArgs = ["-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-h", socket, "-p", "55432", "-d", "postgres"];
const q = (sql: string, user?: string) => execFileSync(`${PG_BIN}/psql`, [...psqlArgs, ...(user ? ["-U", user] : []), "-c", sql], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const j = <T = Record<string, unknown>>(sql: string, user?: string): T => JSON.parse(q(sql, user));
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
async function eventually(read: () => string, expected: string) { for (let i = 0; i < 200 && read() !== expected; i++) await pause(25); assert.equal(read(), expected); }

/** psql transport for the REAL repositories and the REAL workspace page query, under service_role. */
class Query {
  private predicates: string[] = []; private payload: Record<string, unknown> | null = null; private orderings: string[] = []; private max: number | null = null;
  constructor(private table: string) { assert.ok(["automation_runs", "automation_tasks", "automation_workspace_controls"].includes(table)); }
  select() { return this; }
  insert(payload: Record<string, unknown>) { this.payload = payload; return this; }
  eq(k: string, v: unknown) { assert.match(k, /^[a-z_]+$/); this.predicates.push(`${k}=${lit(v)}`); return this; }
  gt(k: string, v: unknown) { assert.match(k, /^[a-z_]+$/); this.predicates.push(`${k}>${lit(v)}`); return this; }
  is(k: string, v: null) { assert.match(k, /^[a-z_]+$/); assert.equal(v, null); this.predicates.push(`${k} is null`); return this; }
  order(k: string, options: { ascending: boolean }) { assert.match(k, /^[a-z_]+$/); this.orderings.push(`${k} ${options.ascending ? "asc" : "desc"}`); return this; }
  limit(v: number) { this.max = v; return this; }
  private execute(one: boolean): { data: unknown; error: unknown } {
    try {
      let command: string;
      if (this.payload) {
        const keys = Object.keys(this.payload); assert.ok(keys.every((k) => /^[a-z_]+$/.test(k)));
        command = `with x as (insert into public.${this.table} (${keys.join(",")}) values (${keys.map((k) => lit(this.payload![k])).join(",")}) returning *) select coalesce(json_agg(x),'[]'::json) from x`;
      } else command = `select coalesce(json_agg(x),'[]'::json) from (select * from public.${this.table}${this.predicates.length ? ` where ${this.predicates.join(" and ")}` : ""}${this.orderings.length ? ` order by ${this.orderings.join(", ")}` : ""}${this.max != null ? ` limit ${this.max}` : ""}) x`;
      const rows = JSON.parse(q(`set role service_role; ${command}`)) as unknown[];
      return { data: one ? rows[0] ?? null : rows, error: null };
    } catch {
      return { data: null, error: { code: "DATABASE", message: "test transport database error" } };
    }
  }
  single() { return Promise.resolve(this.execute(true)); }
  maybeSingle() { return Promise.resolve(this.execute(true)); }
  then(done: (result: { data: unknown; error: unknown }) => unknown) { return Promise.resolve(this.execute(false)).then(done); }
}
const client = { from: (table: string) => new Query(table) } as unknown as BacklinkRepositoryClient;

/** Real COMMIT fault: committed, reply lost. */
const faults: { match: string }[] = [];
function faultyPool(config: PoolConfig): AutoContactPool {
  const pool = new Pool(config);
  const wrapped = new WeakMap<object, AutoContactPoolClient>();
  return {
    on: (event, listener) => pool.on(event, listener), end: () => pool.end(),
    connect: async () => {
      const real = await pool.connect();
      let proxy = wrapped.get(real);
      if (!proxy) {
        let last = "";
        proxy = {
          on: (event, listener) => real.on(event, listener), release: (destroy) => real.release(destroy),
          query: async (text, values) => {
            if (text.includes("public.")) last = text;
            const index = text === "commit" ? faults.findIndex((f) => last.includes(f.match)) : -1;
            if (index < 0) return real.query(text, values);
            faults.splice(index, 1); last = "";
            await real.query("commit");
            throw Object.assign(new Error("reply lost"), { code: "ECONNRESET" });
          },
        };
        wrapped.set(real, proxy);
      }
      return proxy;
    },
  };
}
const opened: AutoContactPostgres[] = [];
function connect(over: Hooks = {}, faulty = false) {
  const target = (user: string) => ({ kind: "socket" as const, directory: socket, port: 55432, database: "postgres", user });
  const database = createAutoContactPostgres({ writer: target(AUTO_CONTACT_WRITER_ROLE), evaluator: target(AUTO_CONTACT_EVALUATOR_ROLE) }, faulty ? { createPool: faultyPool } : {});
  opened.push(database);
  const orchestration = createAutoContactPostgresPorts(database);
  const continuation = { ...createAutoContactContinuationPostgresPorts(database) } as Record<string, unknown>;
  for (const operatorOnly of ["listSupervisionFirstPage", "recordNote", "listNotes"]) delete continuation[operatorOnly];
  const calls: string[] = [];
  const selection = {
    ...orchestration, listWorkspaceControls: async () => [],
    createOrGetRun: (input: Parameters<AutoContactSelectionPorts["createOrGetRun"]>[0]) => createOrGetAutomationRun(client, input),
    createOrGetTask: (input: Parameters<AutoContactSelectionPorts["createOrGetTask"]>[0]) => createOrGetAutomationTask(client, input),
    ...(over as Partial<AutoContactSelectionPorts>),
  } as AutoContactSelectionPorts;
  const traced = Object.fromEntries(Object.entries({ ...continuation, listWorkspaceControls: async () => [] }).map(([name, fn]) => [name, async (...args: unknown[]) => { calls.push(name); return (fn as (...a: unknown[]) => unknown)(...args); }])) as unknown as AutoContactContinuationPorts;
  const access: BacklinkAutoContactDedicatedAccess = { status: "enabled", selection, continuation: { ...traced, ...(over as Partial<AutoContactContinuationPorts>) }, close: async () => undefined };
  return { database, access, calls };
}
const step = (c: ReturnType<typeof connect>, env: Record<string, string>, more: Partial<BacklinkAutoContactStepDependencies> = {}) =>
  runBacklinkAutoContactAutonomyStep({
    env, sleep: async () => undefined,
    listWorkspaceControlsPage: (after, limit) => listAutonomyWorkspaceControlsPage(client, after, limit),
    openDedicatedAccess: () => c.access, ...more,
  }, { scheduledAt: new Date().toISOString() });
const attempt = (task: string) => j<{ state: string; next_attempt_at: string | null; attempt_count: number; codes: string[]; disposition: string }>(
  `select coalesce((select jsonb_build_object('state',state,'next_attempt_at',next_attempt_at,'attempt_count',attempt_count,'codes',last_reason_codes,'disposition',last_disposition) from backlink_auto_contact_selection_attempts where source_resolution_task_id=${lit(task)}),'null'::jsonb)`);
const decisions = (task: string) => Number(q(`select count(*) from backlink_auto_contact_decisions where source_resolution_task_id=${lit(task)}`));
let emptyTables: string[] = [];
function reset() {
  assert.equal(q("select (select count(*) from backlink_campaigns)+(select count(*) from backlink_outreach)+(select count(*) from backlink_outreach_attempts)"), "0", "no campaign, outreach or send");
  assert.equal(q("select count(*) from automation_runs where idempotency_key like 'backlinks-autonomy:%' and (mode<>'dry_run' or requested_by is not null)"), "0", "resume runs stay dry_run and unattributed");
  q(`set session_replication_role=replica; truncate ${emptyTables.map((t) => `public.${t}`).join(",")} cascade`);
  q(`update automation_workspace_controls set backlink_autonomy_enabled=true; delete from automation_workspace_controls where workspace_id not in (${lit(ws)}, '00000000-0000-4000-8000-000000000002'); delete from workspaces where id not in (${lit(ws)}, '00000000-0000-4000-8000-000000000002')`);
}
async function closeAll() {
  await Promise.all(opened.splice(0).map((database) => database.close()));
  await eventually(() => q(`select count(*) from pg_stat_activity where application_name in (${lit(AUTO_CONTACT_WRITER_ROLE)},${lit(AUTO_CONTACT_EVALUATOR_ROLE)})`), "0");
}
function evidence(task: string, contact: string, full: boolean) {
  const observation = randomUUID();
  const context = `(jsonb_build_object('email',c.email_normalized,'jobTitle','Editor') ${full ? "|| jsonb_build_object('organizationUrl','https://fixture.test','subjectUrl','https://fixture.test/article')" : ""})::text`;
  q(`insert into backlink_contact_observations(id,workspace_id,domain_id,opportunity_id,contact_id,source_task_id,producer,source_url,observation_type,facts,contract_version,collected_at,fingerprint)
     select ${lit(observation)},${lit(ws)},'10000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000001',c.id,${lit(task)},'fixture','https://fixture.test/team','mailto',jsonb_build_object('value',c.email_normalized),
     'contact-observation-sql-v1',clock_timestamp()-interval '1 hour',encode(sha256(convert_to(${lit(observation)},'UTF8')),'hex') from backlink_contacts c where c.id=${lit(contact)};
     insert into backlink_contact_observation_context(observation_id,role_title,context_text,extractor_version,content_fingerprint,context_fingerprint)
     select ${lit(observation)},'Editor',${context},'contact-resolution-selection-v1',repeat('a',64),repeat('b',64) from backlink_contacts c where c.id=${lit(contact)};`);
}
/** The root decision exists and its contact is rejected as undeliverable; the second contact is admissible. */
function continuable(n: number) {
  const task = q(`select public.__mk(${n},'ok')`), contacts = [q(`select public.__a(${n})`), q(`select public.__b(${n})`)];
  const root = j<{ decision_id: string; disposition: string }>(`select to_jsonb(x) from public.record_authoritative_backlink_auto_contact_decision(${lit(ws)},${lit(task)},${lit(`alt04-${task}`)},null) x`, AUTO_CONTACT_WRITER_ROLE);
  assert.equal(root.disposition, "created");
  const f = j<{ ws: string; contact: string; fp: string }>(`select jsonb_build_object('ws',c.workspace_id,'contact',c.id,'fp',encode(sha256(convert_to(c.email_normalized,'UTF8')),'hex')) from backlink_auto_contact_decisions d join backlink_contacts c on c.id=d.selected_contact_id where d.id=${lit(root.decision_id)}`);
  assert.equal(j<{ disposition: string }>(`set role service_role; select to_jsonb(x) from public.record_backlink_contact_mailbox_verification_and_maybe_promote(${lit(f.ws)},${lit(f.contact)},${lit(`alt04-reject-${root.decision_id}`)},${lit(f.fp)},'fixture','undeliverable',clock_timestamp()) x`).disposition, "created");
  q(`insert into backlink_auto_contact_decision_resumes(decision_id,workspace_id,source_resolution_task_id,state,last_reason_codes,terminal_at)
     select id,workspace_id,source_resolution_task_id,'alternative_required','["MAILBOX_UNDELIVERABLE"]'::jsonb,clock_timestamp() from backlink_auto_contact_decisions where id=${lit(root.decision_id)}`);
  evidence(task, contacts[1]!, true);
  return { task, root: root.decision_id, contacts };
}

async function p1() {
  reset();
  const a = q("select public.__mk(41,'ok')"), b = q("select public.__mk(42,'ok')");
  const c = connect({ evaluate: async (workspaceId: string, task: string) => { if (task === a) throw new AutoContactPostgresError("AUTO_CONTACT_PG_CONNECTION_FAILED"); return createAutoContactPostgresPorts(c.database).evaluate(workspaceId, task); } } as Hooks);
  const out = await step(c, SELECTION);
  assert.deepEqual([out.summary.selection.selectionErrors, out.summary.selection.selectionAttempts, out.summary.actions.used], [1, 2, 2]);
  assert.equal(decisions(a), 0); assert.equal(decisions(b), 1, "the next source is served");
  const failed = attempt(a);
  assert.deepEqual([failed.state, failed.disposition, failed.codes, failed.attempt_count], ["retry_scheduled", "RETRY_LATER", ["AUTO_CONTACT_SELECTION_PORT_ERROR"], 1]);
  assert.ok(failed.next_attempt_at != null && Date.parse(failed.next_attempt_at) > Date.now(), "server-side due date");
  assert.equal(attempt(b).state, "decided");
  // the failing source is no longer at the head of the list: the SQL schedule hides it until due
  const listed = (await createAutoContactPostgresPorts(c.database).listCandidates(ws, 25)).map((row) => row.sourceResolutionTaskId);
  assert.deepEqual(listed, [], "neither the failed (not due) nor the decided source is listed");
  await closeAll();
  pass("T-C04 (PG) F3: a failing source is rescheduled by the REAL RPC (retry_scheduled, constant code, due date in the future), the next source is decided");
}
async function p2() {
  reset();
  const task = q("select public.__mk(51,'ok')");
  faults.push({ match: "record_authoritative_backlink_auto_contact_decision" });
  const c = connect({}, true);
  const out = await step(c, SELECTION);
  assert.deepEqual([out.summary.selection.selectionErrors, out.summary.actions.used], [1, 1], "uncertain COMMIT: the slot stays spent");
  assert.equal(decisions(task), 1, "the decision WAS committed");
  const reported = attempt(task);
  assert.equal(reported.state, "decided", `the server recognises the committed decision instead of scheduling a retry: ${inspect(reported)}`);
  assert.equal(attempt(task).next_attempt_at, null);
  assert.equal(out.summary.resume.runsHandedToWorker, 1, "the decided source is resumed in the same tick (ORCH-02 after ORCH-01)");
  assert.equal(Number(q(`select count(*) from automation_runs where idempotency_key like 'backlinks-autonomy:auto-contact-selection-resume:%'`)), 1);
  const again = await step(c, SELECTION);
  assert.deepEqual([again.summary.actions.used, decisions(task)], [0, 1], "no second decision, no attempt on a decided source");
  await closeAll();
  pass("T-C13 (PG) uncertain COMMIT on the writer: decision durable, PORT_ERROR report answered 'decided', slot not released, the decision is resumed once, no double effect");
}
async function p3() {
  reset();
  const f = continuable(61);
  const c = connect();
  const out = await step(c, BOTH);
  assert.deepEqual([out.summary.continuation.successorsCreated, out.summary.continuation.errorCodes, out.summary.stepFailed, out.summary.unavailable], [1, {}, false, null], inspect(out.summary));
  assert.equal(out.summary.actions.byLane.preparation >= 1 && out.summary.actions.byLane.execution >= 1, true);
  assert.equal(Number(q(`select count(*) from backlink_auto_contact_decisions where supersedes_decision_id=${lit(f.root)}`)), 1);
  const successor = j<{ id: string; selected_contact_id: string }>(`select to_jsonb(x) from backlink_auto_contact_decisions x where supersedes_decision_id=${lit(f.root)}`);
  assert.equal(successor.selected_contact_id, f.contacts[1]);
  // ORCH-02 runs AFTER the continuation inside the same step: the successor already has its dry-run chain
  assert.equal(out.summary.resume.runsHandedToWorker, 1);
  assert.equal(Number(q(`select count(*) from automation_runs where idempotency_key=${lit(`backlinks-autonomy:auto-contact-selection-resume:${successor.id}`)} and mode='dry_run' and requested_by is null`)), 1);
  assert.equal(Number(q(`select count(*) from automation_tasks k join automation_runs r on r.id=k.run_id where r.idempotency_key=${lit(`backlinks-autonomy:auto-contact-selection-resume:${successor.id}`)}`)), 1);
  const second = await step(c, BOTH);
  assert.deepEqual([second.summary.continuation.successorsCreated, second.resumedRuns.length], [0, 0], "nothing is duplicated on the next tick");
  assert.equal(Number(q(`select count(*) from backlink_auto_contact_decisions where supersedes_decision_id=${lit(f.root)}`)), 1);
  await closeAll();
  pass("T-C01 (PG) selection -> continuation (undeliverable root, one successor) -> ORCH-02 resume in ONE step on the real SQL: 1 successor, 1 dry_run run, 1 task, nothing duplicated next tick");
}
async function p4() {
  reset();
  // shared ceiling on the real functions: 8 pending sources and one continuable decision, 5 actions per workspace
  for (let n = 71; n < 79; n++) q(`select public.__mk(${n},'ok')`);
  const f = continuable(80);
  const c = connect();
  const out = await step(c, BOTH);
  assert.equal(out.summary.actions.used, 5, inspect(out.summary.actions));
  assert.equal(out.summary.actions.byLane.selection, 5);
  assert.equal(out.summary.continuationSkippedNoBudget, 1, "the continuation lane cannot exceed the shared ceiling");
  assert.equal(Number(q(`select count(*) from backlink_auto_contact_decisions where supersedes_decision_id=${lit(f.root)}`)), 0);
  assert.equal(c.calls.filter((name) => name === "beginPreparation" || name === "beginAttempt").length, 0);
  await closeAll();
  pass("T-C12 (PG) the 5-per-workspace ceiling is shared on the real SQL: five selections spend it, the continuation lane makes no begin call");
}
async function p5() {
  reset();
  // 130 more workspaces past the first 100, real keyset query through the repository-shaped client
  q(`insert into workspaces select ('00000000-0000-4000-8000-' || lpad(to_hex(1000 + g), 12, '0'))::uuid from generate_series(1,130) g;
     insert into automation_workspace_controls(workspace_id, backlinks_enabled, backlink_autonomy_enabled) select id, true, true from workspaces where id not in (${lit(ws)}, '00000000-0000-4000-8000-000000000002')`);
  const collected = await collectBacklinkAutoContactWorkspaces((after, limit) => listAutonomyWorkspaceControlsPage(client, after, limit));
  assert.deepEqual([collected.controls.length, collected.pagesRead, collected.truncated], [132, 2, false]);
  const ids = collected.controls.map((control) => control.workspaceId);
  assert.deepEqual(ids, [...ids].sort(), "deterministic order");
  assert.equal(new Set(ids).size, 132, "no workspace twice, none skipped between pages");
  assert.ok(ids.includes("00000000-0000-4000-8000-00000000046a"), "the last workspace (past 100) is read");
  q("update automation_workspace_controls set backlink_autonomy_enabled=false where workspace_id='00000000-0000-4000-8000-0000000003e9'");
  const after = await collectBacklinkAutoContactWorkspaces((cursor, limit) => listAutonomyWorkspaceControlsPage(client, cursor, limit));
  assert.equal(after.controls.length, 131, "a disabled workspace is filtered by the query");
  pass("T-C11 (PG) 132 workspaces: 2 keyset pages of 100 on the real table, ordered, complete, no duplicate; a disabled workspace is excluded");
}

async function runPostgres() {
  if (!/^\/private\/tmp\/norixo-auto-orch\.[^/]+\/socket$/.test(socket)) throw new Error("AUTHORIZED_DISPOSABLE_INSTANCE_REQUIRED");
  const foreign = Object.keys(process.env).filter((k) => /^PG|DATABASE|SUPABASE|KEY|TOKEN|SECRET|PASSWORD/.test(k) && !k.startsWith("ALT04_"));
  assert.deepEqual(foreign, [], "no inherited connection target or secret");
  assert.equal(q("show listen_addresses"), "");
  const keep = new Set(["workspaces", "automation_workspace_controls", "backlink_domains", "backlink_opportunities", "backlink_promotion_applications"]);
  emptyTables = j<string[]>("select jsonb_agg(tablename order by tablename) from pg_tables where schemaname='public'").filter((t) => !keep.has(t));
  try {
    for (const scenario of [p1, p2, p3, p4, p5]) await scenario();
    reset();
    console.log(`ALT04 integration validation completed: ${passed.length}/${PG_SCENARIOS}`);
  } finally {
    await Promise.allSettled(opened.splice(0).map((database) => database.close()));
  }
}

async function main() {
  const mode = process.argv[2];
  if (mode === "integration") return launch();
  if (mode === "run") return runPostgres();
  await c01(); await c02(); await c03(); await c04(); await c05(); await c06c07c08(); await c09(); await c10();
  await flagsAbsent(); await pagination(); await budgets(); await isolation();
  assert.ok(BACKLINK_AUTO_CONTACT_STEP_BUDGETS.actionsTotal === 10 && BACKLINK_AUTO_CONTACT_STEP_BUDGETS.workspaces === 5 && BACKLINK_AUTO_CONTACT_STEP_BUDGETS.discoveryLimit === 25 && BACKLINK_AUTO_CONTACT_STEP_BUDGETS.preparationBeginsPerWorkspace === 10 && BACKLINK_AUTO_CONTACT_STEP_BUDGETS.actionsPerWorkspace === 5);
  console.log(`ALT04 composition validation completed: ${passed.length}/${passed.length}`);
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
