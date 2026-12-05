import assert from "node:assert/strict";
import test from "node:test";
import { NextRequest } from "next/server";

import { createBacklinkAutonomyCronHandler } from "@/app/api/internal/cron/backlinks/autonomy/route";
import {
  runBacklinkAutonomyProductionTick,
  type BacklinkAutonomyProductionDependencies,
} from "@/lib/automation/backlink-autonomy-production-composition";
import {
  resumeBacklinkContactSelectionDecision,
  runBacklinkContactSelectionResumeTick,
  type ContactResolutionTaskRecord,
  type ContactSelectedDecisionForResume,
  type ContactSelectionResumeDependencies,
} from "@/lib/automation/backlink-contact-selection-resume-service";
import type { BacklinkPromotionResolutionControl } from "@/lib/automation/backlink-promotion-resolution-entry";
import { createOrGetAutomationRun, getAutomationRunById } from "@/lib/automation/repositories/automationRunsRepository";
import { createOrGetAutomationTask } from "@/lib/automation/repositories/automationTasksRepository";
import { BacklinkRepositoryError } from "@/lib/backlinks/repositories/errors";

/**
 * Regression coverage for BACKLINK-AUTONOMY-500-FIX-01: a contact-selection
 * resume run that is already terminal must never receive a task INSERT
 * (trg_automation_tasks_integrity rejects it with P0001, which the repository
 * normalizes to DATABASE, not CONFLICT) and must never be handed to the worker.
 *
 * The real createOrGetAutomationRun / createOrGetAutomationTask /
 * getAutomationRunById run against an in-memory client that emulates the two
 * unique constraints and the integrity trigger. No network, no Supabase.
 */

const WORKSPACE_ID = "11111111-1111-4111-8111-111111111111";
const SOURCE_RUN_ID = "22222222-2222-4222-8222-222222222222";
const SOURCE_TASK_ID = "33333333-3333-4333-8333-333333333333";
const CONTACT_ID = "44444444-4444-4444-8444-444444444444";
const PROMOTION_APP_ID = "55555555-5555-4555-8555-555555555555";
const DOMAIN_ID = "66666666-6666-4666-8666-666666666666";
const OPPORTUNITY_ID = "77777777-7777-4777-8777-777777777777";
const DECIDED_BY = "88888888-8888-4888-8888-888888888888";
const DECISION_ID = "99999999-9999-4999-8999-999999999999";
const SCHEDULED_AT = "2026-12-04T06:15:00.000Z";
const TRIGGER_MESSAGE = "AUTOMATION_TASK_RUN_WORKSPACE_OR_STATE_MISMATCH";

const ENABLED_CONTROL: BacklinkPromotionResolutionControl = { backlinksEnabled: true, disabledReason: null, backlinkAutonomyEnabled: true };

function decision(overrides: Partial<ContactSelectedDecisionForResume> = {}): ContactSelectedDecisionForResume {
  return {
    id: DECISION_ID,
    workspaceId: WORKSPACE_ID,
    promotionApplicationId: PROMOTION_APP_ID,
    sourceAutonomyRunId: SOURCE_RUN_ID,
    sourceResolutionTaskId: SOURCE_TASK_ID,
    selectedContactId: CONTACT_ID,
    decisionStatus: "contact_selected",
    decidedBy: DECIDED_BY,
    ...overrides,
  };
}

function validResolutionTask(): ContactResolutionTaskRecord {
  return { taskKind: "backlinks.contact_resolution", status: "completed", input: { domainId: DOMAIN_ID, opportunityId: OPPORTUNITY_ID } };
}

type Row = Record<string, unknown>;

