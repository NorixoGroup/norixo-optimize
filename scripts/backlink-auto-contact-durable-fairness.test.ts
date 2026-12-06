/**
 * AUTO-CONTACT-ALT-01-C-02-B-05-B: PostgreSQL 16 validation of the durable fairness persistence (migration 20261204000000) and of
 * its TypeScript ports. Runs ONLY inside scripts/backlink-auto-contact-durable-fairness-postgres-harness.sh (disposable
 * instance, private socket, no TCP, synthetic data): no Supabase, no provider, no network.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { AUTO_CONTACT_EVALUATOR_ROLE, AUTO_CONTACT_WRITER_ROLE, AutoContactPostgresError, createAutoContactPostgres, type AutoContactPostgres } from "../lib/automation/backlink-auto-contact-postgres";
import { createAutoContactDurablePorts, type AutoContactDurablePorts, type AutoContactEngineLease } from "../lib/automation/backlink-auto-contact-durable-ports";

const PG_BIN = "/usr/local/opt/postgresql@16/bin";
const socket = process.env.ALT04_SOCKET ?? "";
const WS1 = "00000000-0000-4000-8000-000000000001";
const WS2 = "00000000-0000-4000-8000-000000000002";
const NIL = "00000000-0000-0000-0000-000000000000";
const wsId = (n: number) => `a0000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const lit = (v: unknown): string => v == null ? "null" : typeof v === "number" ? String(v) : `'${String(v).replaceAll("'", "''")}'`;
const psqlArgs = ["-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-h", socket, "-p", "55432", "-d", "postgres"];
const q = (sql: string, user?: string) => execFileSync(`${PG_BIN}/psql`, [...psqlArgs, ...(user ? ["-U", user] : []), "-c", sql], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const qErr = (sql: string, user?: string): string => { try { q(sql, user); return ""; } catch (error) { return String((error as { stderr?: unknown }).stderr ?? error); } };
const W = AUTO_CONTACT_WRITER_ROLE;
const passed: string[] = [];
const pass = (name: string) => { passed.push(name); console.log(`PASS ${name}`); };
const opened: AutoContactPostgres[] = [];
function connect(): AutoContactDurablePorts {
  const target = (user: string) => ({ kind: "socket" as const, directory: socket, port: 55432, database: "postgres", user });
  const database = createAutoContactPostgres({ writer: target(W), evaluator: target(AUTO_CONTACT_EVALUATOR_ROLE) });
  opened.push(database);
  return createAutoContactDurablePorts(database);
}
async function code(promise: Promise<unknown>): Promise<string> {
  try { await promise; } catch (error) {
    if (error instanceof AutoContactPostgresError) return error.databaseCode ?? error.code;
    throw error;
  }
  return "NO_ERROR";
}
const seconds = (iso: string) => (Date.parse(iso) - Date.now()) / 1000;
const near = (actual: number, expected: number, tolerance: number, what: string) => assert.ok(Math.abs(actual - expected) <= tolerance, `${what}: ${actual} vs ${expected}`);

function addWorkspaces(from: number, count: number) {
  q(`insert into workspaces select ('a0000000-0000-4000-8000-' || lpad(to_hex(i), 12, '0'))::uuid from generate_series(${from}, ${from + count - 1}) i;
     insert into automation_workspace_controls(workspace_id, backlinks_enabled, backlink_autonomy_enabled) select ('a0000000-0000-4000-8000-' || lpad(to_hex(i), 12, '0'))::uuid, true, true from generate_series(${from}, ${from + count - 1}) i`);
}
function reset() {
  q(`set session_replication_role = replica;
     truncate public.backlink_auto_contact_engine_lease, public.backlink_auto_contact_step_cursors, public.backlink_auto_contact_step_deferrals, public.backlink_auto_contact_step_deferral_events;
     truncate public.backlink_auto_contact_decisions, public.backlink_auto_contact_discovery_cursors cascade;
     delete from public.backlink_auto_contact_selection_attempts;
     delete from public.automation_workspace_controls where workspace_id >= 'a0000000-0000-4000-8000-000000000000';
     delete from public.workspaces where id >= 'a0000000-0000-4000-8000-000000000000';
     update public.automation_workspace_controls set backlinks_enabled = true, backlink_autonomy_enabled = true, disabled_reason = null`);
}
async function lease(ports: AutoContactDurablePorts): Promise<AutoContactEngineLease> {
  const result = await ports.acquireLease();
  assert.equal(result.status, "ACQUIRED");
  if (result.status !== "ACQUIRED") throw new Error("unreachable");
  return { token: result.token, fence: result.fence };
}
const expireLease = () => q("update public.backlink_auto_contact_engine_lease set lease_until = clock_timestamp() - interval '1 second' where owner_token is not null");
const cursor = (stage: string) => { const c = JSON.parse(q(`select to_jsonb(c) from public.backlink_auto_contact_step_cursors c where stage = ${lit(stage)}`)) as { last_workspace_id: string | null; generation: number; sweep_count: number }; return { last_workspace_id: c.last_workspace_id, generation: String(c.generation), sweep_count: String(c.sweep_count) }; };

// ------------------------------------------------------------------------------------------------------------ scenarios
async function t01Windows(p: AutoContactDurablePorts) {
  reset();
  const l = await lease(p);
  const w = await p.claimWindow(l, "selection");
  assert.deepEqual(w.members.map((m) => [m.workspaceId, m.origin, m.wrapped]), [[WS1, "forward", false], [WS2, "forward", false]]);
  assert.equal(cursor("selection").last_workspace_id, null);
  assert.equal((await p.claimWindow(l, "selection")).windowId, w.windowId, "the same owner generation gets the SAME uncommitted window");
  const c = await p.commitWindow(l, "selection", w.windowId, [WS1, WS2]);
  assert.deepEqual([c.status, c.advanced, c.swept], ["ADVANCED", 2, false]);
  assert.equal(cursor("selection").last_workspace_id, WS2);
  const wrap = await p.claimWindow(l, "selection");
  assert.deepEqual(wrap.members.map((m) => [m.workspaceId, m.wrapped]), [[WS1, true], [WS2, true]], "after the last workspace the parcours wraps");
  const c2 = await p.commitWindow(l, "selection", wrap.windowId, [WS1, WS2]);
  assert.equal(c2.swept, true);
  assert.equal(cursor("selection").sweep_count, "1");
  pass("T01 cursor creation and reading, window claim (idempotent for the same owner generation), commit of the settled prefix, wrap-around and sweep counter");
}
async function t02Concurrency(p1: AutoContactDurablePorts, p2: AutoContactDurablePorts) {
  reset();
  const results = await Promise.all([p1.acquireLease(), p2.acquireLease()]);
  assert.deepEqual(results.map((r) => r.status).sort(), ["ACQUIRED", "LEASED"], "two simultaneous sessions: exactly one owner");
  const owner = results.find((r) => r.status === "ACQUIRED")!;
  if (owner.status !== "ACQUIRED") throw new Error("unreachable");
  const l = { token: owner.token, fence: owner.fence };
  const first = await p1.claimWindow(l, "selection");
  const [a, b] = await Promise.all([p1.claimWindow(l, "selection"), p2.claimWindow(l, "selection")]);
  assert.deepEqual([a.windowId, b.windowId], [first.windowId, first.windowId], "concurrent claims of one owner see one window");
  const commits = await Promise.all([p1.commitWindow(l, "selection", first.windowId, [WS1]), p2.commitWindow(l, "selection", first.windowId, [WS1])]);
  assert.deepEqual(commits.map((c) => c.status).sort(), ["ADVANCED", "ALREADY_APPLIED"], "two concurrent commits of one window: advanced once, replayed once");
  assert.equal(cursor("selection").generation, "1");
  pass("T02 two concurrent sessions: one lease owner, one window, one commit (the other replays)");
}
async function t03LeaseFencing(p: AutoContactDurablePorts) {
  reset();
  const l1 = await lease(p);
  const w1 = await p.claimWindow(l1, "selection");
  expireLease();
  assert.equal(await code(p.commitWindow(l1, "selection", w1.windowId, [WS1])), "AUTO_CONTACT_DURABLE_LEASE_INVALID", "an expired lease cannot write");
  const renewed = await p.renewLease(l1);
  assert.equal(renewed.status, "RENEWED", "the owner may renew an expired lease nobody has taken");
  expireLease();
  const l2 = await lease(p);
  assert.equal(BigInt(l2.fence), BigInt(l1.fence) + BigInt(1), "a takeover bumps the fence");
  assert.equal((await p.renewLease(l1)).status, "LOST");
  for (const [name, call] of [
    ["commit", () => p.commitWindow(l1, "selection", w1.windowId, [WS1])],
    ["claim", () => p.claimWindow(l1, "selection")],
    ["record", () => p.recordDeferral(l1, "selection", w1.windowId, { workspaceId: WS1, kind: "workspace", subjectId: null, cause: "FAILURE", reasonCode: "TEST_FAILURE", eventId: randomUUID() })],
    ["clear", () => p.clearDeferral(l1, "selection", w1.windowId, { workspaceId: WS1, kind: "workspace", subjectId: null })],
    ["discover", () => p.discover(l1, WS1, 10)],
    ["ack", () => p.ackDiscovery(l1, WS1, randomUUID(), [])],
  ] as const) assert.equal(await code(call()), "AUTO_CONTACT_DURABLE_LEASE_INVALID", `stale owner refused: ${name}`);
  assert.equal(cursor("selection").last_workspace_id, null, "a stale owner never advances a cursor");
  const w2 = await p.claimWindow(l2, "selection");
  assert.notEqual(w2.windowId, w1.windowId, "the window of a stale owner is discarded");
  assert.equal((await p.commitWindow(l2, "selection", w1.windowId, [WS1])).status, "STALE", "a stale window id cannot advance the cursor");
  assert.equal(cursor("selection").last_workspace_id, null);
  assert.equal(await p.releaseLease(l2), "RELEASED");
  assert.equal(await p.releaseLease(l2), "NOT_OWNER");
  const l3 = await lease(p);
  assert.equal(BigInt(l3.fence), BigInt(l2.fence) + BigInt(1));
  pass("T03/T04 lease expiry, renewal of an untaken lease, takeover fencing (six protected RPCs refuse the old owner), stale window rejection, release");
}
async function t05Prefix(p: AutoContactDurablePorts) {
  reset(); addWorkspaces(3, 12);
  const l = await lease(p);
  const w = await p.claimWindow(l, "selection");
  const ids = w.members.map((m) => m.workspaceId);
  assert.deepEqual(ids, [WS1, WS2, wsId(3), wsId(4), wsId(5)]);
  assert.equal(await code(p.commitWindow(l, "selection", w.windowId, [wsId(9)])), "AUTO_CONTACT_DURABLE_SETTLED_OUTSIDE_WINDOW");
  const c = await p.commitWindow(l, "selection", w.windowId, [WS1, WS2, wsId(4)]);
  assert.deepEqual([c.status, c.advanced], ["ADVANCED", 2], "a gap stops the cursor: ws3 unsettled keeps ws4 behind it");
  assert.equal(cursor("selection").last_workspace_id, WS2);
  const next = await p.claimWindow(l, "selection");
  assert.deepEqual(next.members.map((m) => m.workspaceId), [wsId(3), wsId(4), wsId(5), wsId(6), wsId(7)], "the unsettled workspace is served again first");
  const none = await p.commitWindow(l, "selection", next.windowId, []);
  assert.deepEqual([none.status, none.advanced], ["NOOP", 0]);
  assert.equal(cursor("selection").last_workspace_id, WS2, "nothing settled, nothing advanced");
  assert.equal((await p.commitWindow(l, "selection", next.windowId, [wsId(3)])).status, "ALREADY_APPLIED", "replay after a committed window never advances again");
  pass("T05/T06 commit of the contiguous settled prefix only, unsettled workspace re-served, settled outside the window refused, replay idempotent");
}
async function t07Deferrals(p: AutoContactDurablePorts) {
  reset();
  const l = await lease(p);
  const w = await p.claimWindow(l, "selection");
  const report = (cause: "FAILURE" | "BUDGET" | "DEADLINE" | "PAGINATION", event: string, workspaceId = WS1) =>
    p.recordDeferral(l, "selection", w.windowId, { workspaceId, kind: "workspace", subjectId: null, cause, reasonCode: cause === "FAILURE" ? "TEST_FAILURE" : `TEST_${cause}`, eventId: event });
  const expected = [60, 120, 240, 480, 960, 1920, 3600, 86400];
  const events: string[] = [];
  for (let n = 1; n <= 8; n++) {
    events.push(randomUUID());
    const r = await report("FAILURE", events[n - 1]!);
    assert.deepEqual([r.failureCount, r.replayed, r.escalated], [n, false, n === 8]);
    near(seconds(r.nextAttemptAt), expected[n - 1]!, 5, `backoff after failure ${n}`);
    if (n === 1) {
      const replay = await report("FAILURE", events[0]!);
      assert.deepEqual([replay.failureCount, replay.replayed], [1, true], "replay after an uncertain COMMIT is not counted twice");
    }
  }
  assert.equal(await q("select failure_count from public.backlink_auto_contact_step_deferrals where subject_kind = 'workspace' and workspace_id = " + lit(WS1)), "8");
  const old = await report("FAILURE", events[0]!);
  assert.deepEqual([old.failureCount, old.replayed], [1, true], "an old event replays its ORIGINAL answer and changes nothing");
  assert.equal(q("select failure_count from public.backlink_auto_contact_step_deferrals where workspace_id = " + lit(WS1)), "8");
  const ninth = await report("FAILURE", randomUUID());
  assert.deepEqual([ninth.failureCount, ninth.escalated], [8, true], "failures stay capped at 8; the subject stays visible");
  assert.equal(await code(p.recordDeferral(l, "selection", w.windowId, { workspaceId: WS2, kind: "workspace", subjectId: null, cause: "FAILURE", reasonCode: "TEST_FAILURE", eventId: events[0]! })), "AUTO_CONTACT_DURABLE_EVENT_CONFLICT", "one event id cannot describe two subjects");
  const summary = await p.summarizeDeferrals("selection");
  assert.deepEqual(summary, [{ subjectKind: "workspace", cause: "FAILURE", escalated: true, total: 1 }]);
  // an escalated subject is recoverable (24 h slow retry) and never blocks the others
  const quiet = await p.claimWindow(l, "selection");
  assert.equal(quiet.windowId, w.windowId);
  q("update public.backlink_auto_contact_step_deferrals set next_attempt_at = clock_timestamp() - interval '1 minute'");
  expireLease(); const l2 = await lease(p);
  const w2 = await p.claimWindow(l2, "selection");
  assert.deepEqual(w2.members.map((m) => [m.workspaceId, m.origin]), [[WS1, "retry"], [WS2, "forward"]], "an escalated subject whose slow retry is due is served as a retry; the others are not blocked");
  // BUDGET / DEADLINE / PAGINATION are not failures
  for (const cause of ["BUDGET", "DEADLINE", "PAGINATION"] as const) {
    const r = await p.recordDeferral(l2, "selection", w2.windowId, { workspaceId: WS2, kind: "workspace", subjectId: null, cause, reasonCode: `TEST_${cause}`, eventId: randomUUID() });
    assert.deepEqual([r.failureCount, r.escalated], [0, false], `${cause} never counts as a failure`);
    near(seconds(r.nextAttemptAt), 0, 5, `${cause} is due now`);
  }
  assert.equal(q(`select cause||'|'||failure_count from public.backlink_auto_contact_step_deferrals where workspace_id = ${lit(WS2)}`), "PAGINATION|0");
  const guarded = await p.recordDeferral(l2, "selection", w2.windowId, { workspaceId: WS1, kind: "workspace", subjectId: null, cause: "BUDGET", reasonCode: "TEST_BUDGET", eventId: randomUUID() });
  assert.deepEqual([guarded.failureCount, guarded.escalated], [8, true], "a budget note never weakens a failure backoff");
  pass("T07/T08/T09 durable deferrals: event-idempotent replays, backoff 60 s x2 capped at 1 h, escalation at 8 with a 24 h recoverable retry, BUDGET/DEADLINE/PAGINATION without failure increments");
}
async function t10LargeParcours(p: AutoContactDurablePorts) {
  reset(); addWorkspaces(3, 2600);
  const total = 2602;
  const l = await lease(p);
  const seen: string[] = [];
  let windows = 0, swept = false;
  while (!swept) {
    const w = await p.claimWindow(l, "selection");
    windows++;
    assert.ok(windows <= 600, "the parcours terminates");
    for (const m of w.members) if (!m.wrapped) seen.push(m.workspaceId);
    const c = await p.commitWindow(l, "selection", w.windowId, w.members.map((m) => m.workspaceId));
    swept = c.swept;
  }
  assert.equal(seen.length, total);
  assert.equal(new Set(seen).size, total, "no workspace twice, none skipped, beyond the former 2000 limit");
  assert.deepEqual(seen, [...seen].sort(), "keyset order");
  assert.equal(windows, Math.ceil(total / 5));
  assert.equal(cursor("selection").sweep_count, "1");
  reset();
  pass("T10 parcours of 2602 workspaces (beyond 2000) in 521 windows: complete, ordered, no duplicate, wrap counted once");
}
async function t11RetriesDoNotStopProgress(p: AutoContactDurablePorts) {
  reset(); addWorkspaces(3, 12);
  q(`insert into public.backlink_auto_contact_step_deferrals(stage, workspace_id, subject_kind, subject_id, cause, reason_code, failure_count, next_attempt_at)
     values ('selection', ${lit(wsId(14))}, 'workspace', ${lit(NIL)}, 'FAILURE', 'TEST_FAILURE', 1, clock_timestamp() - interval '3 minutes'),
            ('selection', ${lit(wsId(13))}, 'workspace', ${lit(NIL)}, 'FAILURE', 'TEST_FAILURE', 1, clock_timestamp() - interval '2 minutes'),
            ('selection', ${lit(wsId(12))}, 'workspace', ${lit(NIL)}, 'FAILURE', 'TEST_FAILURE', 1, clock_timestamp() - interval '1 minute')`);
  const l = await lease(p);
  const w1 = await p.claimWindow(l, "selection");
  assert.deepEqual(w1.members.filter((m) => m.origin === "retry").map((m) => m.workspaceId), [wsId(14), wsId(13)], "at most two retry places, oldest first");
  assert.equal(w1.members.filter((m) => m.origin === "forward").length, 3, "three forward places always remain");
  await p.commitWindow(l, "selection", w1.windowId, w1.members.filter((m) => m.origin === "forward").map((m) => m.workspaceId));
  const w2 = await p.claimWindow(l, "selection");
  assert.deepEqual(w2.members.filter((m) => m.origin === "retry").map((m) => m.workspaceId), [wsId(12)], "a served retry is not due again for 60 s: the rotation reaches the third one");
  assert.equal(w2.members.filter((m) => m.origin === "forward").length, 4, "fewer retries leave more forward places (window of five)");
  const before = cursor("selection").last_workspace_id;
  await p.commitWindow(l, "selection", w2.windowId, w2.members.filter((m) => m.origin === "forward").map((m) => m.workspaceId));
  assert.notEqual(cursor("selection").last_workspace_id, before, "the main parcours advances in every window despite persistent retries");
  assert.equal(cursor("selection").generation, "2");
  pass("T11 progress of the main parcours despite retries: two retry places at most, three forward places, retries rotate");
}
async function t12Restart(p: AutoContactDurablePorts) {
  reset(); addWorkspaces(3, 6);
  const l1 = await lease(p);
  const w1 = await p.claimWindow(l1, "selection");
  await p.commitWindow(l1, "selection", w1.windowId, w1.members.slice(0, 2).map((m) => m.workspaceId));
  const claimed = await p.claimWindow(l1, "selection");
  await Promise.all(opened.splice(0).map((d) => d.close()));      // "restart": every connection of the process is gone
  const fresh = connect();
  expireLease();
  const l2 = await lease(fresh);
  const again = await fresh.claimWindow(l2, "selection");
  assert.notEqual(again.windowId, claimed.windowId);
  assert.deepEqual(again.members.map((m) => m.workspaceId), claimed.members.map((m) => m.workspaceId), "the durable cursor survives the restart: the same parcours position");
  pass("T12 restart: new connections and a new lease resume at the durable cursor, the abandoned window is rebuilt identically");
  return fresh;
}
function makeRoot(n: number): string {
  const task = q(`select public.__mk(${n}, 'ok')`);
  const out = JSON.parse(q(`select to_jsonb(x) from public.record_authoritative_backlink_auto_contact_decision(${lit(WS1)}, ${lit(task)}, ${lit(`b05b-durable-fairness-${task}`)}, null) x`, W)) as { decision_id: string; disposition: string };
  assert.equal(out.disposition, "created");
  return out.decision_id;
}
async function t13Discovery(p: AutoContactDurablePorts) {
  reset();
  makeRoot(201); makeRoot(202); makeRoot(203);
  const ordered = q("select string_agg(id::text, ',' order by created_at, id) from public.backlink_auto_contact_decisions").split(",");
  const l = await lease(p);
  const a = await p.discover(l, WS1, 10), b = await p.discover(l, WS1, 10);
  assert.deepEqual(a.rows.map((r) => r.decisionId), ordered, "all three decisions are actionable");
  assert.deepEqual(b.rows, a.rows, "reading twice returns the same page");
  assert.equal(q("select coalesce(after_id::text,'-') from public.backlink_auto_contact_discovery_cursors"), "-", "reading never advances the cursor");
  assert.deepEqual([a.scanned, a.exhausted, a.scanEndDecisionId], [3, true, ordered[2]]);
  const [x1, x2, x3] = ordered as [string, string, string];
  assert.equal(await code(p.ackDiscovery(l, WS1, x3, [x1])), "AUTO_CONTACT_DISCOVERY_ACK_GAP", "no jump over an unsettled row");
  assert.equal(await code(p.ackDiscovery(l, WS1, randomUUID(), [])), "AUTO_CONTACT_DISCOVERY_ACK_OUT_OF_RANGE");
  assert.equal(q("select coalesce(after_id::text,'-') from public.backlink_auto_contact_discovery_cursors"), "-", "refused acks change nothing");
  const ok = await p.ackDiscovery(l, WS1, x2, [x1, x2]);
  assert.deepEqual([ok.status, ok.swept], ["ACKED", false]);
  assert.equal(q("select after_id::text from public.backlink_auto_contact_discovery_cursors"), x2);
  assert.equal((await p.ackDiscovery(l, WS1, x2, [x1, x2])).status, "ALREADY_APPLIED", "replayed ack");
  assert.equal(await code(p.ackDiscovery(l, WS1, x1, [x1])), "AUTO_CONTACT_DISCOVERY_ACK_OUT_OF_RANGE", "no ack behind the cursor");
  const d4 = makeRoot(204);
  const rest = await p.discover(l, WS1, 10);
  assert.deepEqual(rest.rows.map((r) => r.decisionId), [x3], "the sweep high-water mark is kept: a newer decision joins the NEXT sweep");
  // durable deferral lets the ack pass the last row (its window carries ws1)
  const w = await p.claimWindow(l, "continuation");
  await p.recordDeferral(l, "continuation", w.windowId, { workspaceId: WS1, kind: "discovery_page", subjectId: x3, cause: "FAILURE", reasonCode: "TEST_ROW_ERROR", eventId: randomUUID() });
  const done = await p.ackDiscovery(l, WS1, x3, []);
  assert.deepEqual([done.status, done.swept], ["ACKED", true], "a durably deferred row counts as settled; the sweep ends and resets");
  const next = await p.discover(l, WS1, 10);
  assert.ok(next.rows.map((r) => r.decisionId).includes(d4), "the next sweep starts over and sees the newer decision");
  pass("T13 discovery: reading never advances, ack refuses gaps / out-of-range / backward, valid ack and replay, high-water mark kept, durable deferral settles a row, sweep reset");
}
async function t14Origin(p: AutoContactDurablePorts) {
  reset();
  const [r1, r2, r3, r4] = [makeRoot(211), makeRoot(212), makeRoot(213), makeRoot(214)];
  const task = (d: string) => q(`select source_resolution_task_id from public.backlink_auto_contact_decisions where id = ${lit(d)}`);
  // r2 becomes the proven successor of r1 (fabricated with replica triggers: the legitimate continuation writer path was not exercised here, so the unproven case is only handled defensively); r4 claims a predecessor WITHOUT proof
  q(`set session_replication_role = replica;
     update public.backlink_auto_contact_decisions set supersedes_decision_id = ${lit(r1)}, chain_depth = 2 where id = ${lit(r2)};
     update public.backlink_auto_contact_decisions set supersedes_decision_id = ${lit(r3)}, chain_depth = 2 where id = ${lit(r4)};
     insert into public.backlink_auto_contact_continuations(predecessor_decision_id, workspace_id, source_resolution_task_id, opportunity_id, predecessor_chain_depth, trigger_resume_state, evidence_verification_id, excluded_email_fingerprint, exclusion_id, state, successor_decision_id, terminal_at)
      select d.id, d.workspace_id, d.source_resolution_task_id, d.opportunity_id, 1, 'alternative_required', gen_random_uuid(), repeat('a', 64), gen_random_uuid(), 'continued', ${lit(r2)}, clock_timestamp()
      from public.backlink_auto_contact_decisions d where d.id = ${lit(r1)}`);
  void task;
  const roots = (await p.listResumeCandidates(WS1, 50, "root")).map((r) => r.decisionId).sort();
  const successors = (await p.listResumeCandidates(WS1, 50, "successor")).map((r) => r.decisionId);
  assert.deepEqual(roots, [r1, r3].sort(), "roots only");
  assert.deepEqual(successors, [r2], "a demonstrated successor (continuation in state continued)");
  assert.ok(![...roots, ...successors].includes(r4), "a predecessor without demonstrated continuation is admissible in NEITHER mode");
  assert.equal(await p.countOriginUnproven(WS1), 1);
  assert.equal(q(`select public._backlink_auto_contact_decision_origin(${lit(r4)})`), "unproven");
  // a durable resume deferral hides the subject from its list until it is due, then it is listed again
  const l = await lease(p);
  const w = await p.claimWindow(l, "selection");
  await p.recordDeferral(l, "selection", w.windowId, { workspaceId: WS1, kind: "resume_decision", subjectId: r1, cause: "FAILURE", reasonCode: "TEST_TRIGGER_ERROR", eventId: randomUUID() });
  assert.deepEqual((await p.listResumeCandidates(WS1, 50, "root")).map((r) => r.decisionId), [r3], "R6: a faulty decision no longer hides the next ones");
  assert.equal(await p.clearDeferral(l, "selection", w.windowId, { workspaceId: WS1, kind: "resume_decision", subjectId: r1 }), 1);
  assert.equal((await p.listResumeCandidates(WS1, 50, "root")).length, 2);
  assert.deepEqual((await p.listContinuationCandidates(WS1, 50)).map((r) => r.predecessorDecisionId), [], "terminal continuations are not candidates");
  pass("T14 origin: root vs demonstrated successor vs unproven (neither), resume list excludes durably deferred subjects (R6), clear restores them");
}
async function t15Isolation(p: AutoContactDurablePorts) {
  reset(); addWorkspaces(3, 1);
  const root = makeRoot(221);
  const l = await lease(p);
  const w = await p.claimWindow(l, "selection", 2, 0);
  assert.deepEqual(w.members.map((m) => m.workspaceId), [WS1, WS2]);
  const base = { kind: "workspace" as const, subjectId: null, cause: "FAILURE" as const, reasonCode: "TEST_FAILURE" };
  assert.equal(await code(p.recordDeferral(l, "selection", w.windowId, { ...base, workspaceId: wsId(3), eventId: randomUUID() })), "AUTO_CONTACT_DURABLE_WORKSPACE_NOT_IN_WINDOW", "outside the window");
  assert.equal(await code(p.recordDeferral(l, "selection", randomUUID(), { ...base, workspaceId: WS1, eventId: randomUUID() })), "AUTO_CONTACT_DURABLE_WORKSPACE_NOT_IN_WINDOW", "unknown window");
  assert.equal(await code(p.recordDeferral(l, "selection", w.windowId, { workspaceId: WS2, kind: "resume_decision", subjectId: root, cause: "FAILURE", reasonCode: "TEST_FAILURE", eventId: randomUUID() })), "AUTO_CONTACT_DURABLE_SUBJECT_INVALID", "a subject of another workspace");
  assert.equal(await code(p.recordDeferral(l, "selection", w.windowId, { workspaceId: WS1, kind: "workspace", subjectId: root, cause: "FAILURE", reasonCode: "TEST_FAILURE", eventId: randomUUID() })), "AUTO_CONTACT_DURABLE_SUBJECT_INVALID", "workspace-level reports carry no subject");
  q(`update public.automation_workspace_controls set backlink_autonomy_enabled = false where workspace_id = ${lit(WS2)}`);
  assert.equal(await code(p.recordDeferral(l, "selection", w.windowId, { ...base, workspaceId: WS2, eventId: randomUUID() })), "AUTO_CONTACT_DURABLE_WORKSPACE_NOT_ENABLED", "a disabled workspace");
  q(`update public.automation_workspace_controls set backlink_autonomy_enabled = true where workspace_id = ${lit(WS2)}`);
  assert.equal(await code(p.clearDeferral(l, "selection", w.windowId, { workspaceId: wsId(3), kind: "workspace", subjectId: null })), "AUTO_CONTACT_DURABLE_WORKSPACE_NOT_IN_WINDOW");
  assert.match(qErr(`select * from public.record_backlink_auto_contact_deferral('selection', ${lit(l.token)}, ${l.fence}, ${lit(w.windowId)}, ${lit(WS1)}, 'workspace', ${lit(NIL)}, 'FAILURE', 'bad code', ${lit(randomUUID())})`, W), /AUTO_CONTACT_DURABLE_INVALID_INPUT/);
  assert.match(qErr(`select * from public.record_backlink_auto_contact_deferral('selection', ${lit(l.token)}, ${l.fence}, ${lit(w.windowId)}, ${lit(WS1)}, 'nonsense', ${lit(NIL)}, 'FAILURE', 'TEST_FAILURE', ${lit(randomUUID())})`, W), /AUTO_CONTACT_DURABLE_INVALID_INPUT/);
  assert.equal(await p.countOriginUnproven(WS2), 0);
  assert.deepEqual((await p.listResumeCandidates(WS2, 50, "root")), [], "another workspace sees nothing of ws1");
  assert.equal(q("select count(*) from public.backlink_auto_contact_step_deferrals"), "0", "refused reports persisted nothing");
  pass("T15 isolation: a report needs a valid window membership, an enabled workspace and a subject of THAT workspace; lists never cross workspaces; refused reports write nothing");
}
async function t16Lists(p: AutoContactDurablePorts) {
  reset();
  const root = makeRoot(231);
  const task = q(`select source_resolution_task_id from public.backlink_auto_contact_decisions where id = ${lit(root)}`);
  q(`set session_replication_role = replica;
     insert into public.backlink_auto_contact_selection_attempts(workspace_id, source_resolution_task_id, attempt_count, category, consecutive_count, last_disposition, last_reason_codes, state, next_attempt_at, updated_at)
       values (${lit(WS1)}, ${lit(task)}, 2, 'deferred', 1, 'NOT_SELECTED', '[]'::jsonb, 'retry_scheduled', clock_timestamp() + interval '1 hour', clock_timestamp());
     insert into public.backlink_auto_contact_preparation_attempts(workspace_id, predecessor_decision_id) values (${lit(WS1)}, ${lit(root)})`);
  const stopped = await p.listStoppedSources(WS1, 10, null);
  assert.deepEqual(stopped.map((s) => [s.sourceResolutionTaskId, s.state, s.category, s.attemptCount]), [[task, "retry_scheduled", "deferred", 2]]);
  const open = await p.listOpenPreparations(WS1, 10, null);
  assert.deepEqual(open.map((o) => [o.predecessorDecisionId, o.lane, o.leaseExpired]), [[root, "preparation", false]]);
  assert.deepEqual(await p.listStoppedSources(WS2, 10, null), []);
  assert.deepEqual(await p.listOpenPreparations(WS2, 10, null), []);
  assert.deepEqual(await p.listStoppedSources(WS1, 10, task), [], "keyset pagination");
  pass("T16 recovery reads (R1 open tokens, R8 stopped sources): constant fields only, keyset pagination, workspace isolation");
}
async function t17Acl() {
  const inventory = JSON.parse(q("select jsonb_agg(jsonb_build_object('kind', object_kind, 'id', object_identity, 'writer', writer_rpc)) from public._backlink_auto_contact_continuation_expected_objects()")) as { kind: string; id: string; writer: boolean }[];
  assert.equal(inventory.length, 78); assert.equal(inventory.filter((o) => o.writer).length, 33);
  const fresh = inventory.filter((o) => /durable|step_cursors|step_deferral|engine_lease|decision_origin|discovery_silent|engine_lease|_v2|ack_backlink|claim_backlink|commit_backlink|record_backlink_auto_contact_deferral|clear_backlink_auto_contact_deferral|open_preparations|stopped_sources|origin_unproven|summarize_backlink/.test(o.id));
  assert.ok(fresh.length >= 25, `new inventory entries present (${fresh.length})`);
  const roles = ["anon", "authenticated", "service_role", "norixo_contact_selection_evaluator", "norixo_contact_eligibility_reader", "norixo_contact_snapshot_reader", "norixo_auto_contact_decision_producer"];
  let checked = 0;
  for (const o of inventory) {
    for (const r of roles) {
      const sql = o.kind === "function" ? `select has_function_privilege(${lit(r)}, ${lit(o.id)}, 'EXECUTE')` : `select has_table_privilege(${lit(r)}, ${lit(o.id)}, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')`;
      assert.equal(q(sql), "f", `${r} has no access to ${o.id}`);
      checked++;
    }
    const writerPriv = o.kind === "function" ? q(`select has_function_privilege('norixo_auto_contact_selection_writer', ${lit(o.id)}, 'EXECUTE')`) : q(`select has_table_privilege('norixo_auto_contact_selection_writer', ${lit(o.id)}, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')`);
    assert.equal(writerPriv, o.writer ? "t" : "f", `writer privilege on ${o.id}`);
  }
  assert.equal(q(`select count(*) from (
    select p.oid from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a, public._backlink_auto_contact_continuation_expected_objects() e where e.object_kind = 'function' and p.oid::regprocedure::text = e.object_identity and a.grantee = 0
    union all select c.oid from pg_class c, aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a, public._backlink_auto_contact_continuation_expected_objects() e where e.object_kind = 'table' and c.oid::regclass::text = e.object_identity and a.grantee = 0) x`), "0", "PUBLIC holds nothing on any inventoried object");
  assert.match(qErr("select * from public.backlink_auto_contact_step_cursors", W), /permission denied/);
  assert.match(qErr("select * from public.backlink_auto_contact_step_deferrals", AUTO_CONTACT_EVALUATOR_ROLE), /permission denied/);
  assert.match(qErr("select * from public.acquire_backlink_auto_contact_engine_lease(60)", AUTO_CONTACT_EVALUATOR_ROLE), /permission denied/);
  assert.match(qErr("set role authenticated; select * from public.acquire_backlink_auto_contact_engine_lease(60)"), /permission denied/);
  assert.match(qErr("set role service_role; select * from public.claim_backlink_auto_contact_window('selection', gen_random_uuid(), 1, 5, 2)"), /permission denied/);
  assert.match(qErr("set role anon; select * from public.summarize_backlink_auto_contact_step_deferrals('selection')"), /permission denied/);
  assert.equal(q("select count(*) from pg_class where relkind = 'r' and relname in ('backlink_auto_contact_engine_lease','backlink_auto_contact_step_cursors','backlink_auto_contact_step_deferrals','backlink_auto_contact_step_deferral_events') and not relrowsecurity"), "0", "RLS enabled on every new table");
  q("select public._backlink_auto_contact_continuation_assert_acl()");
  assert.equal(q("select count(*) from pg_proc p where p.proname ~ '(durable|engine_lease|window|deferral|_v2|ack_backlink|open_preparations|stopped_sources|origin_unproven)' and p.pronamespace = 'public'::regnamespace and not (p.prosecdef and p.proconfig @> array['search_path=\"\"'])"), "0", "every new function is SECURITY DEFINER with an empty search_path");
  pass(`T17/T18 ACL: 78 inventoried objects (33 writer RPC) x ${roles.length} roles + PUBLIC = ${checked} privilege checks, direct table and RPC access refused for evaluator/anon/authenticated/service_role/PUBLIC, RLS, empty search_path, assert_acl green`);
}
function t19MigrationIntegrity() {
  const known: [string, string][] = [
  ["20261202090000_add_backlink_contact_observations.sql", "93fd9b9366db155a72cc76330f3763d06b9d672fa4e188067d33e44040a942c1"],
  ["20261202100000_add_backlink_auto_contact_decisions.sql", "86a31e8f7e0a4acbe1e4cc407046c3f31dee23f9a5b5330c3db314e7065ce24c"],
  ["20261202200000_add_backlink_contact_observation_context.sql", "48bc1b1555bd16724367d9e134bb214a4ce3b896a4e3ecf3f9a137f0b582fd6d"],
  ["20261202300000_add_canonical_contact_eligibility.sql", "1f03189ca16e7dbd3f6103372b5ce50e8c06e0a2db7748da8f07b52e8a1f9547"],
  ["20261202400000_add_contact_selection_snapshot.sql", "944cec1f59d769b82f4d5536bab0dc2ca6e0d170fd24cf719bbc59bbe7d4ea56"],
  ["20261202500000_close_unsafe_contact_selection_writer.sql", "e674cff2fed9624d72f33e588bd3620bff4430c82e14f79ec4cea1e9383df4fb"],
  ["20261202600000_add_contact_selection_authoritative_evaluator.sql", "a59e50eebb8f6ee7ec76e254440cf0bf9a22ae31f9bbca18358524d40c2898bb"],
  ["20261202700000_add_authoritative_auto_contact_decision_writer.sql", "acc99c98c58f368fd8ed02a218081b7cd751f85022869e1f8e9f129cacd46000"],
  ["20261202800000_add_auto_contact_selection_orchestration.sql", "d214ea50160afee3d91c60c9433216baa4565499151f54847a0677aed871c8c7"],
  ["20261202900000_add_auto_contact_decision_resume_lifecycle.sql", "87e514962ecf16377dfc37f4c721f7e0e6830b576ac3597394dd6dca827c48fc"],
  ["20261203000000_add_canonical_mailbox_undeliverable_exclusion.sql", "330b001e3c60b2872d1a084bf12a358bdefd5d829c9e97c239eac5759bebee84"],
  ["20261203100000_refine_auto_contact_resume_classification.sql", "2fb19d23a2d669f475288528626bd1526086bda61f4b8203a67058b11dd2cc7f"],
  ["20261203200000_add_auto_contact_continuation.sql", "8df46ef40398ddb47868697d809a67f01bb5717a49dc5a235532ce9457915359"]
  ];
  const root = join(__dirname, "..", "supabase", "migrations");
  for (const [file, digest] of known) assert.equal(createHash("sha256").update(readFileSync(join(root, file))).digest("hex"), digest, `migration unchanged: ${file}`);
  assert.equal(known.length, 13);
  const lock = JSON.parse(readFileSync(join(__dirname, "backlink-contact-selection-parity.lock.json"), "utf8")) as { files: Record<string, string> };
  for (const [file, digest] of Object.entries(lock.files)) assert.equal(createHash("sha256").update(readFileSync(join(__dirname, "..", file))).digest("hex"), digest, `parity lock file unchanged: ${file}`);
  const mD = readFileSync(join(root, "20261204000000_add_auto_contact_durable_fairness.sql"), "utf8");
  assert.ok(!/\b(alter|drop)\s+(table|function|trigger|index|policy)\b/i.test(mD.replace(/alter table public\.backlink_auto_contact_(engine_lease|step_cursors|step_deferrals|step_deferral_events) enable row level security;/g, "")), "M-D is purely additive");
  assert.ok(!Object.keys(lock.files).some((f) => f.includes("20261204000000")), "M-D redefines no parity-locked object");
  pass("T19 integrity: the 13 earlier migrations byte-identical, the parity lock (7 files) intact, M-D purely additive");
}

async function main() {
  if (process.argv[2] !== "run") { console.error("run only through the harness"); process.exitCode = 2; return; }
  if (!/^\/private\/tmp\/norixo-auto-orch\.[^/]+\/socket$/.test(socket)) throw new Error("AUTHORIZED_DISPOSABLE_INSTANCE_REQUIRED");
  assert.equal(q("show listen_addresses"), "");
  let p1 = connect();
  const p2 = connect();
  try {
    await t01Windows(p1); await t02Concurrency(p1, p2); await t03LeaseFencing(p1); await t05Prefix(p1); await t07Deferrals(p1);
    await t10LargeParcours(p1); await t11RetriesDoNotStopProgress(p1);
    p1 = await t12Restart(p1);
    await t13Discovery(p1); await t14Origin(p1); await t15Isolation(p1); await t16Lists(p1); await t17Acl(); t19MigrationIntegrity();
    reset();
    console.log(`B05B durable fairness validation completed: ${passed.length}/${passed.length}`);
  } finally {
    await Promise.allSettled(opened.splice(0).map((database) => database.close()));
  }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
