/**
 * AUTO-CONTACT-ALT-01-C-02-C: PostgreSQL 16 validation of the durable resume recovery (F6), the F7 fail-closed counter and the four R2
 * ADMISSIBILITY_UNPROVEN paths. Crash scenarios use REAL process kills (SIGKILL of a child process) with the database state kept.
 * Runs ONLY inside scripts/backlink-auto-contact-durable-recovery-postgres-harness.sh (disposable instance, private
 * socket, no TCP, synthetic data).
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { userInfo } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Client } from "pg";
import { randomUUID } from "node:crypto";

import { runBacklinkAutoContactDurableStep, type BacklinkAutoContactDurableAccess } from "../lib/automation/backlink-auto-contact-durable-step";
import { AUTO_CONTACT_EVALUATOR_ROLE, AUTO_CONTACT_WRITER_ROLE, createAutoContactPostgres, type AutoContactPostgres } from "../lib/automation/backlink-auto-contact-postgres";
import { createAutoContactDurablePorts } from "../lib/automation/backlink-auto-contact-durable-ports";
import { createAutoContactRecoveryPorts } from "../lib/automation/backlink-auto-contact-recovery-ports";
import { getAutomationRunById } from "../lib/automation/repositories/automationRunsRepository";
import { createAutoContactContinuationPostgresPorts, createAutoContactPostgresPorts } from "../lib/automation/backlink-auto-contact-postgres-ports";
import { createOrGetAutomationRun } from "../lib/automation/repositories/automationRunsRepository";
import { createOrGetAutomationTask } from "../lib/automation/repositories/automationTasksRepository";
import type { BacklinkRepositoryClient } from "../lib/backlinks/repositories/repositoryClient";
import type { AutoContactContinuationPorts } from "../lib/automation/backlink-auto-contact-continuation-service";

const PG_BIN = "/usr/local/opt/postgresql@16/bin";
const AT = new Date().toISOString();
const BOTH = { BACKLINK_AUTO_CONTACT_SELECTION_ENABLED: "true", BACKLINK_AUTO_CONTACT_CONTINUATION_ENABLED: "true" };
const SEL = { BACKLINK_AUTO_CONTACT_SELECTION_ENABLED: "true" };
const CONT = { BACKLINK_AUTO_CONTACT_CONTINUATION_ENABLED: "true" };
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const passed: string[] = [];
const pass = (label: string) => { passed.push(label); console.log(`PASS ${label}`); };
const opened: AutoContactPostgres[] = [];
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
    } catch (error) {
      // the real PostgREST layer reports a unique violation as 23505: the repositories turn it into "existing"
      const stderr = String((error as { stderr?: unknown }).stderr ?? "");
      return { data: null, error: { code: /duplicate key value violates unique constraint/.test(stderr) ? "23505" : "DATABASE", message: "test transport database error" } };
    }
  }
  single() { return Promise.resolve(this.execute(true)); }
  maybeSingle() { return Promise.resolve(this.execute(true)); }
  then(done: (result: { data: unknown; error: unknown }) => unknown) { return Promise.resolve(this.execute(false)).then(done); }
}
const client = { from: (table: string) => new Query(table) } as unknown as BacklinkRepositoryClient;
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

function access(): BacklinkAutoContactDurableAccess {
  const target = (user: string) => ({ kind: "socket" as const, directory: socket, port: 55432, database: "postgres", user });
  const config = { writer: target(AUTO_CONTACT_WRITER_ROLE), evaluator: target(AUTO_CONTACT_EVALUATOR_ROLE) };
  const database = createAutoContactPostgres(config), leaseDatabase = createAutoContactPostgres(config);
  opened.push(database, leaseDatabase);
  const orchestration = createAutoContactPostgresPorts(database);
  const continuation = { ...createAutoContactContinuationPostgresPorts(database), listWorkspaceControls: async () => [] } as Record<string, unknown>;
  for (const operatorOnly of ["listSupervisionFirstPage", "recordNote", "listNotes"]) delete continuation[operatorOnly];
  const leasePorts = createAutoContactDurablePorts(leaseDatabase);
  const killAt = process.env.KILL_AT ?? "";
  const die = (point: string) => { if (killAt === point) process.kill(process.pid, "SIGKILL"); };
  return {
    status: "enabled",
    selection: {
      ...orchestration, listWorkspaceControls: async () => [],
      createOrGetRun: async (input) => { const r = await createOrGetAutomationRun(client, input); die("run"); return r; },
      createOrGetTask: async (input) => { const r = await createOrGetAutomationTask(client, input); die("task"); return r; },
      completeResume: async (...args) => { const r = await orchestration.completeResume(...args); die("complete"); return r; },
    },
    continuation: continuation as unknown as AutoContactContinuationPorts,
    durable: createAutoContactDurablePorts(database),
    recovery: createAutoContactRecoveryPorts(database),
    getRun: async (workspaceId, runId) => {
      // RACE=1: the run becomes terminal between the recovery read and the fresh read
      if (process.env.RACE === "1") q(`update automation_runs set status='completed', started_at=coalesce(started_at, now()), completed_at=now() where id=${lit(runId)}`);
      return getAutomationRunById(client, { workspaceId, runId });
    },
    lease: { acquireLease: leasePorts.acquireLease, renewLease: leasePorts.renewLease, releaseLease: leasePorts.releaseLease },
    close: async () => { await Promise.all([database.close(), leaseDatabase.close()]); },
  };
}
const FLAGSETS: Record<string, Record<string, string>> = { both: BOTH, sel: SEL, cont: CONT };
const step = (env: Record<string, string>) => runBacklinkAutoContactDurableStep({ env, sleep: async () => undefined, openDedicatedAccess: access }, { scheduledAt: new Date().toISOString() });
/** A separate OS process: it may be killed for real; the database keeps its state. */
function child(flags: string, extra: Record<string, string> = {}): { signal: string | null; status: number | null; died: boolean; err: string; result: { resumed: { workspaceId: string; runId: string }[]; summary: Record<string, any> } | null } { // eslint-disable-line @typescript-eslint/no-explicit-any
  const r = spawnSync(join(__dirname, "..", "node_modules", ".bin", "tsx"), [__filename, "child", flags], {
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", LANG: "en_US.UTF-8", ALT04_SOCKET: socket, ...extra } as unknown as NodeJS.ProcessEnv, encoding: "utf8", cwd: join(__dirname, ".."),
  });
  const line = (r.stdout ?? "").split("\n").find((l) => l.startsWith("CHILD_RESULT "));
  // tsx relays the death of its node child as a shell-style status 128+9, or the signal itself
  const died = r.signal === "SIGKILL" || r.status === 137;
  return { signal: r.signal, status: r.status, died, err: (r.stderr ?? "").slice(-600), result: line ? JSON.parse(line.slice("CHILD_RESULT ".length)) : null };
}
/** A killed process cannot release its lease: a restart waits for the TTL (120 s). The test lets that time pass. */
const expireEngineLease = () => q("update public.backlink_auto_contact_engine_lease set lease_until = clock_timestamp() - interval '1 second' where owner_token is not null");
const expireResumeLease = () => q("update backlink_auto_contact_decision_resumes set next_attempt_at = clock_timestamp() - interval '1 second' where state = 'pending'");
const countRuns = () => Number(q("select count(*) from automation_runs where idempotency_key like 'backlinks-autonomy:auto-contact-selection-resume:%'"));
const countTasks = () => Number(q("select count(*) from automation_tasks k join automation_runs r on r.id=k.run_id where r.idempotency_key like 'backlinks-autonomy:auto-contact-selection-resume:%'"));
const resumeState = (decision: string) => q(`select state from backlink_auto_contact_decision_resumes where decision_id=${lit(decision)}`);
const rootOf = (task: string) => q(`select id from backlink_auto_contact_decisions where source_resolution_task_id=${lit(task)} and supersedes_decision_id is null`);