function makeFakeDb() {
  const runs: Row[] = [];
  const tasks: Row[] = [];
  const stats = { taskInsertAttempts: 0, taskInsertsRejectedByTrigger: 0, runInsertAttempts: 0 };
  const hooks: { beforeTaskInsert?: (row: Row) => void; forceTaskError?: { code: string; message: string } } = {};
  let seq = 0;

  function insertRow(table: string, row: Row): { data: Row | null; error: { code: string; message: string } | null } {
    if (table === "automation_runs") {
      stats.runInsertAttempts += 1;
      const duplicate = runs.some((r) => r.workspace_id === row.workspace_id && r.system === row.system && r.run_kind === row.run_kind && r.idempotency_key === row.idempotency_key);
      if (duplicate) return { data: null, error: { code: "23505", message: "duplicate key value violates unique constraint" } };
      const created = { ...row, id: `run-${++seq}`, status: "queued" };
      runs.push(created);
      return { data: { ...created }, error: null };
    }
    stats.taskInsertAttempts += 1;
    hooks.beforeTaskInsert?.(row);
    if (hooks.forceTaskError != null) return { data: null, error: hooks.forceTaskError };
    // trg_automation_tasks_integrity: BEFORE INSERT, raises before any unique check.
    const parent = runs.find((r) => r.id === row.run_id && r.workspace_id === row.workspace_id);
    if (parent == null || !["queued", "running"].includes(parent.status as string)) {
      stats.taskInsertsRejectedByTrigger += 1;
      return { data: null, error: { code: "P0001", message: TRIGGER_MESSAGE } };
    }
    const duplicate = tasks.some((t) => t.workspace_id === row.workspace_id && t.run_id === row.run_id && t.task_kind === row.task_kind && t.task_key === row.task_key);
    if (duplicate) return { data: null, error: { code: "23505", message: "duplicate key value violates unique constraint" } };
    const created = { ...row, id: `task-${++seq}`, status: "queued" };
    tasks.push(created);
    return { data: { ...created }, error: null };
  }

  function selectQuery(table: string) {
    const rows = table === "automation_runs" ? runs : tasks;
    const filters: [string, unknown][] = [];
    const builder = {
      eq(column: string, value: unknown) { filters.push([column, value]); return builder; },
      async maybeSingle() {
        await Promise.resolve();
        const matches = rows.filter((r) => filters.every(([c, v]) => r[c] === v));
        return { data: matches[0] == null ? null : { ...matches[0] }, error: null };
      },
    };
    return builder;
  }

  const client = {
    from(table: string) {
      return {
        select: () => selectQuery(table),
        insert: (row: Row) => ({ select: () => ({ single: async () => { await Promise.resolve(); return insertRow(table, row); } }) }),
      };
    },
  };
  const anyClient = client as unknown as Parameters<typeof createOrGetAutomationTask>[0];
  const runClient = client as unknown as Parameters<typeof createOrGetAutomationRun>[0];

  const deps: ContactSelectionResumeDependencies = {
    getResolutionTask: async () => validResolutionTask(),
    createOrGetRun: (input) => createOrGetAutomationRun(runClient, input),
    createOrGetTask: (input) => createOrGetAutomationTask(anyClient, input),
    getRun: (workspaceId, runId) => getAutomationRunById(runClient, { workspaceId, runId }),
  };

  return {
    runs,
    tasks,
    stats,
    hooks,
    deps,
    setRunStatus(status: string) { for (const r of runs) r.status = status; },
  };
}

function resume(deps: ContactSelectionResumeDependencies, overrides: Partial<ContactSelectedDecisionForResume> = {}, control = ENABLED_CONTROL) {
  return resumeBacklinkContactSelectionDecision(deps, { decision: decision(overrides), control, scheduledAt: SCHEDULED_AT });
}

function neverCalled(name: string) {
  return async () => { throw new Error(`must not be called: ${name}`); };
}

