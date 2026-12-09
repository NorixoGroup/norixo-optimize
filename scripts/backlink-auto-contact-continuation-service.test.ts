/** AUTO-CONTACT-ALT-01-C-02-B-03: continuation service and ports, T-U04-T-U15. No database, no network: simulated ports and a scripted pool. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { inspect } from "node:util";
import {
  AUTO_CONTACT_ATTEMPT_BEGIN_DISPOSITIONS, AUTO_CONTACT_CONTINUATION_DEFAULT_BUDGETS, AUTO_CONTACT_DISCOVERY_DISPOSITIONS,
  AUTO_CONTACT_EXECUTION_DISPOSITIONS, AUTO_CONTACT_PREPARATION_BEGIN_DISPOSITIONS, AUTO_CONTACT_PREPARATION_DISPOSITIONS,
  autoContactContinuationWorkspaceWindow, runBacklinkAutoContactContinuationTick,
  type AutoContactContinuationPorts, type AutoContactContinuationTickInput, type AutoContactExecution, type AutoContactPreparation,
} from "../lib/automation/backlink-auto-contact-continuation-service";
import {
  AUTO_CONTACT_EVALUATOR_ROLE, AUTO_CONTACT_WRITER_ROLE, AutoContactPostgresError, createAutoContactPostgres, readAutoContactPostgresConfig,
  type AutoContactPool, type AutoContactPoolClient,
} from "../lib/automation/backlink-auto-contact-postgres";
import { createAutoContactContinuationPostgresPorts } from "../lib/automation/backlink-auto-contact-postgres-ports";
import { isBacklinkAutoContactContinuationEnabled } from "../lib/automation/backlink-auto-contact-selection-config";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const WS = id(1), D1 = id(101), D2 = id(102), D3 = id(103), TOKEN = "7e000000-0000-4000-8000-000000000001", SUCCESSOR = id(900);
const AT = "2026-12-05T12:00:00.000Z", ON = { BACKLINK_AUTO_CONTACT_CONTINUATION_ENABLED: "true" };
const passed: string[] = [];
const pass = (label: string) => { passed.push(label); console.log(`PASS ${label}`); };

const control = (workspaceId: string, over: Record<string, unknown> = {}) => ({ workspaceId, backlinksEnabled: true, disabledReason: null, backlinkAutonomyEnabled: true, ...over });
const candidate = (decisionId: string) => ({ predecessorDecisionId: decisionId, sourceResolutionTaskId: id(500), opportunityId: id(600), chainDepth: 1, state: "pending" as const });
const eligible = (...ids: string[]) => ids.map((decisionId) => ({ decisionId, disposition: "ELIGIBLE" as const }));
const ready = { disposition: "READY" as const, attemptId: TOKEN, nextAttemptAt: AT, reasonCodes: [] };
const prepared = (disposition: AutoContactPreparation["disposition"] = "created", over: Partial<AutoContactPreparation> = {}): AutoContactPreparation =>
  ({ disposition, state: "pending", reasonCodes: ["MAILBOX_UNDELIVERABLE"], exclusionId: id(700), nextAttemptAt: null, ...over });
const executed = (disposition: AutoContactExecution["disposition"] = "created", over: Partial<AutoContactExecution> = {}): AutoContactExecution =>
  ({ disposition, state: "continued", successorDecisionId: SUCCESSOR, outcome: "AUTO_SELECTED", reasonCodes: [], nextAttemptAt: null, deferredRetryCount: 0, predecessorChainDepth: 1, ...over });
const unproven = { state: null, reasonCodes: ["PREPARATION_ADMISSIBILITY_UNPROVEN"], nextAttemptAt: null };
const confirmed = () => new AutoContactPostgresError("AUTO_CONTACT_PG_QUERY_FAILED", { sqlState: "57014" });
const uncertain = () => new AutoContactPostgresError("AUTO_CONTACT_PG_COMMIT_FAILED", { commitOutcome: "unknown" });

type Overrides = { [K in keyof AutoContactContinuationPorts]?: (...args: Parameters<AutoContactContinuationPorts[K]>) => unknown };
function world(over: Overrides = {}) {
  const calls: [string, ...unknown[]][] = [];
  const defaults: AutoContactContinuationPorts = {
    listWorkspaceControls: async () => [control(WS)],
    discover: async () => [],
    listContinuationCandidates: async () => [],
    beginPreparation: async () => ready,
    prepare: async () => prepared(),
    reportPreparationError: async () => ({ state: "retry_scheduled", reasonCodes: ["PREPARATION_ERROR"], nextAttemptAt: AT }),
    beginAttempt: async () => ({ disposition: "READY", attemptId: TOKEN, nextAttemptAt: AT }),
    execute: async () => executed(),
    reportExecutionError: async () => ({ state: "retry_scheduled", nextAttemptAt: AT }),
    listStops: async () => [],
  };
  const ports = Object.fromEntries(Object.keys(defaults).map((name) => [name, async (...args: unknown[]) => {
    calls.push([name, ...args]);
    const fn = (over as Record<string, ((...a: unknown[]) => unknown) | undefined>)[name] ?? (defaults as unknown as Record<string, (...a: unknown[]) => unknown>)[name]!;
    return fn(...args);
  }])) as unknown as AutoContactContinuationPorts;
  const names = (name: string) => calls.filter((c) => c[0] === name);
  return { ports, calls, names, count: (name: string) => names(name).length };
}
const sleeps: number[] = [];
const tick = (ports: AutoContactContinuationPorts, input: Partial<AutoContactContinuationTickInput> = {}) =>
  runBacklinkAutoContactContinuationTick(ports, { scheduledAt: AT, env: ON, sleep: async (ms) => { sleeps.push(ms); }, ...input });
/** throws the first `times` calls, AFTER recording the call */
function failing<T>(error: () => unknown, then: T, times = 1) {
  let seen = 0;
  return async () => { if (seen++ < times) throw error(); return then; };
}
const WRITES = ["beginPreparation", "prepare", "reportPreparationError", "beginAttempt", "execute", "reportExecutionError"];
const sequence = (w: ReturnType<typeof world>) => w.calls.map((c) => c[0]).filter((n) => WRITES.includes(n));