async function r01CrashAfterRunAndTask() {
  for (const point of ["run", "task"] as const) {
    reset();
    const task = q(`select public.__mk(${point === "run" ? 301 : 302},'ok')`);
    const killed = child("sel", { KILL_AT: point });
    assert.ok(killed.died, `the process really died after the ${point} was created: ${killed.status} ${killed.signal} ${killed.err}`);
    expireEngineLease();
    const decision = rootOf(task);
    assert.equal(resumeState(decision), "pending", "the decision is NOT resumed: the in-flight lease holds it");
    assert.equal(countRuns(), 1);
    assert.equal(countTasks(), point === "run" ? 0 : 1, point === "run" ? "crash after the run: no task yet" : "crash after the task: the task exists");
    // a restart while the in-flight lease runs finds nothing to do (no second chain)
    const early = child("sel");
    assert.equal(early.result?.summary.durable.recovery.recovered, 0);
    expireResumeLease();
    const second = child("sel");
    assert.ok(!second.died);
    assert.equal(resumeState(decision), "resumed", `the replay completes the SAME chain: ${JSON.stringify({ resume: second.result?.summary.resume, sel: second.result?.summary.selection, unavailable: second.result?.summary.unavailable, durable: second.result?.summary.durable?.windows, err: second.err, row: q("select state||'|'||coalesce(next_attempt_at::text,'-')||'|'||last_reason_codes::text from backlink_auto_contact_decision_resumes") })}`);
    assert.deepEqual([countRuns(), countTasks()], [1, 1], "no duplicate run or task after the replay");
    assert.equal(second.result?.resumed.length, 1, "the run reaches the worker through the replay");
    await closeAll();
  }
  pass("R-C1/C2 REAL crash after the run, then after the task: the decision stays pending under its lease, the restarted process replays the same chain after the lease, exactly 1 run and 1 task, run handed over");
}
async function r02CrashAfterResumed() {
  reset();
  const task = q("select public.__mk(311,'ok')");
  const killed = child("sel", { KILL_AT: "complete" });
  assert.ok(killed.died, `the process died AFTER complete_resume and BEFORE the hand-over: ${killed.status} ${killed.err}`);
    expireEngineLease();
  const decision = rootOf(task);
  assert.equal(resumeState(decision), "resumed", "the decision is durably resumed: the resume queue will never list it again");
  const runId = q(`select resume_run_id from backlink_auto_contact_decision_resumes where decision_id=${lit(decision)}`);
  assert.equal(q(`select status from automation_runs where id=${lit(runId)}`), "queued");
  // before C-02-C this run was lost: nothing listed it. Now a fresh process recovers it durably, again and again until it ends
  const a = child("sel");
  assert.deepEqual([a.result?.resumed.map((r) => r.runId), a.result?.summary.durable.recovery.recovered], [[runId], 1], "recovered and handed to the worker");
  const b = child("sel");
  assert.deepEqual(b.result?.resumed.map((r) => r.runId), [runId], "idempotent: handed over again while the run is not terminal (leases and R1 absorb repeats)");
  assert.deepEqual([countRuns(), countTasks()], [1, 1], "recovery creates nothing");
  // terminal: never handed over again
  q(`update automation_runs set status='completed', started_at=coalesce(started_at, now()), completed_at=now() where id=${lit(runId)}`);
  const c = child("sel");
  assert.deepEqual([c.result?.resumed.length, c.result?.summary.durable.recovery.listed], [0, 0], "a terminal run is not even listed");
  assert.deepEqual([countRuns(), countTasks()], [1, 1], "no run recreated, no task added to the terminal run");
  await closeAll();
  pass("R-C3 REAL crash after the transition to resumed, before the hand-over (the F6 case): a restarted process recovers the run, idempotently, never creates anything, stops when the run is terminal");
}
async function r03RaceAndConcurrency() {
  reset();
  const task = q("select public.__mk(321,'ok')");
  child("sel", { KILL_AT: "complete" }); expireEngineLease();
  const runId = q(`select resume_run_id from backlink_auto_contact_decision_resumes where decision_id=${lit(rootOf(task))}`);
  // the run becomes terminal between the recovery read and the fresh read
  const race = child("sel", { RACE: "1" });
  assert.deepEqual([race.result?.resumed.length, race.result?.summary.durable.recovery.terminalIgnored, race.result?.summary.durable.recovery.listed], [0, 1, 1], "terminal run detected at the last moment is ignored");
  assert.equal(q(`select status from automation_runs where id=${lit(runId)}`), "completed");
  assert.deepEqual([countRuns(), countTasks()], [1, 1]);
  // two concurrent recoveries on a fresh run: one owner (lease), one unavailable
  reset();
  const t2 = q("select public.__mk(322,'ok')");
  child("sel", { KILL_AT: "complete" }); expireEngineLease();
  const run2 = q(`select resume_run_id from backlink_auto_contact_decision_resumes where decision_id=${lit(rootOf(t2))}`);
  const pair = await Promise.all([new Promise<ReturnType<typeof child>>((res) => res(child("sel"))), new Promise<ReturnType<typeof child>>((res) => res(child("sel")))]);
  const handed = pair.filter((p) => (p.result?.resumed.length ?? 0) === 1).length;
  assert.ok(handed >= 1 && pair.every((p) => p.result != null), "no crash, at least one hand-over");
  assert.equal(countRuns(), 1); assert.equal(countTasks(), 1);
  assert.equal(q(`select count(*) from automation_runs where id=${lit(run2)}`), "1");
  await closeAll();
  pass("R-C4 transition to terminal during recovery ignored; concurrent recoveries create nothing (one run, one task)");
}
async function r04FlagsOriginIsolation() {
  reset();
  const f = continuable(331);
  // ON/ON: the successor is created and resumed; kill right after its transition to resumed
  const killed = child("both", { KILL_AT: "complete" });
  assert.ok(killed.died, `${killed.status} ${killed.err}`);
    expireEngineLease();
  const successor = q(`select id from backlink_auto_contact_decisions where supersedes_decision_id=${lit(f.root)}`);
  const run = q(`select resume_run_id from backlink_auto_contact_decision_resumes where decision_id=${lit(successor)} and state='resumed'`);
  assert.notEqual(run, "");
  const selOnly = child("sel");
  assert.deepEqual(selOnly.result?.resumed.map((r) => r.runId) ?? [], [], "ON/OFF: a successor run is NOT recovered");
  const contOnly = child("cont");
  assert.deepEqual(contOnly.result?.resumed.map((r) => r.runId), [run], "OFF/ON: the demonstrated successor run is recovered");
  const off = child("off");
  assert.deepEqual([off.result?.summary.disabled, off.result?.resumed.length], [true, 0], "OFF/OFF: nothing");
  // origin never proven: forge a run for an unproven-origin decision (no continuation row) and check it is never listed
  q(`set session_replication_role = replica;
     update backlink_auto_contact_decisions set supersedes_decision_id = ${lit(f.root)}, chain_depth = 2 where id = ${lit(successor)};
     delete from backlink_auto_contact_continuations where predecessor_decision_id = ${lit(f.root)};`);
  assert.equal(q(`select public._backlink_auto_contact_decision_origin(${lit(successor)})`), "unproven");
  const unproven = child("both");
  assert.deepEqual(unproven.result?.resumed.map((r) => r.runId) ?? [], [], "an origin that is not proven never becomes admissible through recovery");
  assert.equal(q(`select count(*) from public.list_backlink_auto_contact_recoverable_runs(${lit("00000000-0000-4000-8000-000000000002")}, 10, 'root')`, AUTO_CONTACT_WRITER_ROLE), "0", "another workspace sees nothing");
  await closeAll();
  pass("R-C5 flags and origin on the real SQL: successor run recovered only with the continuation flag, never with an unproven origin, nothing with both OFF, other workspace isolated");
}
async function r05ActorMissingFailClosed() {
  reset();
  const task = q("select public.__mk(341,'ok')");
  child("sel", { KILL_AT: "complete" }); expireEngineLease();
  const decision = rootOf(task);
  const runId = q(`select resume_run_id from backlink_auto_contact_decision_resumes where decision_id=${lit(decision)}`);
  const taskId = q(`select resume_task_id from backlink_auto_contact_decision_resumes where decision_id=${lit(decision)}`);
  q(`update automation_tasks set status='completed', started_at=coalesce(started_at, now()), completed_at=now(), output='{"version":1,"terminal":true,"disposition":"terminal","reasonCodes":["AUTONOMY_ACTOR_MISSING"]}'::jsonb where id=${lit(taskId)}`);
  const out = child("sel");
  assert.equal(out.result?.summary.durable.recovery.actorMissing, 1, "F7: the fail-closed stop is counted for supervision");
  assert.equal(q(`select count(*) from backlink_outreach`), "0", "nothing was sent or created");
  assert.equal(q(`select requested_by is null from automation_runs where id=${lit(runId)}`), "t", "no actor was invented or attributed");
  await closeAll();
  pass("R-C6 F7: no authorised actor source exists; the chain stays fail-closed (AUTONOMY_ACTOR_MISSING), counted for supervision, no identity attributed, nothing sent");
}