test("B: the repository normalizes the trigger's P0001 to DATABASE, never to CONFLICT", async () => {
  const db = makeFakeDb();
  await resume(db.deps);
  db.setRunStatus("completed");
  const error = await createOrGetAutomationTask(
    { from: () => ({ insert: () => ({ select: () => ({ single: async () => ({ data: null, error: { code: "P0001", message: TRIGGER_MESSAGE } }) }) }) }) } as unknown as Parameters<typeof createOrGetAutomationTask>[0],
    { workspaceId: WORKSPACE_ID, runId: "run-1", system: "backlinks", taskKind: "backlinks.contact_validation", taskKey: "k", priority: 0, scheduledAt: SCHEDULED_AT, availableAt: SCHEDULED_AT, maxAttempts: 1, backoffBaseSeconds: 1, input: {} } as Parameters<typeof createOrGetAutomationTask>[1],
  ).then(() => null, (e: unknown) => e);
  assert.ok(error instanceof BacklinkRepositoryError);
  assert.equal(error.code, "DATABASE");
  assert.equal((error.cause as { code?: string }).code, "P0001");
});

test("T01: a new valid decision creates exactly one dry_run run and one contact_validation task", async () => {
  const db = makeFakeDb();
  const result = await resume(db.deps);
  assert.equal(result.outcome, "run_created");
  assert.equal(result.reason, "OK");
  assert.equal(db.runs.length, 1);
  assert.equal(db.tasks.length, 1);
  assert.equal(result.runId, db.runs[0].id);
  assert.equal(result.taskId, db.tasks[0].id);
  assert.equal(db.runs[0].idempotency_key, `backlinks-autonomy:contact-selection-resume:${DECISION_ID}`);
  assert.equal(db.tasks[0].task_kind, "backlinks.contact_validation");
});

test("T02: an existing queued run is resumed idempotently (same run, same task, no duplicate)", async () => {
  const db = makeFakeDb();
  const first = await resume(db.deps);
  const second = await resume(db.deps);
  assert.equal(second.outcome, "run_existing");
  assert.equal(second.runId, first.runId);
  assert.equal(second.taskId, first.taskId);
  assert.equal(db.runs.length, 1);
  assert.equal(db.tasks.length, 1);
});

test("T03: an existing running run is resumed idempotently (same run, same task, no duplicate)", async () => {
  const db = makeFakeDb();
  const first = await resume(db.deps);
  db.setRunStatus("running");
  const second = await resume(db.deps);
  assert.equal(second.outcome, "run_existing");
  assert.equal(second.runId, first.runId);
  assert.equal(second.taskId, first.taskId);
  assert.equal(db.tasks.length, 1);
});

test("T04: a completed resume run never receives a task INSERT and is reported as terminal", async () => {
  const db = makeFakeDb();
  const first = await resume(db.deps);
  db.setRunStatus("completed");
  const attemptsBefore = db.stats.taskInsertAttempts;
  const result = await resume(db.deps);
  assert.equal(result.outcome, "run_terminal");
  assert.equal(result.reason, "RESUME_RUN_ALREADY_TERMINAL");
  assert.equal(result.runId, first.runId);
  assert.equal(result.runStatus, "completed");
  assert.equal(result.taskId, null);
  assert.equal(db.stats.taskInsertAttempts, attemptsBefore);
  assert.equal(db.stats.taskInsertsRejectedByTrigger, 0);
  assert.equal(db.runs[0].status, "completed");
  assert.equal(db.tasks.length, 1);
});

test("T05: failed and cancelled resume runs are neither written to nor reopened", async () => {
  for (const status of ["failed", "cancelled"] as const) {
    const db = makeFakeDb();
    await resume(db.deps);
    db.setRunStatus(status);
    const attemptsBefore = db.stats.taskInsertAttempts;
    const result = await resume(db.deps);
    assert.equal(result.outcome, "run_terminal", status);
    assert.equal(result.runStatus, status);
    assert.equal(db.stats.taskInsertAttempts, attemptsBefore, status);
    assert.equal(db.runs[0].status, status);
    assert.equal(db.runs.length, 1);
  }
});

test("T06: repeated executions after closure never duplicate runs or tasks", async () => {
  const db = makeFakeDb();
  await resume(db.deps);
  db.setRunStatus("completed");
  for (let i = 0; i < 5; i += 1) {
    const result = await resume(db.deps);
    assert.equal(result.outcome, "run_terminal");
  }
  assert.equal(db.runs.length, 1);
  assert.equal(db.tasks.length, 1);
  assert.equal(db.stats.taskInsertsRejectedByTrigger, 0);
});