// ------------------------------------------------------------------------------------------------ port mapping (closed)
function pool(rows: Record<string, unknown>[]) {
  const sql: string[] = [], values: unknown[][] = [], commits: string[] = [];
  let created = 0;
  const createPool = (): AutoContactPool => {
    created++;
    const client: AutoContactPoolClient = {
      on: () => undefined, release: () => undefined,
      query: async (text: string, v: unknown[] = []) => {
        if (text.startsWith("select session_user")) return { rows: [{ session_identity: AUTO_CONTACT_WRITER_ROLE, current_identity: AUTO_CONTACT_WRITER_ROLE, rolsuper: false, rolbypassrls: false, rolcreaterole: false, rolcreatedb: false, rolreplication: false }] };
        if (text.includes("public.")) { sql.push(text); values.push(v); return { rows }; }
        if (text === "commit" || text === "rollback") commits.push(text);
        return { rows: [], command: text === "commit" ? "COMMIT" : undefined };
      },
    };
    return { on: () => undefined, end: async () => undefined, connect: async () => client };
  };
  const url = (user: string) => `postgresql://${user}:synthetic-fixture@db.fixture.invalid/postgres`;
  const config = readAutoContactPostgresConfig({ BACKLINK_AUTO_CONTACT_WRITER_DATABASE_URL: url(AUTO_CONTACT_WRITER_ROLE), BACKLINK_AUTO_CONTACT_EVALUATOR_DATABASE_URL: url(AUTO_CONTACT_EVALUATOR_ROLE) });
  assert.equal(config.status, "enabled");
  const database = createAutoContactPostgres((config as Extract<typeof config, { status: "enabled" }>).config, { createPool });
  return { ports: createAutoContactContinuationPostgresPorts(database), sql, values, commits, created: () => created };
}
type Mapping = [string, (p: ReturnType<typeof createAutoContactContinuationPostgresPorts>) => Promise<unknown>, Record<string, unknown>[], unknown, Record<string, unknown>[][]];
async function mapping() {
  const at = "2026-12-05T10:00:00.5+00:00";
  const discovery = { decision_id: D1, disposition: "ELIGIBLE" };
  const listed = { predecessor_decision_id: D1, source_resolution_task_id: D2, opportunity_id: D3, chain_depth: 2, continuation_state: "deferred" };
  const begun = { disposition: "READY", attempt_id: TOKEN, next_attempt_at: at, reason_codes: [] };
  const preparation = { disposition: "created", continuation_state: "pending", reason_codes: ["MAILBOX_UNDELIVERABLE"], exclusion_id: D2, next_attempt_at: null };
  const prepReport = { continuation_state: null, reason_codes: ["PREPARATION_ADMISSIBILITY_UNPROVEN"], next_attempt_at: null };
  const execution = { disposition: "created", continuation_state: "continued", successor_decision_id: D2, outcome: "AUTO_SELECTED", reason_codes: [], next_attempt_at: null, deferred_retry_count: 0, predecessor_chain_depth: 1 };
  const execReport = { continuation_state: "retry_scheduled", next_attempt_at: at };
  const stop = { notice_id: "9007199254740993", decision_id: D1, category: "technical_limit", reason: "TECHNICAL_RETRIES_EXHAUSTED", first_detected_at: at, continuation_state: null };
  const supervision = { predecessor_decision_id: D1, source_resolution_task_id: D2, opportunity_id: D3, chain_depth: 1, supervision_reason: "R", supervision_since: at };
  const noted = { note_id: "7", note: "text", producer: AUTO_CONTACT_WRITER_ROLE, created_at: at };
  const cases: Mapping[] = [
    ["discover", (p) => p.discover(WS, 25), [discovery], [{ decisionId: D1, disposition: "ELIGIBLE" }], [[{ ...discovery, disposition: "MAYBE" }], [{ ...discovery, decision_id: "x" }]]],
    ["listContinuationCandidates", (p) => p.listContinuationCandidates(WS, 25), [listed], [{ predecessorDecisionId: D1, sourceResolutionTaskId: D2, opportunityId: D3, chainDepth: 2, state: "deferred" }],
      [[{ ...listed, continuation_state: "queued" }], [{ ...listed, chain_depth: "2" }]]],
    ["beginPreparation", (p) => p.beginPreparation(WS, D1), [begun], { disposition: "READY", attemptId: TOKEN, nextAttemptAt: at, reasonCodes: [] },
      [[{ ...begun, attempt_id: null }], [{ ...begun, disposition: "NOT_DUE" }], [{ ...begun, disposition: "GO" }], [], [begun, begun]]],
    ["prepare", (p) => p.prepare(WS, D1, TOKEN), [preparation], { disposition: "created", state: "pending", exclusionId: D2, reasonCodes: ["MAILBOX_UNDELIVERABLE"], nextAttemptAt: null },
      [[{ ...preparation, exclusion_id: null }], [{ ...preparation, continuation_state: null }], [{ ...preparation, disposition: "done" }], [{ ...preparation, reason_codes: "x" }]]],
    ["reportPreparationError", (p) => p.reportPreparationError(WS, D1, TOKEN), [prepReport], { state: null, reasonCodes: ["PREPARATION_ADMISSIBILITY_UNPROVEN"], nextAttemptAt: null },
      [[{ ...prepReport, reason_codes: null }], [{ ...prepReport, continuation_state: "lost" }]]],
    ["beginAttempt", (p) => p.beginAttempt(WS, D1), [{ disposition: "IN_PROGRESS", attempt_id: null, next_attempt_at: at }], { disposition: "IN_PROGRESS", attemptId: null, nextAttemptAt: at },
      [[{ disposition: "IN_PROGRESS", attempt_id: TOKEN, next_attempt_at: at }], [{ disposition: "NOT_PREPARED", attempt_id: null }]]],
    ["execute", (p) => p.execute(WS, D1, TOKEN), [execution], { disposition: "created", successorDecisionId: D2, state: "continued", outcome: "AUTO_SELECTED", reasonCodes: [], nextAttemptAt: null, deferredRetryCount: 0, predecessorChainDepth: 1 },
      [[{ ...execution, successor_decision_id: null }], [{ ...execution, disposition: "ok" }], [{ ...execution, outcome: "YES" }], [{ ...execution, deferred_retry_count: -1 }]]],
    ["reportExecutionError", (p) => p.reportExecutionError(WS, D1, TOKEN), [execReport], { state: "retry_scheduled", nextAttemptAt: at }, [[{ ...execReport, continuation_state: "x" }], []]],
    ["listStops", (p) => p.listStops(WS, 100, "0"), [stop], [{ noticeId: "9007199254740993", decisionId: D1, category: "technical_limit", reason: "TECHNICAL_RETRIES_EXHAUSTED", firstDetectedAt: at, state: null }],
      [[{ ...stop, notice_id: 7 }], [{ ...stop, notice_id: "-1" }], [{ ...stop, category: "other" }]]],
    ["listSupervisionFirstPage", (p) => p.listSupervisionFirstPage(WS, 10), [supervision], [{ predecessorDecisionId: D1, sourceResolutionTaskId: D2, opportunityId: D3, chainDepth: 1, supervisionReason: "R", supervisionSince: at }],
      [[{ ...supervision, supervision_reason: "" }]]],
    ["recordNote", (p) => p.recordNote(WS, "7", D1, "text"), [{ note_id: "7" }], "7", [[{ note_id: null }]]],
    ["listNotes", (p) => p.listNotes(WS, "7", "0", 10), [noted], [{ noteId: "7", note: "text", producer: AUTO_CONTACT_WRITER_ROLE, createdAt: at }], [[{ ...noted, note_id: "x" }]]],
  ];
  let refused = 0;
  for (const [label, invoke, rows, expected, invalid] of cases) {
    const ok = pool(rows);
    assert.deepEqual(await invoke(ok.ports), expected, label);
    assert.deepEqual(ok.commits, ["commit"], `${label}: one transaction`);
    assert.equal(ok.created(), 1, `${label}: writer login only`);
    for (const bad of invalid) {
      const closed = pool(bad);
      await assert.rejects(invoke(closed.ports), /AUTO_CONTACT_PG_CONTRACT_VIOLATION/, `${label}: ${JSON.stringify(bad)}`);
      assert.deepEqual(closed.commits, ["rollback"], `${label}: never committed`);
      refused++;
    }
  }
  // every disposition of the SQL contract is accepted
  for (const disposition of AUTO_CONTACT_DISCOVERY_DISPOSITIONS) await pool([{ decision_id: D1, disposition }]).ports.discover(WS, 1);
  for (const disposition of AUTO_CONTACT_PREPARATION_BEGIN_DISPOSITIONS) await pool([{ ...begun, disposition, attempt_id: disposition === "READY" ? TOKEN : null }]).ports.beginPreparation(WS, D1);
  for (const disposition of AUTO_CONTACT_PREPARATION_DISPOSITIONS) await pool([{ ...preparation, disposition }]).ports.prepare(WS, D1, TOKEN);
  for (const disposition of AUTO_CONTACT_ATTEMPT_BEGIN_DISPOSITIONS) await pool([{ disposition, attempt_id: disposition === "READY" ? TOKEN : null, next_attempt_at: null }]).ports.beginAttempt(WS, D1);
  for (const disposition of AUTO_CONTACT_EXECUTION_DISPOSITIONS) await pool([{ ...execution, disposition }]).ports.execute(WS, D1, TOKEN);
  pass(`T-U01c ${cases.length} continuation RPC mappings; ${refused} answers outside the contract fail closed`);
}