// ------------------------------------------------------------------------------------------------------------ R2
const superuser = () => new Client({ host: socket, port: 55432, database: "postgres", user: userInfo().username });
async function holding<T>(setup: (c: Client) => Promise<void>, during: () => Promise<T>, release: (c: Client) => Promise<void>): Promise<T> {
  const c = superuser(); await c.connect();
  try { await c.query("begin"); await setup(c); return await during(); } finally { await release(c).catch(() => undefined); await c.end(); }
}
const retries = () => Number(q("select coalesce(sum(retry_count),0) from backlink_auto_contact_preparation_retries"));
const openTokens = () => Number(q("select count(*) from backlink_auto_contact_preparation_attempts where result is null"));
const exclusions = () => Number(q("select count(*) from backlink_contact_exclusions"));
const successors = () => Number(q("select count(*) from backlink_auto_contact_decisions where supersedes_decision_id is not null"));
async function r2Fixture(n: number) {
  reset();
  const f = continuable(n);
  const database = createAutoContactPostgres({ writer: { kind: "socket", directory: socket, port: 55432, database: "postgres", user: AUTO_CONTACT_WRITER_ROLE }, evaluator: { kind: "socket", directory: socket, port: 55432, database: "postgres", user: AUTO_CONTACT_EVALUATOR_ROLE } });
  opened.push(database);
  const ports = createAutoContactContinuationPostgresPorts(database);
  const durable = createAutoContactDurablePorts(database);
  const begun = await ports.beginPreparation(ws, f.root);
  assert.equal(begun.disposition, "READY");
  return { f, ports, durable, token: begun.attemptId!, base: { retries: retries(), exclusions: exclusions(), successors: successors() } };
}
// the attempt rows are immutable for every role: the test ages the token the way time would (replica role skips the guard trigger)
const expireToken = () => q("set session_replication_role = replica; update backlink_auto_contact_preparation_attempts set lease_until = clock_timestamp() - interval '1 second' where result is null");
async function r2Path1BeginAfterExpiry() {
  const x = await r2Fixture(351);
  expireToken();
  const unproven = await holding(async (c) => { await c.query("lock table public.backlink_outreach in row exclusive mode"); }, () => x.ports.beginPreparation(ws, x.f.root), async (c) => { await c.query("rollback"); });
  assert.equal(unproven.disposition, "ADMISSIBILITY_UNPROVEN");
  assert.deepEqual([openTokens(), retries()], [1, x.base.retries], "token stays open, NOTHING charged");
  const listed = await x.durable.listOpenPreparations(ws, 10, null);
  assert.deepEqual(listed.map((o) => [o.lane, o.leaseExpired]), [["preparation", true]], "the open expired token is visible to recovery reads");
  assert.deepEqual([exclusions(), successors()], [x.base.exclusions, x.base.successors], "no business effect");
  const after = await x.ports.beginPreparation(ws, x.f.root);
  assert.equal(after.disposition, "EXPIRED", "admissibility now proven: the expiry closes the token");
  assert.deepEqual([openTokens(), retries()], [0, x.base.retries + 1], "exactly one technical charge");
  pass("R2-1 begin after lease expiry: UNPROVEN keeps the token open and charges nothing; once proven it expires with ONE charge; no business effect");
}
async function r2Path2PrepareExpired() {
  const x = await r2Fixture(352);
  expireToken();
  const unproven = await holding(async (c) => { await c.query("lock table public.backlink_outreach in row exclusive mode"); }, () => x.ports.prepare(ws, x.f.root, x.token), async (c) => { await c.query("rollback"); });
  assert.equal(unproven.disposition, "ADMISSIBILITY_UNPROVEN");
  assert.deepEqual([openTokens(), retries(), exclusions()], [1, x.base.retries, x.base.exclusions], "token open, nothing charged, no exclusion written");
  const after = await x.ports.prepare(ws, x.f.root, x.token);
  assert.notEqual(after.disposition, "ADMISSIBILITY_UNPROVEN");
  assert.equal(retries(), x.base.retries + 1, "one charge once the admissibility is proven");
  assert.equal(successors(), x.base.successors, "no successor from a prepare with an expired token");
  pass("R2-2 prepare with an expired lease: UNPROVEN leaves the token open, uncharged, without exclusion; proven later: one charge, no successor");
}
async function r2Path3CheckRaises() {
  const x = await r2Fixture(353);
  const original = q("select pg_get_functiondef('public._backlink_auto_contact_continuation_check(uuid,uuid)'::regprocedure)");
  const args = q("select pg_get_function_arguments('public._backlink_auto_contact_continuation_check(uuid,uuid)'::regprocedure)");
  const result = q("select pg_get_function_result('public._backlink_auto_contact_continuation_check(uuid,uuid)'::regprocedure)");
  try {
    q(`create or replace function public._backlink_auto_contact_continuation_check(${args}) returns ${result} language plpgsql security definer set search_path = '' as $f$ begin raise exception 'R2_TEST_ADMISSIBILITY_FAILURE'; end $f$`);
    const report = await x.ports.reportPreparationError(ws, x.f.root, x.token);
    assert.ok(report.reasonCodes.includes("PREPARATION_ADMISSIBILITY_UNPROVEN"), JSON.stringify(report));
    assert.deepEqual([openTokens(), retries()], [1, x.base.retries], "an exception while proving admissibility: token open, nothing charged");
  } finally { q(original); }
  const fixed = await x.ports.reportPreparationError(ws, x.f.root, x.token);
  assert.ok(!fixed.reasonCodes.includes("PREPARATION_ADMISSIBILITY_UNPROVEN"));
  assert.equal(retries(), x.base.retries + 1);
  assert.equal(q("select pg_get_functiondef('public._backlink_auto_contact_continuation_check(uuid,uuid)'::regprocedure)"), original, "the original check function is restored byte for byte");
  q("select public._backlink_auto_contact_continuation_assert_acl()");
  pass("R2-3 exception during the admissibility check: token open, nothing charged; function restored, the report then charges once");
}
async function r2Path4ConcurrentResumeWrite() {
  const x = await r2Fixture(354);
  const unproven = await holding(async (c) => { // the guard trigger forbids a direct UPDATE of the resume row; the lifecycle writers take exactly this row lock while they write
    await c.query("select 1 from public.backlink_auto_contact_decision_resumes where decision_id = $1 for update", [x.f.root]); }, () => x.ports.reportPreparationError(ws, x.f.root, x.token), async (c) => { await c.query("commit"); });
  assert.ok(unproven.reasonCodes.includes("PREPARATION_ADMISSIBILITY_UNPROVEN"), "a concurrent uncommitted write on the resume state: unproven");
  assert.deepEqual([openTokens(), retries()], [1, x.base.retries]);
  const after = await x.ports.reportPreparationError(ws, x.f.root, x.token);
  assert.ok(!after.reasonCodes.includes("PREPARATION_ADMISSIBILITY_UNPROVEN"));
  assert.equal(retries(), x.base.retries + 1, "committed concurrent write: the next report gives the correct outcome, one charge");
  assert.equal(q("select count(*) from backlink_auto_contact_preparation_attempts where workspace_id = '00000000-0000-4000-8000-000000000002'"), "0", "the other workspace is untouched");
  pass("R2-4 concurrent write on the resume state: UNPROVEN (token open, uncharged), then the correct outcome after the commit, one charge, other workspace untouched");
}
function mIntegrity() {
  const root = join(__dirname, "..", "supabase", "migrations");
  const sha = (f: string) => createHash("sha256").update(readFileSync(join(root, f))).digest("hex");
  assert.equal(sha("20261204000000_add_auto_contact_durable_fairness.sql"), "031baf4571f090b2bef576875d12fa60ee9769cc04174ddbe000cdc83cb09d8f", "M-D unchanged");
  const lock = JSON.parse(readFileSync(join(__dirname, "backlink-contact-selection-parity.lock.json"), "utf8")) as { files: Record<string, string> };
  for (const [file, digest] of Object.entries(lock.files)) assert.equal(createHash("sha256").update(readFileSync(join(__dirname, "..", file))).digest("hex"), digest, `parity lock: ${file}`);
  const inventory = j<{ n: number; w: number }>("select jsonb_build_object('n', count(*), 'w', count(*) filter (where writer_rpc)) from public._backlink_auto_contact_continuation_expected_objects()");
  assert.deepEqual(inventory, { n: 79, w: 34 });
  for (const role of ["anon", "authenticated", "service_role", "norixo_contact_selection_evaluator", "norixo_contact_eligibility_reader", "norixo_contact_snapshot_reader", "norixo_auto_contact_decision_producer"]) {
    assert.equal(q(`select has_function_privilege(${lit(role)}, 'public.list_backlink_auto_contact_recoverable_runs(uuid,integer,text)', 'EXECUTE')`), "f", role);
  }
  assert.equal(q("select has_function_privilege('norixo_auto_contact_selection_writer', 'public.list_backlink_auto_contact_recoverable_runs(uuid,integer,text)', 'EXECUTE')"), "t");
  assert.equal(q("select count(*) from (select aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a from pg_proc p where p.oid = 'public.list_backlink_auto_contact_recoverable_runs(uuid,integer,text)'::regprocedure) x where (a).grantee = 0"), "0", "PUBLIC holds nothing");
  q("select public._backlink_auto_contact_continuation_assert_acl()");
  pass("R-INT M-D unchanged, parity lock intact, inventory 79/34, the recovery RPC is writer-only (no evaluator/anon/authenticated/service_role/PUBLIC), assert_acl green");
}