test("T07: concurrent executions converge on one run and one task, and on a terminal run none inserts", async () => {
  const db = makeFakeDb();
  const fresh = await Promise.all(Array.from({ length: 5 }, () => resume(db.deps)));
  assert.equal(db.runs.length, 1);
  assert.equal(db.tasks.length, 1);
  assert.equal(new Set(fresh.map((r) => r.runId)).size, 1);
  assert.equal(new Set(fresh.map((r) => r.taskId)).size, 1);
  assert.equal(fresh.filter((r) => r.outcome === "run_created").length, 1);

  db.setRunStatus("completed");
  const attemptsBefore = db.stats.taskInsertAttempts;
  const closed = await Promise.all(Array.from({ length: 5 }, () => resume(db.deps)));
  assert.ok(closed.every((r) => r.outcome === "run_terminal"));
  assert.equal(db.stats.taskInsertAttempts, attemptsBefore);
});

test("T08: a run that closes between its read and the task INSERT is re-read and reported terminal", async () => {
  const db = makeFakeDb();
  db.hooks.beforeTaskInsert = () => db.setRunStatus("completed");
  const result = await resume(db.deps);
  assert.equal(db.stats.taskInsertsRejectedByTrigger, 1);
  assert.equal(result.outcome, "run_terminal");
  assert.equal(result.runStatus, "completed");
  assert.equal(result.taskId, null);
  assert.equal(db.tasks.length, 0);
});

test("T08b: a P0001 rejection while the run is still active on re-read is never masked", async () => {
  const db = makeFakeDb();
  db.hooks.forceTaskError = { code: "P0001", message: TRIGGER_MESSAGE };
  await assert.rejects(resume(db.deps), (e: unknown) => e instanceof BacklinkRepositoryError && e.code === "DATABASE");
});

test("T08c: a P0001 rejection whose run cannot be re-read in the workspace is never masked", async () => {
  const db = makeFakeDb();
  db.hooks.beforeTaskInsert = () => { db.runs.length = 0; };
  await assert.rejects(resume(db.deps), (e: unknown) => e instanceof BacklinkRepositoryError && e.code === "DATABASE");
});

test("T08d: without a getRun dependency a P0001 rejection is rethrown (fail closed)", async () => {
  const db = makeFakeDb();
  db.hooks.beforeTaskInsert = () => db.setRunStatus("completed");
  const { getRun: _ignored, ...withoutGetRun } = db.deps;
  await assert.rejects(resume(withoutGetRun), (e: unknown) => e instanceof BacklinkRepositoryError && e.code === "DATABASE");
});

test("T09: genuine repository errors are never masked and never trigger a run re-read", async () => {
  const otherDatabaseError = makeFakeDb();
  let getRunCalls = 0;
  otherDatabaseError.hooks.forceTaskError = { code: "XX000", message: "internal error" };
  const deps = { ...otherDatabaseError.deps, getRun: async (w: string, r: string) => { getRunCalls += 1; return otherDatabaseError.deps.getRun!(w, r); } };
  await assert.rejects(resume(deps), (e: unknown) => e instanceof BacklinkRepositoryError && e.code === "DATABASE");
  assert.equal(getRunCalls, 0);

  const p0001OtherMessage = makeFakeDb();
  p0001OtherMessage.hooks.forceTaskError = { code: "P0001", message: "SOME_OTHER_INVARIANT" };
  p0001OtherMessage.hooks.beforeTaskInsert = () => p0001OtherMessage.setRunStatus("completed");
  await assert.rejects(resume(p0001OtherMessage.deps), (e: unknown) => e instanceof BacklinkRepositoryError && e.code === "DATABASE");

  const runFailure = makeFakeDb();
  await assert.rejects(
    resume({ ...runFailure.deps, createOrGetRun: async () => { throw new Error("createOrGetAutomationRun failed"); } }),
    /createOrGetAutomationRun failed/,
  );

  const dependencyMismatch = makeFakeDb();
  await assert.rejects(
    resume({ ...dependencyMismatch.deps, createOrGetTask: async () => { throw new Error("AUTOMATION_TASK_DEPENDENCY_MISMATCH"); } }),
    /AUTOMATION_TASK_DEPENDENCY_MISMATCH/,
  );
});