// ------------------------------------------------------------------------------------------------------------- service
async function u04() {
  const w = world();
  const result = await tick(w.ports);
  assert.deepEqual(w.calls.map((c) => c[0]), ["listWorkspaceControls", "listContinuationCandidates", "discover", "listStops"]);
  assert.deepEqual(sequence(w), []);
  assert.deepEqual([result.actionsUsed, result.successorsCreated, result.aborted, result.errorCodes], [0, 0, false, {}]);
  const refused = world({ discover: async () => AUTO_CONTACT_DISCOVERY_DISPOSITIONS.slice(1).map((disposition, i) => ({ decisionId: id(200 + i), disposition })) });
  const r = await tick(refused.ports);
  assert.deepEqual(sequence(refused), [], "only ELIGIBLE rows are ever prepared");
  assert.equal(Object.keys(r.discovered).length, 9);
  pass("T-U04 no candidate: no token, preparation or execution call");
}

async function u05() {
  const deferred = executed("NOT_SELECTED", { state: "deferred", outcome: "DEFERRED", successorDecisionId: null, nextAttemptAt: "2026-12-06T12:00:00Z", deferredRetryCount: 3 });
  const w = world({ listContinuationCandidates: async () => [candidate(D1), candidate(D1)], execute: async () => deferred });
  const r = await tick(w.ports);
  assert.deepEqual(sequence(w), ["beginAttempt", "execute"], "one acquisition per decision and per tick, no early retry");
  assert.deepEqual([r.executions, r.successorsCreated, r.circuitBreakerTrips], [{ NOT_SELECTED: 1 }, 0, 0]);
  for (const disposition of ["NOT_DUE", "TERMINAL", "IN_PROGRESS", "EXPIRED"] as const) {
    const early = world({ listContinuationCandidates: async () => [candidate(D1)], beginAttempt: async () => ({ disposition, attemptId: null, nextAttemptAt: AT }) });
    const result = await tick(early.ports);
    assert.deepEqual(sequence(early), ["beginAttempt"], disposition);
    assert.equal(result.actionsUsed, 0, "an answer without a token spends no slot");
  }
  const source = readFileSync("lib/automation/backlink-auto-contact-continuation-service.ts", "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
  assert.ok(!/nextAttemptAt\s*[<>=+-]|setDate|setHours|86_?400|3_?600_?000|score|threshold/i.test(source.replace(/nextAttemptAt: string \| null/g, "")), "no schedule, delay or score is computed in TypeScript");
  pass("T-U05 business deferral (D6): the SQL schedule is never read, shortened or retried by TypeScript");
}

async function u06() {
  const retry = executed("RETRY_LATER", { state: "retry_scheduled", successorDecisionId: null, outcome: null });
  const w = world({ listContinuationCandidates: async () => [candidate(D1)], execute: async () => retry });
  const r = await tick(w.ports);
  assert.deepEqual([sequence(w), r.executions], [["beginAttempt", "execute"], { RETRY_LATER: 1 }]);
  const terminal = world({
    listContinuationCandidates: async () => [candidate(D1)], beginAttempt: async () => ({ disposition: "TERMINAL", attemptId: null, nextAttemptAt: null }),
    listStops: async () => [{ noticeId: "1", decisionId: D1, category: "technical_limit", reason: "TECHNICAL_RETRIES_EXHAUSTED", firstDetectedAt: AT, state: "supervision_required" }],
  });
  const t = await tick(terminal.ports);
  assert.deepEqual([sequence(terminal), t.notices], [["beginAttempt"], { technical_limit: 1 }]);
  pass("T-U06 technical budget (D10): counted by SQL only; an exhausted series is only reported in supervision");
}

async function u07() {
  for (const over of [{ backlinksEnabled: false }, { disabledReason: "manual" }, { backlinkAutonomyEnabled: false }]) {
    const w = world({ listWorkspaceControls: async () => [control(WS, over)] });
    const r = await tick(w.ports);
    assert.deepEqual([w.calls.length, r.workspacesScanned], [1, 0], JSON.stringify(over));
  }
  const between = world({
    discover: async () => eligible(D1, D2), beginAttempt: async () => ({ disposition: "SUSPENDED", attemptId: null, nextAttemptAt: null }),
  });
  const r = await tick(between.ports);
  assert.deepEqual(sequence(between), ["beginPreparation", "prepare", "beginAttempt"], "suspended between phases: nothing more for that workspace");
  assert.deepEqual([r.actionsUsed, r.reports, between.count("listStops")], [0, 0, 0]);
  const during = world({ discover: async () => eligible(D1, D2), prepare: async () => prepared("WORKSPACE_AUTONOMY_DISABLED", { state: null, exclusionId: null }) });
  await tick(during.ports);
  assert.deepEqual(sequence(during), ["beginPreparation", "prepare"]);
  const atBegin = world({ discover: async () => eligible(D1, D2), beginPreparation: async () => ({ disposition: "SUSPENDED", attemptId: null, nextAttemptAt: null, reasonCodes: [] }) });
  await tick(atBegin.ports);
  assert.deepEqual(sequence(atBegin), ["beginPreparation"]);
  assert.ok(!Object.keys(between.ports).some((name) => /control/i.test(name) && name !== "listWorkspaceControls"), "no port can re-enable a workspace");
  pass("T-U07 disabled workspace before and between phases: suspended, nothing debited by the client, never re-enabled");
}

async function u08() {
  // reply lost / COMMIT uncertain after prepare and after the writer: same token, replayed once
  for (const error of [uncertain, () => new Error("socket closed")]) {
    const w = world({ discover: async () => eligible(D1), prepare: failing(error, prepared()), execute: failing(error, executed()) });
    const r = await tick(w.ports);
    assert.deepEqual(sequence(w), ["beginPreparation", "prepare", "prepare", "beginAttempt", "execute", "execute"]);
    assert.deepEqual([...w.names("prepare"), ...w.names("execute")].map((c) => c[3]), [TOKEN, TOKEN, TOKEN, TOKEN]);
    assert.deepEqual([r.uncertainOutcomes, r.replays, r.reports, r.successorsCreated], [2, 2, 0, 1]);
  }
  // a CONFIRMED failure is reported with the same token, never replayed
  const failed = world({ discover: async () => eligible(D1), prepare: failing(confirmed, prepared()) });
  const f = await tick(failed.ports);
  assert.deepEqual(sequence(failed), ["beginPreparation", "prepare", "reportPreparationError"]);
  assert.deepEqual([failed.names("reportPreparationError")[0]![3], f.uncertainOutcomes, f.replays, f.preparations], [TOKEN, 0, 0, { "reported:retry_scheduled": 1 }]);
  for (const code of ["AUTO_CONTACT_PG_TRANSACTION_ABORTED", "AUTO_CONTACT_PG_CONTRACT_VIOLATION", "AUTO_CONTACT_PG_QUERY_FAILED"] as const) {
    const w = world({ listContinuationCandidates: async () => [candidate(D1)], execute: failing(() => new AutoContactPostgresError(code), executed()) });
    await tick(w.ports);
    assert.deepEqual(sequence(w), ["beginAttempt", "execute", "reportExecutionError"], code);
  }
  // uncertain twice: report with the same token; a stored success answers the report
  const twice = world({ listContinuationCandidates: async () => [candidate(D1)], execute: failing(uncertain, executed(), 2), reportExecutionError: async () => ({ state: "continued", nextAttemptAt: null }) });
  const t = await tick(twice.ports);
  assert.deepEqual(sequence(twice), ["beginAttempt", "execute", "execute", "reportExecutionError"]);
  assert.deepEqual([t.successorsCreated, t.circuitBreakerTrips], [1, 0]);
  // lost acquisition: no token is known, nothing is guessed, no second begin
  for (const [error, unknown, plain] of [[uncertain, 1, 0], [confirmed, 0, 1]] as const) {
    const lost = world({ discover: async () => eligible(D1, D1), beginPreparation: failing(error, ready, 9), listContinuationCandidates: async () => [candidate(D2), candidate(D2)], beginAttempt: failing(error, null, 9) });
    const r = await tick(lost.ports);
    assert.deepEqual([r.acquisitionsUnknown, r.preTokenErrors, r.reports, r.replays], [unknown * 2, plain * 2, 0, 0]);
    assert.deepEqual([lost.count("prepare"), lost.count("execute"), lost.count("beginAttempt"), lost.count("beginPreparation")], [0, 0, 1, 1], "a repeated row is never begun twice");
  }
  pass("T-U08 lost reply or uncertain COMMIT replays the same token; a confirmed rollback is reported; a lost acquisition is never guessed");
}

async function u09() {
  const lease = executed("RETRY_LATER", { state: "retry_scheduled", successorDecisionId: null, reasonCodes: ["ATTEMPT_LEASE_EXPIRED"] });
  const w = world({ listContinuationCandidates: async () => [candidate(D1)], execute: async () => lease });
  await tick(w.ports);
  assert.deepEqual(sequence(w), ["beginAttempt", "execute"], "an expired token is read as an answer; no new token in the same tick");
  const prep = world({ discover: async () => eligible(D1), beginPreparation: async () => ({ disposition: "EXPIRED", attemptId: null, nextAttemptAt: AT, reasonCodes: [] }) });
  await tick(prep.ports);
  assert.deepEqual(sequence(prep), ["beginPreparation"]);
  // duplicate report: the first report was committed but its reply lost; the second returns the stored result
  const dup = world({ listContinuationCandidates: async () => [candidate(D1)], execute: failing(confirmed, executed()), reportExecutionError: failing(uncertain, { state: "retry_scheduled", nextAttemptAt: AT }) });
  const d = await tick(dup.ports);
  assert.deepEqual([sequence(dup), d.reportErrors, d.leaseFallbacks], [["beginAttempt", "execute", "reportExecutionError", "reportExecutionError"], 1, 0]);
  // late replay: stored result accepted as an answer
  const late = world({ listContinuationCandidates: async () => [candidate(D1)], execute: failing(uncertain, executed("replayed")) });
  assert.equal((await tick(late.ports)).executions.replayed, 1);
  // a token the server does not know is a programming anomaly: no loop
  for (const [lane, code] of [["execute", "CONTINUATION_ATTEMPT_NOT_FOUND"], ["prepare", "CONTINUATION_PREPARATION_ATTEMPT_NOT_FOUND"]] as const) {
    const unknown = () => new AutoContactPostgresError("AUTO_CONTACT_PG_QUERY_FAILED", { sqlState: "P0001", databaseCode: code });
    const a = world({ discover: async () => (lane === "prepare" ? eligible(D1) : []), listContinuationCandidates: async () => (lane === "execute" ? [candidate(D1)] : []), [lane]: failing(unknown, null, 9) });
    const r = await tick(a.ports);
    assert.deepEqual([a.count(lane), a.count("reportExecutionError") + a.count("reportPreparationError"), r.tokenAnomalies], [1, 0, 1]);
    const atReport = world({ listContinuationCandidates: async () => [candidate(D1)], execute: failing(confirmed, null), reportExecutionError: failing(unknown, null, 9) });
    assert.equal((await tick(atReport.ports)).reports, 1);
  }
  pass("T-U09 expired token, duplicate report, late replay and unknown token: idempotent reading, no loop");
}

async function u10() {
  // every report fails: at most 3, then the lease
  const w = world({ listContinuationCandidates: async () => [candidate(D1)], execute: failing(confirmed, null, 9), reportExecutionError: failing(confirmed, null, 9) });
  const r = await tick(w.ports);
  assert.deepEqual([w.count("execute"), w.count("reportExecutionError"), r.leaseFallbacks, r.reportErrors, r.executions], [1, 3, 1, 3, { lease: 1 }]);
  const worst = world({ listContinuationCandidates: async () => [candidate(D1)], execute: failing(uncertain, null, 9), reportExecutionError: failing(uncertain, null, 9) });
  await tick(worst.ports);
  assert.deepEqual([worst.count("execute"), worst.count("reportExecutionError")], [2, 3], "one replay and three reports at most per token");
  // ADMISSIBILITY_UNPROVEN: from prepare, exactly two more reports; from a report, three in total
  const direct = world({ discover: async () => eligible(D1), prepare: async () => prepared("ADMISSIBILITY_UNPROVEN", { state: null, exclusionId: null }), reportPreparationError: async () => unproven });
  sleeps.length = 0;
  const u = await tick(direct.ports);
  assert.deepEqual([sequence(direct), u.reports, u.leaseFallbacks, u.admissibilityUnproven, sleeps], [["beginPreparation", "prepare", "reportPreparationError", "reportPreparationError"], 2, 1, 3, [200, 200]]);
  const indirect = world({ discover: async () => eligible(D1), prepare: failing(confirmed, null), reportPreparationError: async () => unproven });
  await tick(indirect.ports);
  assert.equal(indirect.count("reportPreparationError"), 3);
  const resolved = world({ discover: async () => eligible(D1), prepare: async () => prepared("ADMISSIBILITY_UNPROVEN", { state: null, exclusionId: null }), reportPreparationError: failing(confirmed, { state: "retry_scheduled", reasonCodes: ["PREPARATION_ERROR"], nextAttemptAt: AT }) });
  const s = await tick(resolved.ports);
  assert.deepEqual([s.leaseFallbacks, s.preparations], [0, { ADMISSIBILITY_UNPROVEN: 1, "reported:retry_scheduled": 1 }]);
  // circuit breaker: two consecutive contentions stop both lanes for the whole tick; supervision still read
  const second = id(2);
  for (const contention of ["RETRY_LATER", "LOCK_TIMEOUT"] as const) {
    const b = world({
      listWorkspaceControls: async () => [control(WS), control(second)],
      listContinuationCandidates: async () => [candidate(D1), candidate(D2), candidate(D3)],
      discover: async () => eligible(id(104)),
      execute: async () => executed(contention, { state: "retry_scheduled", successorDecisionId: null }),
    });
    const result = await tick(b.ports);
    assert.deepEqual([b.count("beginAttempt"), b.count("beginPreparation"), b.count("discover"), b.count("listContinuationCandidates"), b.count("listStops"), result.circuitBreakerTrips], [2, 0, 0, 1, 2, 1], contention);
  }
  const mixed = world({ discover: async () => eligible(D1, D2, D3), beginPreparation: async () => ({ disposition: "ADMISSIBILITY_UNPROVEN", attemptId: null, nextAttemptAt: null, reasonCodes: [] }) });
  await tick(mixed.ports);
  assert.equal(mixed.count("beginPreparation"), 2);
  // preparation successes do not hide a persistent execution contention; an execution success resets the count
  const alternating = world({ discover: async () => eligible(D1, D2, D3), execute: async () => executed("RETRY_LATER", { successorDecisionId: null }) });
  await tick(alternating.ports);
  assert.equal(alternating.count("execute"), 2);
  let n = 0;
  const healed = world({ listContinuationCandidates: async () => [1, 2, 3, 4].map((i) => candidate(id(300 + i))), execute: async () => (n++ % 2 === 0 ? executed("RETRY_LATER", { successorDecisionId: null }) : executed()) });
  assert.deepEqual([(await tick(healed.ports)).circuitBreakerTrips, healed.count("execute")], [0, 4]);
  // deadline: nothing is acquired after it, and no discovery
  let clock = 0;
  const bounded = world({ listContinuationCandidates: async () => [candidate(D1), candidate(D2)], execute: async () => { clock = 10; return executed(); } });
  const dl = await tick(bounded.ports, { deadlineAtMs: 10, now: () => clock });
  assert.deepEqual([bounded.count("beginAttempt"), bounded.count("discover"), dl.deadlineReached], [1, 0, true]);
  // unreachable login: the step stops after one call and never throws
  const down = () => new AutoContactPostgresError("AUTO_CONTACT_PG_CONNECTION_FAILED");
  const offline = world({ listWorkspaceControls: async () => [control(WS), control(second)], listContinuationCandidates: failing(down, null, 9) });
  const o = await tick(offline.ports);
  assert.deepEqual([o.aborted, offline.calls.length, o.preTokenErrors], [true, 2, 1]);
  const noControls = world({ listWorkspaceControls: failing(() => new Error("boom"), null, 9) });
  assert.equal((await tick(noControls.ports)).aborted, true);
  pass("T-U10 bounded replays and reports, two extra unproven reports, circuit breaker after two contentions, deadline and abort");
}

async function u11() {
  const ids = (from: number, n: number) => Array.from({ length: n }, (_, i) => id(from + i));
  const full = world({ listContinuationCandidates: async () => ids(1000, 25).map(candidate), discover: async () => eligible(...ids(2000, 25)) });
  const r = await tick(full.ports);
  assert.deepEqual(full.names("listContinuationCandidates").map((c) => c[2]), [25]);
  assert.deepEqual([r.actionsUsed, full.count("beginAttempt"), full.count("discover")], [5, 5, 0], "the prepared lane takes the slots first");
  const shared = world({ listContinuationCandidates: async () => ids(1000, 3).map(candidate), discover: async () => eligible(...ids(2000, 25)) });
  const s = await tick(shared.ports);
  assert.deepEqual(shared.names("discover").map((c) => c[2]), [25]);
  assert.deepEqual([s.actionsUsed, shared.count("beginAttempt"), shared.count("beginPreparation")], [5, 5, 2], "one shared action budget, never two");
  const many = world({ listWorkspaceControls: async () => ids(1, 3).map((w) => control(w)), listContinuationCandidates: async () => ids(1000, 25).map(candidate) });
  const m = await tick(many.ports);
  assert.deepEqual([m.actionsUsed, many.count("beginAttempt"), m.workspacesScanned], [10, 10, 3]);
  assert.deepEqual(many.names("listWorkspaceControls")[0]!.slice(1), [100]);
  const ineligible = world({ discover: async () => eligible(...ids(2000, 25)), beginPreparation: async () => ({ disposition: "NOT_ELIGIBLE", attemptId: null, nextAttemptAt: null, reasonCodes: [] }) });
  await tick(ineligible.ports);
  assert.equal(ineligible.count("beginPreparation"), 10, "preparation acquisitions are bounded per workspace");
  assert.deepEqual(AUTO_CONTACT_CONTINUATION_DEFAULT_BUDGETS, { workspaces: 5, actionsPerWorkspace: 5, actionsTotal: 10, discoveryLimit: 25, preparationBeginsPerWorkspace: 10 });
  for (const bad of [Number.NaN, -1, 1.5]) {
    const zero = world({ listContinuationCandidates: async () => [candidate(D1)] });
    assert.equal((await tick(zero.ports, { budgets: { actionsTotal: bad } })).actionsUsed, 0, `unreadable budget spends nothing: ${bad}`);
  }
  const clamped = world({ discover: async () => [] });
  await tick(clamped.ports, { budgets: { discoveryLimit: 5000 } });
  assert.equal(clamped.names("discover")[0]![2], 100);
  pass("T-U11 bounded pages (25/100), discovery once per workspace, one action budget shared by both lanes (5 per workspace, 10 per tick)");
}

async function u12() {
  const workspaces = Array.from({ length: 12 }, (_, i) => id(i + 1));
  for (const stepMinutes of [1, 5, 60, 1440]) {
    const served = new Set<string>();
    for (let t = 0; t < 200; t++) {
      const window = autoContactContinuationWorkspaceWindow(workspaces, new Date(Date.parse(AT) + t * stepMinutes * 60_000).toISOString(), 5);
      assert.equal(new Set(window).size, 5);
      window.forEach((w) => served.add(w));
    }
    assert.equal(served.size, 12, `every workspace is served with a ${stepMinutes}-minute schedule`);
  }
  const rotated = world({ listWorkspaceControls: async () => workspaces.map((w) => control(w)) });
  assert.equal((await tick(rotated.ports)).workspacesScanned, 5);
  // faulty decisions at the head of both lanes are skipped
  const heads = new Set([1000, 1001, 1002, 1003, 1004, 1005].map(id));
  const skip = world({
    listContinuationCandidates: async () => [...heads, D1].map(candidate),
    discover: async () => eligible(...heads, D2),
    beginAttempt: async (_w, d) => { if (heads.has(d)) throw confirmed(); return { disposition: "READY", attemptId: TOKEN, nextAttemptAt: AT }; },
    beginPreparation: async (_w, d) => { if (heads.has(d)) throw confirmed(); return ready; },
  });
  const r = await tick(skip.ports);
  assert.deepEqual([r.successorsCreated, r.preTokenErrors, skip.count("beginAttempt")], [2, 12, 8]);
  // a faulty discovery page or workspace does not block the prepared lane or the other workspaces
  const other = id(2);
  const faulty = world({
    listWorkspaceControls: async () => [control(WS), control(other)],
    listContinuationCandidates: async (w) => [candidate(w === WS ? D1 : D2)],
    discover: async (w) => { if (w === WS) throw confirmed(); return eligible(D3); },
  });
  const f = await tick(faulty.ports);
  assert.deepEqual([f.successorsCreated, f.preTokenErrors, faulty.count("discover")], [3, 1, 2]);
  pass("T-U12 rotation serves every workspace; faulty heads, discovery pages and workspaces never starve the others");
}

async function u13() {
  const notice = (n: number, state: "continued" | "supervision_required" | null, category: "technical_limit" | "repairable" = "technical_limit") =>
    ({ noticeId: String(n), decisionId: D1, category, reason: "R", firstDetectedAt: AT, state });
  const w = world({ listStops: async (_w, limit, after) => Array.from({ length: limit }, (_, i) => notice(Number(after) + i + 1, "supervision_required")) });
  const r = await tick(w.ports);
  assert.deepEqual(w.names("listStops").map((c) => c.slice(2)), [[100, "0"], [100, "100"], [100, "200"], [100, "300"], [100, "400"]]);
  assert.deepEqual([r.supervisionTruncated, r.notices], [true, { technical_limit: 500 }]);
  const again = await tick(w.ports);
  assert.equal(w.names("listStops")[5]![3], "0", "a full sweep restarts from zero");
  assert.deepEqual(again.notices, r.notices);
  const resolved = world({ listStops: async () => [notice(1, "continued"), notice(2, "supervision_required"), notice(3, null, "repairable")] });
  const s = await tick(resolved.ports);
  assert.deepEqual([s.notices, s.noticesResolved, s.supervisionTruncated], [{ technical_limit: 1, repairable: 1 }, 1, false]);
  const broken = world({ listWorkspaceControls: async () => [control(WS), control(id(2))], listStops: failing(confirmed, [], 1) });
  const b = await tick(broken.ports);
  assert.deepEqual([b.supervisionErrors, broken.count("listStops"), b.aborted], [1, 2, false]);
  assert.ok(!JSON.stringify(r).includes(D1), "aggregates only: no decision identifier");
  pass("T-U13 supervision: five pages of 100 with exclusive cursors, truncation flagged, resolved notices counted apart, aggregates only");
}

async function u14() {
  const w = pool([]);
  const full = w.ports;
  const ports: AutoContactContinuationPorts = { ...full, listWorkspaceControls: async () => [control(WS)] };
  let noteCalls = 0;
  const trapped = { ...ports, recordNote: async () => { noteCalls++; return "1"; }, listNotes: async () => { noteCalls++; return []; }, listSupervisionFirstPage: async () => { noteCalls++; return []; } };
  await tick(trapped);
  assert.equal(noteCalls, 0);
  assert.ok(w.sql.length > 0 && !w.sql.some((s) => /_note|_notes|_supervision/.test(s)), w.sql.join("\n"));
  const stops = world({ listContinuationCandidates: async () => [candidate(D1)], execute: failing(confirmed, null) });
  await tick(stops.ports);
  assert.ok(!stops.calls.some((c) => /note/i.test(c[0])));
  assert.ok(!/recordNote|listNotes|record_backlink_auto_contact_continuation_note/.test(readFileSync("lib/automation/backlink-auto-contact-continuation-service.ts", "utf8")));
  pass("T-U14 the orchestrator writes no operator note and never uses the non-exhaustive supervision page");
}

async function u15() {
  for (const env of [{}, { BACKLINK_AUTO_CONTACT_SELECTION_ENABLED: "true" }, ...["false", "TRUE", " true", "true ", "1", ""].map((v) => ({ BACKLINK_AUTO_CONTACT_CONTINUATION_ENABLED: v }))]) {
    assert.equal(isBacklinkAutoContactContinuationEnabled(env), false);
    const w = world({ listContinuationCandidates: async () => [candidate(D1)] });
    const r = await tick(w.ports, { env });
    assert.deepEqual([r.disabled, w.calls.length, r.workspacesScanned], [true, 0, 0], JSON.stringify(env));
    const database = pool([]);
    await tick({ ...database.ports, listWorkspaceControls: async () => assert.fail("no call") }, { env });
    assert.deepEqual([database.created(), database.sql.length], [0, 0], "no pool, no connection");
  }
  const saved = process.env.BACKLINK_AUTO_CONTACT_CONTINUATION_ENABLED;
  delete process.env.BACKLINK_AUTO_CONTACT_CONTINUATION_ENABLED;
  const w = world();
  assert.equal((await runBacklinkAutoContactContinuationTick(w.ports, { scheduledAt: AT })).disabled, true);
  if (saved !== undefined) process.env.BACKLINK_AUTO_CONTACT_CONTINUATION_ENABLED = saved;
  assert.equal(isBacklinkAutoContactContinuationEnabled(ON), true);
  // the service logs nothing and its result carries no error text
  const printed: unknown[] = [];
  const original = console.log;
  console.log = (...a: unknown[]) => { printed.push(a); };
  const secret = "S-fixture person@fixture.test postgresql://x";
  let result;
  try { result = await tick(world({ listContinuationCandidates: async () => [candidate(D1)], execute: failing(() => new Error(secret), null, 9), reportExecutionError: failing(() => new Error(secret), null, 9) }).ports); }
  finally { console.log = original; }
  assert.deepEqual(printed, []);
  assert.ok(!inspect(result, { depth: 5 }).includes("person@fixture.test") && !JSON.stringify(result).includes(TOKEN));
  pass("T-U15 flag absent or different from \"true\": zero port call, zero connection; nothing printed or leaked");
}

async function main() {
  await mapping();
  for (const test of [u04, u05, u06, u07, u08, u09, u10, u11, u12, u13, u14, u15]) await test();
  console.log(`ALT03 unit validation completed: ${passed.length}/13`);
}
main().catch((error: unknown) => { console.error(error); process.exitCode = 1; });
