/**
 * AUTO-CONTACT-RECONCILIATION-01 (+ R1 run deduplication, T1-T12): coexistence of the PR #101 terminal-resume contract and the B-04 automatic contact
 * step in runBacklinkAutonomyProductionTick. No database, no network: simulated dependencies only.
 *   node_modules/.bin/tsx scripts/backlink-auto-contact-pr101-reconciliation.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { createBacklinkAutonomyProductionDependencies, runBacklinkAutonomyProductionTick } from "../lib/automation/backlink-autonomy-production-composition";

const AT = "2026-12-06T00:00:00.000Z";
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const passed: string[] = [];
const pass = (name: string) => { passed.push(name); console.log(`PASS ${name}`); };

type Run = { workspaceId: string; runId: string };
const terminalResults = [
  { decisionId: id(900), outcome: "run_terminal", reason: "RESUME_RUN_ALREADY_TERMINAL", runId: id(901), taskId: null, runStatus: "failed" },
  { decisionId: id(902), outcome: "run_terminal", reason: "RESUME_RUN_ALREADY_TERMINAL", runId: id(903), taskId: null, runStatus: "completed" },
];

function tick(over: { resume?: unknown; auto?: unknown; autonomy?: boolean; seeded?: Run[]; resumed?: Run[]; workerKind?: string; failRun?: string } = {}) {
  const workerRuns: string[] = [];
  const touched = { auto: 0, resume: 0 };
  const deps = {
    runtimeConfig: () => ({ autonomyEnabled: over.autonomy ?? true }),
    scheduler: async () => ({ outcome: "applied", workspacesScanned: 1, promotionsScanned: 0, proposed: [], autonomyRuns: over.seeded ?? [], autonomyRunIds: (over.seeded ?? []).map((r) => r.runId), created: 0, existing: 0, skipped: [] }),
    schedulerDependencies: {},
    runWorker: async (_d: unknown, i: { runId: string }) => { workerRuns.push(i.runId); if (i.runId === over.failRun) throw new Error("worker down"); return { kind: over.workerKind ?? "empty", reasonCodes: [] }; },
    workerDependencies: {},
    reclaimAutonomyTasks: async () => [],
    lifecycle: { getRun: async () => null, listTasks: async () => [], startRun: async () => null, completeRun: async () => null, failRun: async () => null },
    resumeContactSelections: async () => { touched.resume += 1; return over.resume ?? { decisionsScanned: terminalResults.length, resumedRuns: over.resumed ?? [], results: terminalResults }; },
    ...(over.auto === undefined ? {} : { autoSelectContacts: async (...args: unknown[]) => { touched.auto += 1; return (over.auto as (...a: unknown[]) => unknown)(...args); } }),
  } as unknown as Parameters<typeof runBacklinkAutonomyProductionTick>[0];
  return { run: () => runBacklinkAutonomyProductionTick(deps, { at: AT, workerId: "t" }), workerRuns, touched };
}

async function s1FlagsAbsent() {
  const t = tick();
  const result = await t.run();
  assert.equal(result.disposition, "completed");
  assert.deepEqual(["autoContact", "autoContactSelectionResumedRuns"].filter((k) => k in result), [], "no B-04 key without the automatic dependency");
  assert.equal(result.contactSelectionTerminalRunsSkipped, 2);
  assert.deepEqual(result.contactSelectionTerminalReasonCodes, { RESUME_RUN_ALREADY_TERMINAL: 2 });
  assert.deepEqual(result.contactSelectionTerminalStatuses, { completed: 1, failed: 1, cancelled: 0 });
  assert.equal(result.runsFailed, 0, "terminal runs are never counted as failures");
  assert.deepEqual(t.workerRuns, [], "a terminal historical run is never handed to the worker");
  pass("R-1 flags absent: PR #101 result contract, no autoContact / autoContactSelectionResumedRuns");
}

async function s2Coexistence() {
  const summary = { disabled: false } as never;
  const t = tick({ auto: async () => ({ resumedRuns: [{ workspaceId: id(1), runId: id(60) }], summary }) });
  const result = await t.run();
  assert.equal(result.contactSelectionTerminalRunsSkipped, 2);
  assert.deepEqual(result.contactSelectionTerminalStatuses, { completed: 1, failed: 1, cancelled: 0 });
  assert.equal(result.autoContactSelectionResumedRuns, 1);
  assert.equal(result.autoContact, summary);
  assert.equal(result.contactSelectionResumedRuns, 0);
  pass("R-2 flags on: PR #101 terminal counters and B-04 counters coexist in the same result");
  return t;
}

async function s3TerminalIgnoredAutoWorks() {
  const t = tick({ auto: async () => ({ resumedRuns: [{ workspaceId: id(1), runId: id(61) }], summary: { disabled: false } }) });
  await t.run();
  assert.ok(t.workerRuns.includes(id(61)), "the automatic run reaches the worker");
  assert.ok(!t.workerRuns.includes(id(901)) && !t.workerRuns.includes(id(903)), "terminal historical runs never reach the worker");
  pass("R-3 historical terminal run ignored while the automatic step still feeds the worker");
}

async function s4AutoFailureWorkerStillRuns() {
  const seeded = [{ workspaceId: id(1), runId: id(70) }];
  const t = tick({ seeded, auto: async () => { throw new Error("postgres://user:secret@host/db"); } });
  const result = await t.run();
  assert.deepEqual(t.workerRuns, [id(70)], "the historical worker still runs");
  assert.equal(result.autoContact?.stepFailed, true);
  assert.ok(!JSON.stringify(result).includes("secret"), "no message leaks");
  assert.equal(result.contactSelectionTerminalRunsSkipped, 2, "PR #101 counters survive the automatic step failure");
  pass("R-4 automatic step failure: historical worker still executed, PR #101 counters intact, no leak");
}

async function s5AutonomyDisabled() {
  const t = tick({ autonomy: false, auto: async () => ({ resumedRuns: [], summary: { disabled: false } }) });
  const result = await t.run();
  assert.equal(result.disposition, "disabled");
  assert.deepEqual([result.contactSelectionTerminalRunsSkipped, result.contactSelectionTerminalReasonCodes, result.contactSelectionTerminalStatuses], [0, {}, { completed: 0, failed: 0, cancelled: 0 }]);
  assert.deepEqual(t.touched, { auto: 0, resume: 0 }, "no resume and no automatic access when autonomy is off");
  assert.deepEqual(t.workerRuns, []);
  pass("R-5 autonomy disabled: terminal counters at zero, no automatic access");
}

function s6ConcurrencyProtections() {
  const root = resolve(__dirname, "..");
  const composition = readFileSync(`${root}/lib/automation/backlink-autonomy-production-composition.ts`, "utf8");
  const service = readFileSync(`${root}/lib/automation/backlink-contact-selection-resume-service.ts`, "utf8");
  assert.match(composition, /getRun: \(workspaceId, runId\) => getAutomationRunById\(client, \{ workspaceId, runId \}\)/);
  assert.match(service, /AUTOMATION_TASK_RUN_WORKSPACE_OR_STATE_MISMATCH/);
  assert.match(service, /P0001/);
  assert.match(service, /getRun/);
  pass("R-6 PR #101 concurrency protections wired (getRun port, narrow P0001 recognition); behavior covered by the PR #101 suites run on this tree");
}

const run = (w: number, r: number): Run => ({ workspaceId: id(w), runId: id(r) });
const auto = (runs: Run[]) => async () => ({ resumedRuns: runs, summary: { disabled: false } });

async function t1ThreeSources() {
  const same = run(1, 80);
  const t = tick({ seeded: [same], resumed: [same], auto: auto([same]), workerKind: "completed" });
  const result = await t.run();
  assert.equal(result.duplicateRunsSkipped, 2, "extra occurrences, not groups");
  assert.deepEqual(t.workerRuns, [id(80), id(80), id(80)], "one traversal = the normal 3 worker steps, not 9");
  assert.equal(result.workerSteps, 3);
  pass("T1 same pair in the three sources: one traversal (3 normal worker steps), duplicateRunsSkipped = 2");
}
async function t2SameSource() {
  const r = run(1, 81);
  const t = tick({ seeded: [r, r, r], resumed: [], auto: auto([]) });
  const result = await t.run();
  assert.deepEqual([result.duplicateRunsSkipped, t.workerRuns.length], [2, 1]);
  pass("T2 duplicate inside one source: handled once, duplicateRunsSkipped = 2");
}
async function t3Distinct() {
  const t = tick({ seeded: [run(1, 82)], resumed: [run(1, 83)], auto: auto([run(2, 84)]) });
  const result = await t.run();
  assert.deepEqual([...t.workerRuns].sort(), [id(82), id(83), id(84)].sort());
  assert.equal(result.duplicateRunsSkipped, 0);
  pass("T3 distinct runs: all processed, duplicateRunsSkipped = 0");
}
async function t4SameRunIdTwoWorkspaces() {
  const t = tick({ seeded: [run(1, 85), run(2, 85)], resumed: [], auto: auto([]) });
  const result = await t.run();
  assert.deepEqual([t.workerRuns.length, result.duplicateRunsSkipped], [2, 0], "same runId in two workspaces is not merged");
  pass("T4 same runId in two workspaces: both processed, no merge");
}
async function t5Order() {
  const t = tick({ seeded: [run(1, 90), run(1, 91)], resumed: [run(1, 92), run(1, 90)], auto: auto([run(1, 93), run(1, 91), run(1, 92)]) });
  await t.run();
  assert.deepEqual(t.workerRuns, [id(90), id(91), id(92), id(93)], "first-appearance order: scheduler, historical, automatic");
  pass("T5 first-appearance order kept (scheduler, historical resume, automatic resume)");
}
async function t6NextTick() {
  const r = run(1, 94);
  const t = tick({ seeded: [r], resumed: [r], auto: auto([r]) });
  await t.run(); await t.run();
  assert.deepEqual(t.workerRuns, [id(94), id(94)], "the same run is taken again at the next tick: nothing persists");
  pass("T6 same run resumed at the next tick: no persistent cache");
}
async function t7RunFailureIsolated() {
  const t = tick({ seeded: [run(1, 95), run(1, 96)], resumed: [run(1, 95)], auto: auto([run(1, 97)]), failRun: id(95) });
  const result = await t.run();
  assert.equal(result.runsFailed, 1, "the failing unique run is counted once, not once per source");
  assert.deepEqual(result.runFailures.map((f) => f.runId), [id(95)]);
  assert.deepEqual(Object.keys(result.runFailures[0]).sort(), ["errorCode", "errorType", "runId", "workspaceId"]);
  assert.ok(t.workerRuns.includes(id(96)) && t.workerRuns.includes(id(97)), "other runs continue");
  assert.equal(result.duplicateRunsSkipped, 1);
  pass("T7 error of one unique run: other runs continue, failure counted once, no extra identifier");
}
async function t8FlagsAbsent() {
  const saved = { ...process.env };
  process.env.SUPABASE_SERVICE_ROLE_KEY = "test-key-not-real"; process.env.NEXT_PUBLIC_SUPABASE_URL = "http://127.0.0.1:9";
  try {
    delete process.env.BACKLINK_AUTO_CONTACT_SELECTION_ENABLED; delete process.env.BACKLINK_AUTO_CONTACT_CONTINUATION_ENABLED;
    assert.equal(createBacklinkAutonomyProductionDependencies().autoSelectContacts, undefined, "no dedicated connection can be opened");
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
  const result = await tick({ seeded: [run(1, 98)], resumed: [run(1, 98)] }).run();
  assert.deepEqual(["autoContact", "autoContactSelectionResumedRuns"].filter((k) => k in result), []);
  assert.equal(result.duplicateRunsSkipped, 1);
  pass("T8 flags absent: dependency not composed, no autoContact key, deduplication still applies");
}
async function t9CountersPreserved() {
  const same = run(1, 99);
  const result = await tick({ seeded: [same], resumed: [same], auto: auto([same, run(1, 100)]) }).run();
  assert.deepEqual([result.contactSelectionResumedRuns, result.autoContactSelectionResumedRuns, result.seededRuns], [1, 2, 1], "per-source counters are not reduced by deduplication");
  assert.equal(result.contactSelectionTerminalRunsSkipped, 2);
  assert.deepEqual(result.contactSelectionTerminalStatuses, { completed: 1, failed: 1, cancelled: 0 });
  assert.deepEqual(result.contactSelectionTerminalReasonCodes, { RESUME_RUN_ALREADY_TERMINAL: 2 });
  assert.ok(result.autoContact != null);
  assert.equal(result.duplicateRunsSkipped, 2);
  pass("T9 PR #101 and B-04 counters preserved next to duplicateRunsSkipped");
}
async function t10Disabled() {
  const result = await tick({ autonomy: false, seeded: [run(1, 1)], resumed: [run(1, 1)] }).run();
  assert.deepEqual([result.disposition, result.duplicateRunsSkipped], ["disabled", 0]);
  pass("T10 autonomy disabled: duplicateRunsSkipped = 0");
}
async function t11TerminalNeverToWorker() {
  const t = tick({ seeded: [], resumed: [], auto: auto([run(1, 101)]) });
  await t.run();
  assert.ok(!t.workerRuns.includes(id(901)) && !t.workerRuns.includes(id(903)));
  pass("T11 historical terminal runs are never handed to the worker");
}
async function t12NoDuplicate() {
  const result = await tick({ seeded: [run(1, 102)], resumed: [], auto: auto([]) }).run();
  assert.equal(result.duplicateRunsSkipped, 0);
  pass("T12 no duplicate: duplicateRunsSkipped = 0");
}

async function main() {
  await s1FlagsAbsent(); await s2Coexistence(); await s3TerminalIgnoredAutoWorks(); await s4AutoFailureWorkerStillRuns(); await s5AutonomyDisabled(); s6ConcurrencyProtections();
  await t1ThreeSources(); await t2SameSource(); await t3Distinct(); await t4SameRunIdTwoWorkspaces(); await t5Order(); await t6NextTick(); await t7RunFailureIsolated();
  await t8FlagsAbsent(); await t9CountersPreserved(); await t10Disabled(); await t11TerminalNeverToWorker(); await t12NoDuplicate();
  console.log(`RECONCILIATION-01-R1 validation completed: ${passed.length}/18`);
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