test("T10: rejected or invalid decisions keep their unchanged blocked behaviour", async () => {
  const untouched: ContactSelectionResumeDependencies = { getResolutionTask: neverCalled("getResolutionTask"), createOrGetRun: neverCalled("createOrGetRun"), createOrGetTask: neverCalled("createOrGetTask"), getRun: neverCalled("getRun") };
  const rejected = await resume(untouched, { decisionStatus: "promotion_rejected", selectedContactId: null });
  assert.deepEqual(rejected, { decisionId: DECISION_ID, outcome: "blocked", reason: "DECISION_NOT_CONTACT_SELECTED", runId: null, taskId: null });
  const noContact = await resume(untouched, { selectedContactId: null });
  assert.equal(noContact.reason, "DECISION_NOT_CONTACT_SELECTED");
  const invalidSource = await resume({ ...untouched, getResolutionTask: async () => ({ ...validResolutionTask(), status: "failed" }) });
  assert.equal(invalidSource.reason, "SOURCE_TASK_INVALID");
});

test("T11: a disabled workspace keeps its unchanged disabled behaviour", async () => {
  const untouched: ContactSelectionResumeDependencies = { getResolutionTask: neverCalled("getResolutionTask"), createOrGetRun: neverCalled("createOrGetRun"), createOrGetTask: neverCalled("createOrGetTask"), getRun: neverCalled("getRun") };
  for (const [control, reason] of [
    [{ ...ENABLED_CONTROL, backlinksEnabled: false }, "BACKLINKS_DISABLED"],
    [{ ...ENABLED_CONTROL, disabledReason: "paused" }, "AUTOMATION_DISABLED_REASON"],
    [{ ...ENABLED_CONTROL, backlinkAutonomyEnabled: false }, "BACKLINK_AUTONOMY_DISABLED"],
  ] as const) {
    const result = await resume(untouched, {}, control as BacklinkPromotionResolutionControl);
    assert.equal(result.outcome, "disabled");
    assert.equal(result.reason, reason);
  }
});

function makeTickHarness(db: ReturnType<typeof makeFakeDb>, decisions: ContactSelectedDecisionForResume[]) {
  const SEEDED_RUN_ID = "seeded-run-1";
  const workerRunIds: string[] = [];
  const deps = {
    runtimeConfig: () => ({ autonomyEnabled: true }),
    scheduler: async () => ({
      outcome: "applied", workspacesScanned: 1, promotionsScanned: 1, proposed: [],
      autonomyRunIds: [SEEDED_RUN_ID], autonomyRuns: [{ workspaceId: WORKSPACE_ID, runId: SEEDED_RUN_ID }],
      created: 0, existing: 1, skipped: [],
    }),
    schedulerDependencies: {},
    workerDependencies: {},
    runWorker: async (_deps: unknown, input: { runId: string }) => { workerRunIds.push(input.runId); return { kind: "empty", reasonCodes: [] }; },
    reclaimAutonomyTasks: async () => [],
    lifecycle: {
      getRun: async () => ({ status: "running" }),
      listTasks: async () => [],
      startRun: neverCalled("startRun"),
      completeRun: neverCalled("completeRun"),
      failRun: neverCalled("failRun"),
    },
    resumeContactSelections: (input: { scheduledAt: string }) => runBacklinkContactSelectionResumeTick(
      { ...db.deps, listWorkspaceControls: async () => [{ workspaceId: WORKSPACE_ID, ...ENABLED_CONTROL }], listDecisions: async () => decisions },
      { workspaceLimit: 5, decisionLimitPerWorkspace: 5, scheduledAt: input.scheduledAt },
    ),
    now: () => SCHEDULED_AT,
  } as unknown as BacklinkAutonomyProductionDependencies;
  return { deps, workerRunIds, SEEDED_RUN_ID };
}