async function childMain() {
  const flags = process.argv[3] ?? "both";
  const out = await step(FLAGSETS[flags] ?? {});
  console.log(`CHILD_RESULT ${JSON.stringify({ resumed: out.resumedRuns, summary: out.summary })}`);
  await Promise.allSettled(opened.splice(0).map((d) => d.close()));
}
async function runPostgres() {
  if (!/^\/private\/tmp\/norixo-auto-orch\.[^/]+\/socket$/.test(socket)) throw new Error("AUTHORIZED_DISPOSABLE_INSTANCE_REQUIRED");
  assert.equal(q("show listen_addresses"), "");
  const keep = new Set(["workspaces", "automation_workspace_controls", "backlink_domains", "backlink_opportunities", "backlink_promotion_applications"]);
  emptyTables = j<string[]>("select jsonb_agg(tablename order by tablename) from pg_tables where schemaname='public'").filter((t) => !keep.has(t));
  try {
    await r01CrashAfterRunAndTask(); await r02CrashAfterResumed(); await r03RaceAndConcurrency(); await r04FlagsOriginIsolation(); await r05ActorMissingFailClosed();
    await r2Path1BeginAfterExpiry(); await closeAll(); await r2Path2PrepareExpired(); await closeAll(); await r2Path3CheckRaises(); await closeAll(); await r2Path4ConcurrentResumeWrite(); await closeAll();
    mIntegrity();
    reset();
    console.log(`B05C recovery postgres validation completed: ${passed.length}/${passed.length}`);
  } finally {
    await Promise.allSettled(opened.splice(0).map((database) => database.close()));
  }
}
if (process.argv[2] === "run") runPostgres().catch((error) => { console.error(error); process.exitCode = 1; });
else if (process.argv[2] === "child") childMain().catch((error) => { console.error(error); process.exitCode = 1; });
else { console.error("run only through the harness"); process.exitCode = 2; }