test("T12: a cron tick with an already-processed decision continues other work and the route answers 200", async () => {
  const db = makeFakeDb();
  const otherDecisionId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  await resume(db.deps);
  db.setRunStatus("completed");
  const closedRunId = db.runs[0].id as string;
  const harness = makeTickHarness(db, [decision(), decision({ id: otherDecisionId })]);

  const result = await runBacklinkAutonomyProductionTick(harness.deps, { at: SCHEDULED_AT, workerId: "test-worker" });
  assert.equal(result.disposition, "completed");
  assert.equal(result.runsFailed, 0);
  assert.equal(result.contactSelectionResumedRuns, 1);
  assert.ok(harness.workerRunIds.includes(harness.SEEDED_RUN_ID));
  assert.ok(!harness.workerRunIds.includes(closedRunId), "a terminal resume run must never reach the worker");
  assert.equal(db.stats.taskInsertsRejectedByTrigger, 0);

  const handler = createBacklinkAutonomyCronHandler({
    cronSecret: () => "test-secret",
    n8nCronSecret: () => "",
    runtimeConfig: () => ({ autonomyEnabled: true }) as ReturnType<Parameters<typeof createBacklinkAutonomyCronHandler>[0]["runtimeConfig"]>,
    createProductionDependencies: () => makeTickHarness(db, [decision()]).deps,
    runTick: runBacklinkAutonomyProductionTick,
    now: () => SCHEDULED_AT,
  });
  const response = await handler(new NextRequest("https://example.invalid/api/internal/cron/backlinks/autonomy", { headers: { authorization: "Bearer test-secret" } }));
  assert.equal(response.status, 200);
});

test("T13: resume runs stay dry_run and nothing reaches the network", async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => { fetchCalls += 1; throw new Error("TEST_NETWORK_BLOCKED"); }) as typeof fetch;
  try {
    const db = makeFakeDb();
    await resume(db.deps);
    db.setRunStatus("completed");
    await resume(db.deps);
    db.hooks.beforeTaskInsert = undefined;
    assert.ok(db.runs.every((r) => r.mode === "dry_run"));
    const harness = makeTickHarness(db, [decision()]);
    await runBacklinkAutonomyProductionTick(harness.deps, { at: SCHEDULED_AT, workerId: "test-worker" });
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// ---------------------------------------------------------------------------
// R2 — terminal-run observability in the cron JSON (D1–D4).
// ---------------------------------------------------------------------------

const DECISION_IDS = [
  "d1111111-1111-4111-8111-111111111111",
  "d2222222-2222-4222-8222-222222222222",
  "d3333333-3333-4333-8333-333333333333",
  "d4444444-4444-4444-8444-444444444444",
] as const;
const ZERO_STATUSES = { completed: 0, failed: 0, cancelled: 0 };
const LEGACY_TICK_KEYS = [
  "disposition", "seededRuns", "tasksCreated", "tasksExisting", "reclaimedTasks", "workerSteps", "workerTerminal", "supervision",
  "contactSelectionResumedRuns", "promotionAutoApplied", "runsFailed", "runFailures", "workspacesScanned", "promotionsScanned", "skipped",
];

async function seedResumeRun(db: ReturnType<typeof makeFakeDb>, decisionId: string, status: string) {
  const seeded = await resume(db.deps, { id: decisionId });
  const run = db.runs.find((r) => r.id === seeded.runId)!;
  run.status = status;
  return run.id as string;
}

function tick(db: ReturnType<typeof makeFakeDb>, decisionIds: readonly string[]) {
  const harness = makeTickHarness(db, decisionIds.map((id) => decision({ id })));
  return { harness, run: () => runBacklinkAutonomyProductionTick(harness.deps, { at: SCHEDULED_AT, workerId: "test-worker" }) };
}

function routeHandler(db: ReturnType<typeof makeFakeDb>, decisionIds: readonly string[]) {
  return createBacklinkAutonomyCronHandler({
    cronSecret: () => "test-secret",
    n8nCronSecret: () => "",
    runtimeConfig: () => ({ autonomyEnabled: true }) as ReturnType<Parameters<typeof createBacklinkAutonomyCronHandler>[0]["runtimeConfig"]>,
    createProductionDependencies: () => makeTickHarness(db, decisionIds.map((id) => decision({ id }))).deps,
    runTick: runBacklinkAutonomyProductionTick,
    now: () => SCHEDULED_AT,
  });
}

function cronRequest() {
  return new NextRequest("https://example.invalid/api/internal/cron/backlinks/autonomy", { headers: { authorization: "Bearer test-secret" } });
}

test("R2-T01: no terminal run yields zeroed, present counters", async () => {
  const db = makeFakeDb();
  const result = await tick(db, [DECISION_IDS[0]]).run();
  assert.equal(result.contactSelectionResumedRuns, 1);
  assert.equal(result.contactSelectionTerminalRunsSkipped, 0);
  assert.deepEqual(result.contactSelectionTerminalReasonCodes, {});
  assert.deepEqual(result.contactSelectionTerminalStatuses, ZERO_STATUSES);
});

for (const [id, status] of [["R2-T02", "completed"], ["R2-T03", "failed"], ["R2-T04", "cancelled"]] as const) {
  test(`${id}: one ${status} resume run is skipped, counted with its status, never retried or handed to the worker`, async () => {
    const db = makeFakeDb();
    const runId = await seedResumeRun(db, DECISION_IDS[0], status);
    const attemptsBefore = db.stats.taskInsertAttempts;
    const { harness, run } = tick(db, [DECISION_IDS[0]]);
    const result = await run();
    assert.equal(result.contactSelectionResumedRuns, 0);
    assert.equal(result.runsFailed, 0);
    assert.equal(result.contactSelectionTerminalRunsSkipped, 1);
    assert.deepEqual(result.contactSelectionTerminalReasonCodes, { RESUME_RUN_ALREADY_TERMINAL: 1 });
    assert.deepEqual(result.contactSelectionTerminalStatuses, { ...ZERO_STATUSES, [status]: 1 });
    assert.equal(db.stats.taskInsertAttempts, attemptsBefore);
    assert.equal(db.runs.find((r) => r.id === runId)!.status, status);
    assert.equal(db.runs.length, 1);
    assert.ok(!harness.workerRunIds.includes(runId));
  });
}

test("R2-T05: several terminal results aggregate per status and reason", async () => {
  const db = makeFakeDb();
  await seedResumeRun(db, DECISION_IDS[0], "completed");
  await seedResumeRun(db, DECISION_IDS[1], "failed");
  await seedResumeRun(db, DECISION_IDS[2], "cancelled");
  await seedResumeRun(db, DECISION_IDS[3], "completed");
  const result = await tick(db, DECISION_IDS).run();
  assert.equal(result.contactSelectionTerminalRunsSkipped, 4);
  assert.deepEqual(result.contactSelectionTerminalReasonCodes, { RESUME_RUN_ALREADY_TERMINAL: 4 });
  assert.deepEqual(result.contactSelectionTerminalStatuses, { completed: 2, failed: 1, cancelled: 1 });
  assert.equal(result.contactSelectionResumedRuns, 0);
});

test("R2-T06: active and terminal resume runs are counted independently", async () => {
  const db = makeFakeDb();
  const queuedRunId = await seedResumeRun(db, DECISION_IDS[0], "queued");
  const runningRunId = await seedResumeRun(db, DECISION_IDS[1], "running");
  const completedRunId = await seedResumeRun(db, DECISION_IDS[2], "completed");
  const { harness, run } = tick(db, DECISION_IDS); // DECISION_IDS[3] is fresh
  const result = await run();
  assert.equal(result.contactSelectionResumedRuns, 3);
  assert.equal(result.contactSelectionTerminalRunsSkipped, 1);
  assert.deepEqual(result.contactSelectionTerminalStatuses, { ...ZERO_STATUSES, completed: 1 });
  assert.equal(result.runsFailed, 0);
  assert.equal(result.seededRuns, 1);
  for (const active of [queuedRunId, runningRunId, harness.SEEDED_RUN_ID]) assert.ok(harness.workerRunIds.includes(active));
  assert.ok(!harness.workerRunIds.includes(completedRunId));
});

test("R2-T07: a recovered close race is counted as a terminal skip, not as a failure", async () => {
  const db = makeFakeDb();
  db.hooks.beforeTaskInsert = () => db.setRunStatus("completed");
  const result = await tick(db, [DECISION_IDS[0]]).run();
  assert.equal(db.stats.taskInsertsRejectedByTrigger, 1);
  assert.equal(result.contactSelectionTerminalRunsSkipped, 1);
  assert.deepEqual(result.contactSelectionTerminalStatuses, { ...ZERO_STATUSES, completed: 1 });
  assert.equal(result.contactSelectionResumedRuns, 0);
  assert.equal(result.runsFailed, 0);
});

test("R2-T08: a genuine repository error still propagates (tick rejects, route answers its unchanged 500)", async () => {
  const db = makeFakeDb();
  db.hooks.forceTaskError = { code: "XX000", message: "internal error" };
  await assert.rejects(tick(db, [DECISION_IDS[0]]).run(), (e: unknown) => e instanceof BacklinkRepositoryError && e.code === "DATABASE");
  const originalError = console.error;
  console.error = () => {};
  try {
    const response = await routeHandler(db, [DECISION_IDS[0]])(cronRequest());
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { error: "Unable to run backlink autonomy cron" });
  } finally {
    console.error = originalError;
  }
});

test("R2-T09/T10/T11/T12: the route's HTTP 200 JSON carries the new counters, keeps every legacy field, leaks nothing, calls nothing external", async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => { fetchCalls += 1; throw new Error("TEST_NETWORK_BLOCKED"); }) as typeof fetch;
  try {
    const db = makeFakeDb();
    const closedRunId = await seedResumeRun(db, DECISION_IDS[0], "completed");
    const response = await routeHandler(db, [DECISION_IDS[0]])(cronRequest());
    assert.equal(response.status, 200);
    const body = await response.json() as Record<string, unknown>;
    if (process.env.R2_PRINT_JSON === "1") console.log(JSON.stringify(body, null, 2));

    // R2-T09
    assert.equal(body.disposition, "completed");
    assert.equal(body.runsFailed, 0);
    assert.equal(body.contactSelectionResumedRuns, 0);
    assert.equal(body.contactSelectionTerminalRunsSkipped, 1);
    assert.deepEqual(body.contactSelectionTerminalReasonCodes, { RESUME_RUN_ALREADY_TERMINAL: 1 });
    assert.deepEqual(body.contactSelectionTerminalStatuses, { completed: 1, failed: 0, cancelled: 0 });

    // R2-T10
    for (const key of LEGACY_TICK_KEYS) assert.ok(key in body, `legacy field missing: ${key}`);
    assert.equal(body.seededRuns, 1);
    assert.deepEqual(body.runFailures, []);

    // R2-T11
    const exposed = JSON.stringify({
      a: body.contactSelectionTerminalRunsSkipped, b: body.contactSelectionTerminalReasonCodes, c: body.contactSelectionTerminalStatuses,
    });
    for (const forbidden of [DECISION_IDS[0], CONTACT_ID, closedRunId, WORKSPACE_ID, DECIDED_BY, "@", "P0001", TRIGGER_MESSAGE, "secret"]) {
      assert.ok(!exposed.includes(forbidden), `new fields must not expose ${forbidden}`);
    }
    for (const code of Object.keys(body.contactSelectionTerminalReasonCodes as object)) assert.match(code, /^[A-Z][A-Z0-9_]*$/);

    // R2-T12
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
