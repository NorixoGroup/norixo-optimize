/** AUTO-CONTACT-ALT-01-C-02-B-03: continuation service through the REAL ports and PostgreSQL functions, T-I05-T-I18.
 *   ALT03_VALIDATION_AUTHORIZED=yes ORCH_LOG_DIR=<existing directory outside the worktree> node_modules/.bin/tsx <this file>
 * The default mode is its own launcher: a minimal environment built from an allow-list, then the unchanged orchestrator
 * setup (disposable PostgreSQL 16, private socket, port 55432, no TCP, synthetic data), the effective migrations, and
 * this file in `run` mode. Superuser statements only seed fixtures, move server leases and install test-only faults.
 */
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { inspect, promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { Pool, type PoolConfig } from "pg";
import { runBacklinkAutoContactContinuationTick, type AutoContactContinuationPorts, type AutoContactContinuationTickInput } from "../lib/automation/backlink-auto-contact-continuation-service";
import {
  AUTO_CONTACT_EVALUATOR_ROLE, AUTO_CONTACT_WRITER_ROLE, AutoContactPostgresError, createAutoContactPostgres,
  type AutoContactPool, type AutoContactPoolClient, type AutoContactPostgres,
} from "../lib/automation/backlink-auto-contact-postgres";
import { createAutoContactContinuationPostgresPorts, createAutoContactPostgresPorts } from "../lib/automation/backlink-auto-contact-postgres-ports";
import { resumeAutoContactDecision, selectContactAutomatically, type AutoContactSelectionPorts } from "../lib/automation/backlink-auto-contact-selection-service";
import { createOrGetAutomationRun } from "../lib/automation/repositories/automationRunsRepository";
import { createOrGetAutomationTask } from "../lib/automation/repositories/automationTasksRepository";
import { listAutomationWorkspaceControlsForBacklinkAutonomy } from "../lib/automation/repositories/automationWorkspaceControlsRepository";
import type { BacklinkRepositoryClient } from "../lib/backlinks/repositories/repositoryClient";

const SELF = "scripts/backlink-auto-contact-continuation-postgres-integration.test.ts";
const PG_BIN = "/usr/local/opt/postgresql@16/bin";
const writer = AUTO_CONTACT_WRITER_ROLE, evaluator = AUTO_CONTACT_EVALUATOR_ROLE;
const CONTINUATION_MIGRATIONS = [
  "20260924000000_add_backlink_contact_mailbox_verifications.sql", "20261203000000_add_canonical_mailbox_undeliverable_exclusion.sql",
  "20261203100000_refine_auto_contact_resume_classification.sql", "20261203200000_add_auto_contact_continuation.sql",
];

// ------------------------------------------------------------------------------------------------------------ launcher
function launch() {
  assert.equal(process.env.ALT03_VALIDATION_AUTHORIZED, "yes", "Set only for an authorized validation mission");
  const repo = realpathSync(resolve(__dirname, ".."));
  const logs = realpathSync(process.env.ORCH_LOG_DIR ?? assert.fail("ORCH_LOG_DIR required"));
  assert.ok(!`${logs}/`.startsWith(`${repo}/`), "ORCH_LOG_DIR must be outside the worktree");
  const integration = `${logs}/integration`;
  mkdirSync(integration); // fails rather than overwrite a previous run
  const home = mkdtempSync("/private/tmp/norixo-alt03-env.");
  const env = {
    PATH: `${dirname(process.execPath)}:${PG_BIN}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: home, TMPDIR: home,
    LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8", ALT03_VALIDATION_AUTHORIZED: "yes", ORCH_LOG_DIR: integration,
  };
  const script = `set -euo pipefail
ALT03_DONE=no
source scripts/backlink-auto-contact-orchestrator-postgres-setup.sh
alt03_exit() { local rc=$?; trap - EXIT; set +e; cleanup; if [[ $rc -eq 0 && $ALT03_DONE != yes ]]; then rc=1; fi; echo "ALT03 harness exit=$rc"; exit "$rc"; }
trap alt03_exit EXIT
[[ $(q 'show server_version_num') =~ ^16[0-9]{4}$ ]] || die "PostgreSQL major 16 required"
[[ $(q 'show data_directory') = "$TASK_DIR/data" && $(q 'show unix_socket_directories') = "$TASK_DIR/socket" ]] || die "unexpected instance"
[[ $(q 'show port') = 55432 && -z $(q 'show listen_addresses') && -z $(q 'select inet_server_addr()') ]] || die "private socket without TCP required"
q 'alter table public.backlink_contacts add column last_verified_at timestamptz' >/dev/null
${CONTINUATION_MIGRATIONS.map((file) => `M ${file}`).join("\n")}
q 'select public._backlink_auto_contact_continuation_assert_acl()' >/dev/null
echo "PASS migrations through 20261203200000 installed; ACL assertion green"
ALT03_SOCKET="$TASK_DIR/socket" node_modules/.bin/tsx ${SELF} run 2>&1 | tee "$ORCH_LOG_DIR/run.log"
grep -q '^ALT03 integration validation completed: 14/14$' "$ORCH_LOG_DIR/run.log" || die "integration validation incomplete"
ALT03_DONE=yes`;
  let status: number | null = 1;
  try { status = spawnSync("/bin/bash", ["-c", script], { cwd: repo, env: env as unknown as NodeJS.ProcessEnv, stdio: "inherit" }).status; }
  finally { assert.match(home, /^\/private\/tmp\/norixo-alt03-env\./); rmSync(home, { recursive: true, force: true }); }
  writeFileSync(`${logs}/exit-code`, `${status}\n`);
  process.exitCode = status ?? 1;
}

// ------------------------------------------------------------------------------------------------------------ database
const socket = process.env.ALT03_SOCKET ?? "";
const ws = "00000000-0000-4000-8000-000000000001", ws2 = "00000000-0000-4000-8000-000000000002";
const places = {
  [ws]: { domain: "10000000-0000-4000-8000-000000000001", opportunity: "20000000-0000-4000-8000-000000000001", make: "__mk" },
  [ws2]: { domain: "10000000-0000-4000-8000-000000000002", opportunity: "20000000-0000-4000-8000-000000000002", make: "__mk2" },
} as const;
type Ws = keyof typeof places;
const ON = { BACKLINK_AUTO_CONTACT_CONTINUATION_ENABLED: "true" };
const lit = (v: unknown): string => v == null ? "null" : typeof v === "number" ? String(v) : `'${(typeof v === "object" ? JSON.stringify(v) : String(v)).replaceAll("'", "''")}'`;
const psqlArgs = (user?: string) => ["-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-h", socket, "-p", "55432", "-d", "postgres", ...(user ? ["-U", user] : [])];
const q = (sql: string, user?: string) => execFileSync(`${PG_BIN}/psql`, [...psqlArgs(user), "-c", sql], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
/** columns the assertions read from fixture queries */
type Row = {
  id: string; decision_id: string; disposition: string; ws: string; contact: string; fp: string; workspace_id: string; producer: string;
  selected_contact_id: string; chain_depth: number; state: string; deferred_retry_count: number; consecutive_temporary_count: number; next_attempt_at: string;
};
const j = <T = Row>(sql: string, user?: string): T => JSON.parse(q(sql, user));
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
async function eventually(read: () => string, expected: string) {
  for (let i = 0; i < 200 && read() !== expected; i++) await pause(25);
  assert.equal(read(), expected);
}
/** One persistent psql session: a statement has completed (its locks are held) when send() resolves. */
class Session {
  private out = ""; private err = ""; private exit: number | null | undefined;
  private proc = spawn(`${PG_BIN}/psql`, psqlArgs(), { stdio: ["pipe", "pipe", "pipe"] });
  private done: Promise<void>;
  constructor() {
    this.proc.stdout.on("data", (d) => { this.out += String(d); });
    this.proc.stderr.on("data", (d) => { this.err += String(d); });
    this.done = new Promise((finish) => this.proc.on("close", (code) => { this.exit = code; finish(); }));
  }
  async send(sql: string) {
    const mark = `__mark_${randomUUID()}__`;
    this.proc.stdin.write(`${sql};\nselect '${mark}';\n`);
    for (let i = 0; i < 2000; i++) {
      const at = this.out.indexOf(mark);
      if (at >= 0) { this.out = this.out.slice(at + mark.length).trimStart(); return; }
      assert.equal(this.exit, undefined, `session ended: ${this.err}`);
      await pause(10);
    }
    assert.fail(`session statement did not complete: ${this.err}`);
  }
  async close() { this.proc.stdin.end(); await this.done; }
}
async function holding<T>(statement: string, body: () => Promise<T>): Promise<T> {
  const session = new Session();
  try { await session.send(`begin; ${statement}`); return await body(); }
  finally { await session.send("rollback"); await session.close(); }
}

/** psql transport for the REAL repositories, under service_role (same technique as the ORCH test driver). */
class Query {
  private predicates: string[] = []; private payload: Record<string, unknown> | null = null; private orderings: string[] = []; private max: number | null = null;
  constructor(private table: string) { assert.ok(["automation_runs", "automation_tasks", "automation_workspace_controls"].includes(table)); }
  select() { return this; }
  insert(payload: Record<string, unknown>) { this.payload = payload; return this; }
  eq(k: string, v: unknown) { assert.match(k, /^[a-z_]+$/); this.predicates.push(`${k}=${lit(v)}`); return this; }
  is(k: string, v: null) { assert.match(k, /^[a-z_]+$/); assert.equal(v, null); this.predicates.push(`${k} is null`); return this; }
  order(k: string, options: { ascending: boolean }) { assert.match(k, /^[a-z_]+$/); this.orderings.push(`${k} ${options.ascending ? "asc" : "desc"}`); return this; }
  limit(v: number) { this.max = v; return this; }
  private execute(one: boolean): { data: unknown; error: unknown } {
    try {
      let command: string;
      if (this.payload) {
        const keys = Object.keys(this.payload); assert.ok(keys.every((k) => /^[a-z_]+$/.test(k)));
        command = `with x as (insert into public.${this.table} (${keys.join(",")}) values (${keys.map((k) => lit(this.payload![k])).join(",")}) returning *) select coalesce(json_agg(x),'[]'::json) from x`;
      } else command = `select coalesce(json_agg(x),'[]'::json) from (select * from public.${this.table}${this.predicates.length ? ` where ${this.predicates.join(" and ")}` : ""}${this.orderings.length ? ` order by ${this.orderings.join(",")}` : ""}${this.max != null ? ` limit ${this.max}` : ""}) x`;
      const rows = JSON.parse(q(`set role service_role; ${command}`)) as unknown[];
      return { data: one ? rows[0] ?? null : rows, error: null };
    } catch (error) {
      const stderr = String((error as { stderr?: unknown }).stderr ?? "");
      return { data: null, error: { code: stderr.includes("duplicate key") ? "23505" : "DATABASE", message: "test transport database error" } };
    }
  }
  single() { return Promise.resolve(this.execute(true)); }
  maybeSingle() { return Promise.resolve(this.execute(true)); }
  then(done: (result: { data: unknown; error: unknown }) => unknown) { return Promise.resolve(this.execute(false)).then(done); }
}
const client = { from: (table: string) => new Query(table) } as unknown as BacklinkRepositoryClient;

/** Real COMMIT faults on the real driver. after: committed, reply lost. before: backend killed, nothing committed. */
const faults: { match: string; mode: "after" | "before" }[] = [];
function faultyPool(config: PoolConfig): AutoContactPool {
  const pool = new Pool(config);
  const wrapped = new WeakMap<object, AutoContactPoolClient>();
  return {
    on: (event, listener) => pool.on(event, listener),
    end: () => pool.end(),
    connect: async () => {
      const real = await pool.connect();
      let proxy = wrapped.get(real);
      if (!proxy) {
        let last = "";
        proxy = {
          on: (event, listener) => real.on(event, listener),
          release: (destroy) => real.release(destroy),
          query: async (text, values) => {
            if (text.includes("public.")) last = text;
            const index = text === "commit" ? faults.findIndex((f) => last.includes(f.match)) : -1;
            if (index < 0) return real.query(text, values);
            const [fault] = faults.splice(index, 1);
            last = "";
            if (fault!.mode === "after") { await real.query("commit"); throw Object.assign(new Error("reply lost"), { code: "ECONNRESET" }); }
            const pid = Number((await real.query("select pg_backend_pid() p")).rows[0].p);
            await promisify(execFile)(`${PG_BIN}/psql`, [...psqlArgs(), "-c", `select pg_terminate_backend(${pid})`]);
            await eventually(() => q(`select count(*) from pg_stat_activity where pid=${pid}`), "0");
            return real.query("commit");
          },
        };
        wrapped.set(real, proxy);
      }
      return proxy;
    },
  };
}
const opened: AutoContactPostgres[] = [];
function connect(faulty = false) {
  const target = (user: string) => ({ kind: "socket" as const, directory: socket, port: 55432, database: "postgres", user });
  const database = createAutoContactPostgres({ writer: target(writer), evaluator: target(evaluator) }, faulty ? { createPool: faultyPool } : {});
  opened.push(database);
  const calls: [string, ...unknown[]][] = [];
  const raw: AutoContactContinuationPorts = {
    ...createAutoContactContinuationPostgresPorts(database),
    listWorkspaceControls: (limit) => listAutomationWorkspaceControlsForBacklinkAutonomy(client, limit),
  };
  const orch: AutoContactSelectionPorts = {
    ...createAutoContactPostgresPorts(database),
    listWorkspaceControls: raw.listWorkspaceControls,
    createOrGetRun: (input) => createOrGetAutomationRun(client, input),
    createOrGetTask: (input) => createOrGetAutomationTask(client, input),
  };
  const ports = Object.fromEntries(Object.entries(raw).map(([name, fn]) => [name, async (...args: unknown[]) => {
    calls.push([name, ...args]);
    return (fn as (...a: unknown[]) => unknown)(...args);
  }])) as unknown as AutoContactContinuationPorts;
  return { database, ports, orch, calls, count: (name: string) => calls.filter((c) => c[0] === name).length };
}
type Connection = ReturnType<typeof connect>;
const tick = (ports: AutoContactContinuationPorts, input: Partial<AutoContactContinuationTickInput> = {}) =>
  runBacklinkAutoContactContinuationTick(ports, { scheduledAt: new Date().toISOString(), env: ON, ...input });
type Method = keyof AutoContactContinuationPorts;
/** runs `hook` right after the real call succeeded */
function after<K extends Method>(ports: AutoContactContinuationPorts, name: K, hook: (value: Awaited<ReturnType<AutoContactContinuationPorts[K]>>) => unknown): AutoContactContinuationPorts {
  return { ...ports, [name]: async (...args: unknown[]) => { const value = await (ports[name] as (...a: unknown[]) => Promise<unknown>)(...args) as Awaited<ReturnType<AutoContactContinuationPorts[K]>>; await hook(value); return value; } };
}

// ------------------------------------------------------------------------------------------------------------ fixtures
let emptyTables: string[] = [];
const backends = () => q(`select count(*) from pg_stat_activity where application_name in (${lit(writer)},${lit(evaluator)})`);
const enable = (on: boolean, w: Ws = ws) => q(`update automation_workspace_controls set backlink_autonomy_enabled=${on} where workspace_id=${lit(w)}`);
function sideEffects() {
  assert.equal(q("select (select count(*) from backlink_campaigns)+(select count(*) from backlink_outreach)+(select count(*) from backlink_outreach_attempts)"), "0", "no campaign, outreach or send");
  assert.equal(q("select count(*) from automation_runs where idempotency_key like 'backlinks-autonomy:%' and (mode<>'dry_run' or requested_by is not null)"), "0", "resume runs stay dry_run");
}
/** Every scenario starts from an empty fact base; no pooled connection survives the previous one. */
async function reset() {
  sideEffects();
  await Promise.all(opened.splice(0).map((database) => database.close()));
  await eventually(backends, "0");
  q(`set session_replication_role=replica; truncate ${emptyTables.map((t) => `public.${t}`).join(",")} cascade`);
  enable(true, ws); enable(true, ws2);
}
function evidence(w: Ws, task: string, contact: string, full: boolean) {
  const observation = randomUUID(), place = places[w];
  const context = `(jsonb_build_object('email',c.email_normalized,'jobTitle','Editor') ${full ? "|| jsonb_build_object('organizationUrl','https://fixture.test','subjectUrl','https://fixture.test/article')" : ""})::text`;
  q(`insert into backlink_contact_observations(id,workspace_id,domain_id,opportunity_id,contact_id,source_task_id,producer,source_url,observation_type,facts,contract_version,collected_at,fingerprint)
     select ${lit(observation)},${lit(w)},${lit(place.domain)},${lit(place.opportunity)},c.id,${lit(task)},'fixture','https://fixture.test/team','mailto',jsonb_build_object('value',c.email_normalized),
     'contact-observation-sql-v1',clock_timestamp()-interval '1 hour',encode(sha256(convert_to(${lit(observation)},'UTF8')),'hex') from backlink_contacts c where c.id=${lit(contact)};
     insert into backlink_contact_observation_context(observation_id,role_title,context_text,extractor_version,content_fingerprint,context_fingerprint)
     select ${lit(observation)},'Editor',${context},'contact-resolution-selection-v1',repeat('a',64),repeat('b',64) from backlink_contacts c where c.id=${lit(contact)};`);
}
function addContact(w: Ws, task: string) {
  const contact = randomUUID();
  q(`insert into backlink_contacts(id,workspace_id,domain_id,email_normalized,contact_status) values(${lit(contact)},${lit(w)},${lit(places[w].domain)},${lit(`${contact}@fixture.test`)},'unverified');
     update automation_tasks set output=jsonb_set(output,'{createdContactIds}',(output->'createdContactIds')||jsonb_build_array(${lit(contact)}::text)) where id=${lit(task)}`);
  evidence(w, task, contact, false);
  return contact;
}
function fixture(n: number, count = 2, w: Ws = ws) {
  const task = q(`select public.${places[w].make}(${n},'ok')`);
  const contacts = [q(`select public.__a(${n})`), q(`select public.__b(${n})`)];
  while (contacts.length < count) contacts.push(addContact(w, task));
  const root = j(`select to_jsonb(x) from public.record_authoritative_backlink_auto_contact_decision(${lit(w)},${lit(task)},${lit(`alt03-${task}`)},null) x`, writer);
  assert.equal(root.disposition, "created");
  return { w, task, contacts, root: root.decision_id as string };
}
type Fixture = ReturnType<typeof fixture>;
/** The real mailbox RPC under its real API role. */
function undeliverable(decision: string) {
  const f = j(`select jsonb_build_object('ws',c.workspace_id,'contact',c.id,'fp',encode(sha256(convert_to(c.email_normalized,'UTF8')),'hex')) from backlink_auto_contact_decisions d join backlink_contacts c on c.id=d.selected_contact_id where d.id=${lit(decision)}`);
  assert.equal(j(`set role service_role; select to_jsonb(x) from public.record_backlink_contact_mailbox_verification_and_maybe_promote(${lit(f.ws)},${lit(f.contact)},${lit(`alt03-reject-${decision}`)},${lit(f.fp)},'fixture','undeliverable',clock_timestamp()) x`).disposition, "created");
}
/** Seeded D11 trigger (as the SQL suite does); the full ORCH-02 trigger is exercised by T-I05, T-I07 and T-I08. */
function trigger(decision: string) {
  q(`insert into backlink_auto_contact_decision_resumes(decision_id,workspace_id,source_resolution_task_id,state,last_reason_codes,terminal_at)
     select id,workspace_id,source_resolution_task_id,'alternative_required','["MAILBOX_UNDELIVERABLE"]'::jsonb,clock_timestamp() from backlink_auto_contact_decisions where id=${lit(decision)}`);
}
/** root rejected as undeliverable; the second contact is admissible */
function ready(n: number, w: Ws = ws): Fixture {
  const f = fixture(n, 2, w);
  undeliverable(f.root); trigger(f.root); evidence(w, f.task, f.contacts[1]!, true);
  return f;
}
async function resume(c: Connection, decision: string, w: Ws = ws) {
  return resumeAutoContactDecision(c.orch, { workspaceId: w, decisionId: decision, control: { backlinksEnabled: true, disabledReason: null, backlinkAutonomyEnabled: true }, scheduledAt: new Date().toISOString() });
}
async function prepareDirectly(c: Connection, f: Fixture) {
  const begun = await c.ports.beginPreparation(f.w, f.root);
  assert.equal(begun.disposition, "READY");
  assert.equal((await c.ports.prepare(f.w, f.root, begun.attemptId!)).disposition, "created");
}
const state = (d: string) => j(`select coalesce((select to_jsonb(x) from backlink_auto_contact_continuations x where predecessor_decision_id=${lit(d)}),'null'::jsonb)`);
const retries = (d: string) => Number(q(`select coalesce((select retry_count from backlink_auto_contact_preparation_retries where predecessor_decision_id=${lit(d)}),0)`));
const successors = (d: string) => Number(q(`select count(*) from backlink_auto_contact_decisions where supersedes_decision_id=${lit(d)}`));
const successor = (d: string) => j(`select to_jsonb(x) from backlink_auto_contact_decisions x where supersedes_decision_id=${lit(d)}`);
const tokens = (kind: "preparation" | "continuation", d: string, open = false) =>
  Number(q(`select count(*) from backlink_auto_contact_${kind}_attempts where predecessor_decision_id=${lit(d)}${open ? " and result is null" : ""}`));
const openToken = (kind: "preparation" | "continuation", d: string) => q(`select id from backlink_auto_contact_${kind}_attempts where predecessor_decision_id=${lit(d)} and result is null`);
const due = (d: string) => q(`update backlink_auto_contact_continuations set next_attempt_at='2000-01-01' where predecessor_decision_id=${lit(d)} and next_attempt_at is not null`);
const duePrep = (d: string) => q(`update backlink_auto_contact_preparation_retries set next_attempt_at='2000-01-01' where predecessor_decision_id=${lit(d)} and next_attempt_at is not null`);
/** test-only time travel past a server lease */
function expire(kind: "preparation" | "continuation", token: string) {
  const table = `backlink_auto_contact_${kind}_attempts`, guard = kind === "preparation" ? "preparation_attempt_guard" : "continuation_attempt_guard";
  q(`begin;alter table ${table} disable trigger ${guard};update ${table} set lease_until='2000-01-01' where id=${lit(token)};alter table ${table} enable trigger ${guard};commit`);
}
const sourceLock = (f: Fixture) => `select pg_advisory_xact_lock(hashtextextended('backlink_contact_selection:source:${f.w}:${f.task}',0))`;
const invariants = (f: Fixture) => {
  assert.equal(successors(f.root), 1, "exactly one successor");
  assert.equal(state(f.root).state, "continued");
  assert.equal(q(`select count(*) from backlink_contact_exclusions e join backlink_auto_contact_continuations c on c.exclusion_id=e.id where c.predecessor_decision_id=${lit(f.root)}`), "1");
  assert.equal(q(`select count(*) from backlink_auto_contact_continuation_events where predecessor_decision_id=${lit(f.root)} and to_state='continued'`), "1");
};
function digests(): Record<string, string> {
  const union = q(`select string_agg(format('select %L as t, coalesce(md5(string_agg(r::text, chr(10) order by r::text)),%L) as h from public.%I r', tablename, '-', tablename), ' union all ') from pg_tables where schemaname='public'`);
  return j(`select jsonb_object_agg(t,h) from (${union}) x`);
}
const changed = (a: Record<string, string>, b: Record<string, string>) => Object.keys(b).filter((t) => a[t] !== b[t]).sort();
const passed: string[] = [];
const pass = (label: string) => { passed.push(label); console.log(`PASS ${label}`); };
const rejection = async (promise: Promise<unknown>) => {
  try { await promise; } catch (error) { assert.ok(error instanceof AutoContactPostgresError, inspect(error)); return error; }
  return assert.fail("expected a refusal");
};

// ----------------------------------------------------------------------------------------------------------- scenarios
async function i05() {
  await reset();
  const c = connect();
  const task = q("select public.__mk(305,'ok')"), a = q("select public.__a(305)"), b = q("select public.__b(305)");
  const selected = await selectContactAutomatically(c.orch, { workspaceId: ws, sourceResolutionTaskId: task });
  assert.equal(selected.disposition, "created");
  const root = selected.decisionId!;
  assert.equal(q(`select selected_contact_id from backlink_auto_contact_decisions where id=${lit(root)}`), a);
  assert.equal((await resume(c, root)).outcome, "run_created");
  evidence(ws, task, b, true); undeliverable(root);
  const r = await tick(c.ports);
  assert.deepEqual([r.discovered, r.preparationBegins, r.preparations, r.executionBegins, r.executions], [{ ELIGIBLE: 1 }, { READY: 1 }, { created: 1 }, { READY: 1 }, { created: 1 }]);
  assert.deepEqual([r.successorsCreated, r.actionsUsed, r.errorCodes, r.aborted], [1, 1, {}, false]);
  const next = successor(root);
  assert.deepEqual([next.selected_contact_id, next.chain_depth, next.producer], [b, 2, writer]);
  assert.deepEqual(await c.orch.listDecisionsForResume(ws, 100), [next.id]);
  const resumed = await resume(c, next.id);
  assert.equal(resumed.outcome, "run_created");
  assert.equal(q(`select count(*)||'|'||min(mode)||'|'||min(trigger_source)||'|'||coalesce(min(requested_by::text),'NULL') from automation_runs where idempotency_key=${lit(`backlinks-autonomy:auto-contact-selection-resume:${next.id}`)}`), "1|dry_run|internal|NULL");
  assert.equal((await resume(c, next.id)).outcome, "resumed");
  const again = await tick(c.ports);
  assert.deepEqual([again.actionsUsed, again.preparationBegins, again.successorsCreated], [0, {}, 0]);
  assert.equal(successors(root), 1);
  assert.equal(c.count("beginAttempt"), 1);
  pass("T-I05 nominal: ORCH-01 selection, resume, undeliverable proof, one successor, one dry_run resume run; replayed tick creates nothing");
}

async function i06() {
  await reset();
  const c = connect();
  const before = digests();
  const off = await tick(c.ports, { env: { BACKLINK_AUTO_CONTACT_SELECTION_ENABLED: "true" } });
  assert.deepEqual([off.disabled, c.calls.length, backends()], [true, 0, "0"], "flag off: no call, no connection");
  assert.deepEqual(changed(before, digests()), []);
  const r = await tick(c.ports);
  assert.deepEqual([r.actionsUsed, r.preparationBegins, r.executionBegins, r.errorCodes], [0, {}, {}, {}]);
  assert.equal(c.count("beginPreparation") + c.count("beginAttempt") + c.count("prepare") + c.count("execute"), 0);
  assert.ok(changed(before, digests()).every((t) => t === "backlink_auto_contact_discovery_cursors"), changed(before, digests()).join());
  // a decision without any undeliverable proof is examined and left alone
  const f = fixture(306);
  const idle = await tick(c.ports);
  assert.deepEqual([idle.preparationBegins, idle.executionBegins, idle.discovered.ELIGIBLE], [{}, {}, undefined]);
  assert.equal(tokens("preparation", f.root), 0);
  pass("T-I06 no candidate: no token and no write beyond the SQL discovery cursor; flag off: no connection and no change");
}

async function i07i08() {
  await reset();
  const c = connect();
  const chain = fixture(402, 6);
  let leaf = chain.root;
  for (let i = 1; i < 5; i++) {
    assert.equal((await resume(c, leaf)).outcome, "run_created");
    undeliverable(leaf);
    // consumed contacts receive fresh, strong evidence: they must still never come back
    for (const consumed of chain.contacts.slice(0, i)) evidence(ws, chain.task, consumed, true);
    evidence(ws, chain.task, chain.contacts[i]!, true);
    const r = await tick(c.ports);
    assert.deepEqual([r.successorsCreated, r.executions], [1, { created: 1 }], `step ${i}: ${inspect(r)}`);
    const next = successor(leaf);
    assert.deepEqual([next.selected_contact_id, next.chain_depth], [chain.contacts[i], i + 1]);
    leaf = next.id;
  }
  pass("T-I07 each continuation picks the next admissible contact; contacts consumed by the chain are never selected again (D8)");
  assert.equal((await resume(c, leaf)).outcome, "run_created");
  undeliverable(leaf); evidence(ws, chain.task, chain.contacts[5]!, true);
  const begins = c.count("beginPreparation") + c.count("beginAttempt");
  const r = await tick(c.ports);
  assert.equal(r.discovered.CHAIN_LIMIT_REACHED, 1, inspect(r));
  assert.deepEqual([c.count("beginPreparation") + c.count("beginAttempt"), r.successorsCreated, r.notices.contact_limit], [begins, 0, 1]);
  assert.equal(q(`select count(*)||'|'||count(distinct selected_contact_id) from backlink_auto_contact_decisions where source_resolution_task_id=${lit(chain.task)}`), "5|5");
  pass("T-I08 limit of five distinct contacts (D5): no sixth decision, reported in supervision");
}

async function i09() {
  await reset();
  const c = connect();
  const f = fixture(310); undeliverable(f.root); trigger(f.root); // the remaining contact stays below the threshold
  for (let i = 0; i < 6; i++) {
    if (i) due(f.root);
    const r = await tick(c.ports);
    assert.deepEqual([r.executions, r.circuitBreakerTrips], [{ NOT_SELECTED: 1 }, 0], `pass ${i}`);
    assert.equal(state(f.root).deferred_retry_count, Math.min(i + 1, 5));
    if (i < 5) {
      assert.ok(Math.abs((Date.parse(state(f.root).next_attempt_at) - Date.now()) / 3_600_000 - 24) < 0.1, "the 24 h delay is the server's");
      const early = c.count("beginAttempt");
      await tick(c.ports);
      assert.equal(c.count("beginAttempt"), early, "not due: not even requested");
    }
  }
  assert.deepEqual([state(f.root).state, state(f.root).consecutive_temporary_count], ["supervision_required", 0]);
  const r = await tick(c.ports);
  assert.deepEqual([r.actionsUsed, r.notices.business_limit, successors(f.root)], [0, 1, 0]);
  // the three operator ports (never called by the service) against the real functions
  const operator = createAutoContactContinuationPostgresPorts(c.database);
  assert.deepEqual((await operator.listSupervisionFirstPage(ws, 10)).map((row) => row.predecessorDecisionId), [f.root]);
  const notice = (await operator.listStops(ws, 100, "0")).find((n) => n.decisionId === f.root && n.category === "business_limit")!;
  assert.deepEqual(await operator.listNotes(ws, notice.noticeId, "0", 10), []);
  const key = randomUUID();
  const noteId = await operator.recordNote(ws, notice.noticeId, key, "ALT03 synthetic note");
  assert.equal(await operator.recordNote(ws, notice.noticeId, key, "ALT03 synthetic note"), noteId, "idempotent per request key");
  assert.equal((await rejection(operator.recordNote(ws, notice.noticeId, key, "different"))).databaseCode, "AUTO_CONTACT_CONTINUATION_NOTE_CONFLICT");
  assert.equal((await rejection(operator.recordNote(ws2, notice.noticeId, randomUUID(), "other workspace"))).databaseCode, "AUTO_CONTACT_CONTINUATION_INVALID_INPUT");
  assert.deepEqual((await operator.listNotes(ws, notice.noticeId, "0", 10)).map((n) => [n.noteId, n.note, n.producer]), [[noteId, "ALT03 synthetic note", writer]]);
  assert.deepEqual(await operator.listNotes(ws, notice.noticeId, noteId, 10), []);
  pass("T-I09 business budget (D6): five deferrals on the server's schedule, then supervision; no early retry; supervision and note ports verified");
}

async function i10() {
  await reset();
  const c = connect();
  const f = ready(311);
  await holding(`select 1 from backlink_contacts where id=${lit(f.contacts[1])} for update`, async () => {
    for (let i = 0; i < 6; i++) {
      if (i) due(f.root);
      const r = await tick(c.ports);
      assert.deepEqual(r.executions, { RETRY_LATER: 1 }, `pass ${i}: ${inspect(r)}`);
      assert.equal(state(f.root).consecutive_temporary_count, Math.min(i + 1, 5));
    }
  });
  assert.deepEqual([state(f.root).state, state(f.root).deferred_retry_count, successors(f.root)], ["supervision_required", 0, 0]);
  const r = await tick(c.ports);
  assert.deepEqual([r.actionsUsed, r.notices.technical_limit], [0, 1]);
  pass("T-I10 technical budget (D10): initial attempt and five retries under a persistent row lock, then supervision");
}

async function i11() {
  await reset();
  const c = connect();
  const f = ready(312);
  enable(false);
  await tick(c.ports);
  assert.ok(!c.calls.some((call) => call[0] !== "listWorkspaceControls" && call[1] === ws), "disabled before: no call for the workspace");
  assert.equal(tokens("preparation", f.root), 0);
  enable(true);
  const atPrepare = await tick(after(c.ports, "beginPreparation", () => enable(false)));
  assert.deepEqual([atPrepare.preparations, atPrepare.actionsUsed, retries(f.root), state(f.root)], [{ WORKSPACE_AUTONOMY_DISABLED: 1 }, 0, 0, null]);
  enable(true);
  const between = await tick(after(c.ports, "prepare", () => enable(false)));
  assert.deepEqual([between.preparations, between.executionBegins, between.actionsUsed], [{ created: 1 }, { SUSPENDED: 1 }, 0]);
  assert.deepEqual([state(f.root).state, state(f.root).consecutive_temporary_count, tokens("continuation", f.root)], ["pending", 0, 0]);
  assert.equal(q(`select backlink_autonomy_enabled from automation_workspace_controls where workspace_id=${lit(ws)}`), "f", "never re-enabled");
  enable(true);
  // disabled while an execution token is open
  const holdingToken = await tick(after(c.ports, "beginAttempt", () => enable(false)));
  assert.deepEqual([holdingToken.executions, state(f.root).consecutive_temporary_count], [{ WORKSPACE_AUTONOMY_DISABLED: 1 }, 0]);
  enable(true);
  assert.equal((await tick(c.ports)).successorsCreated, 1);
  invariants(f);
  pass("T-I11 workspace disabled before, between the phases and under an open token: suspended, nothing debited, never re-enabled");
}

async function i12() {
  let n = 320;
  const PREPARE = "public.prepare_backlink_auto_contact_continuation(", EXECUTE = "public.record_authoritative_backlink_auto_contact_continuation(";
  for (const [match, label] of [[PREPARE, "prepare"], [EXECUTE, "execute"]] as const) for (const mode of ["after", "before"] as const) {
    await reset();
    const c = connect(true), f = ready(++n);
    faults.push({ match, mode });
    const r = await tick(c.ports);
    assert.equal(faults.length, 0, "the fault was injected");
    assert.deepEqual([r.uncertainOutcomes, r.replays, r.reports, r.successorsCreated], [1, 1, 0, 1], `${label} ${mode}: ${inspect(r)}`);
    assert.equal(c.count(label), 2);
    assert.equal(new Set(c.calls.filter((x) => x[0] === label).map((x) => x[3])).size, 1, "same token");
    assert.deepEqual([tokens("preparation", f.root), tokens("continuation", f.root), state(f.root).consecutive_temporary_count], [1, 1, 0]);
    invariants(f);
  }
  const BEGIN_PREPARATION = "public.begin_backlink_auto_contact_continuation_preparation(", BEGIN = "public.begin_backlink_auto_contact_continuation_attempt(";
  // lost acquisition after COMMIT: the token is unknown; only the server lease recovers it
  for (const [match, kind] of [[BEGIN_PREPARATION, "preparation"], [BEGIN, "continuation"]] as const) {
    await reset();
    const c = connect(true), f = ready(++n);
    faults.push({ match, mode: "after" });
    const lost = await tick(c.ports);
    assert.deepEqual([lost.acquisitionsUnknown, lost.reports, lost.successorsCreated, tokens(kind, f.root, true)], [1, 0, 0, 1], inspect(lost));
    assert.equal(c.count(kind === "preparation" ? "prepare" : "execute"), 0);
    const token = openToken(kind, f.root);
    const waiting = await tick(c.ports);
    if (kind === "preparation") assert.deepEqual(waiting.preparationBegins, { IN_PROGRESS: 1 });
    else assert.deepEqual(waiting.executionBegins, {}, "not listed during the lease");
    expire(kind, token);
    const expired = await tick(c.ports);
    assert.deepEqual(kind === "preparation" ? expired.preparationBegins : expired.executionBegins, { EXPIRED: 1 });
    assert.equal(kind === "preparation" ? retries(f.root) : state(f.root).consecutive_temporary_count, 1, "one technical debit");
    duePrep(f.root); due(f.root);
    assert.equal((await tick(c.ports)).successorsCreated, 1);
    invariants(f);
  }
  // COMMIT of an acquisition that never happened: unknown for the client, nothing on the server
  await reset();
  const c = connect(true), f = ready(++n);
  faults.push({ match: BEGIN_PREPARATION, mode: "before" });
  const nothing = await tick(c.ports);
  assert.deepEqual([nothing.acquisitionsUnknown, tokens("preparation", f.root), retries(f.root)], [1, 0, 0]);
  assert.equal((await tick(c.ports)).successorsCreated, 1);
  invariants(f);
  pass("T-I12 real COMMIT faults: lost reply and uncertain COMMIT of prepare and writer replay the same token to one effect; lost acquisitions recover by lease only");
}

const CRASH_POINTS = ["beginPreparation", "prepare", "beginAttempt", "execute"] as const;
async function crashChild(point: string) {
  const c = connect();
  await tick(after(c.ports, point as Method, () => process.exit(70)));
  process.exit(3);
}
async function i13() {
  let n = 330;
  for (const point of CRASH_POINTS) {
    await reset();
    const f = ready(++n);
    const child = spawnSync("node_modules/.bin/tsx", [SELF, "crash-child", point], { encoding: "utf8", env: process.env });
    assert.equal(child.status, 70, `${point}: ${child.stdout}${child.stderr}`);
    const c = connect();
    if (point === "beginPreparation" || point === "beginAttempt") {
      const kind = point === "beginPreparation" ? "preparation" : "continuation";
      const token = openToken(kind, f.root);
      const waiting = await tick(c.ports);
      assert.deepEqual([waiting.actionsUsed, tokens(kind, f.root)], [0, 1], `${point}: the lease is respected`);
      if (kind === "preparation") assert.deepEqual(waiting.preparationBegins, { IN_PROGRESS: 1 });
      expire(kind, token);
      const expired = await tick(c.ports);
      assert.deepEqual(kind === "preparation" ? expired.preparationBegins : expired.executionBegins, { EXPIRED: 1 });
      duePrep(f.root); due(f.root);
      assert.equal((await tick(c.ports)).successorsCreated, 1, point);
    } else {
      const r = await tick(c.ports);
      assert.equal(r.successorsCreated, point === "prepare" ? 1 : 0, `${point}: ${inspect(r)}`);
      if (point === "execute") {
        assert.equal(r.actionsUsed, 0);
        assert.equal((await resume(c, successor(f.root).id)).outcome, "run_created", "the successor is found by the resume lane");
      }
    }
    invariants(f);
  }
  pass(`T-I13 process death after COMMIT of ${CRASH_POINTS.join(", ")}: lease respected, IN_PROGRESS then EXPIRED, one successor each`);
}

async function i14() {
  await reset();
  const c = connect(), p = c.ports, f = ready(340);
  const first = (await p.beginPreparation(ws, f.root)).attemptId!;
  expire("preparation", first);
  assert.equal((await p.beginPreparation(ws, f.root)).disposition, "EXPIRED");
  const stored = await p.prepare(ws, f.root, first);
  assert.deepEqual(stored.reasonCodes, ["PREPARATION_LEASE_EXPIRED"]);
  assert.deepEqual(await p.reportPreparationError(ws, f.root, first), await p.reportPreparationError(ws, f.root, first));
  assert.equal(retries(f.root), 1);
  duePrep(f.root);
  const second = (await p.beginPreparation(ws, f.root)).attemptId!;
  await p.reportPreparationError(ws, f.root, first);
  assert.equal(retries(f.root), 1, "an old report never charges a newer token");
  assert.equal((await p.prepare(ws, f.root, second)).disposition, "created");
  // an execution token that expires while the service holds it
  const lapsing = await tick(after(p, "beginAttempt", (begun) => expire("continuation", begun.attemptId!)));
  assert.deepEqual([lapsing.executions, lapsing.successorsCreated, state(f.root).consecutive_temporary_count], [{ RETRY_LATER: 1 }, 0, 2]);
  const old = q(`select id from backlink_auto_contact_continuation_attempts where predecessor_decision_id=${lit(f.root)}`);
  const replay = await p.execute(ws, f.root, old);
  assert.deepEqual(replay.reasonCodes, ["ATTEMPT_LEASE_EXPIRED"]);
  await p.reportExecutionError(ws, f.root, old); await p.reportExecutionError(ws, f.root, old);
  assert.equal(state(f.root).consecutive_temporary_count, 2, "one charge per token");
  due(f.root);
  assert.equal((await tick(p)).successorsCreated, 1);
  assert.deepEqual(await p.execute(ws, f.root, old), replay, "late replay returns the stored answer");
  invariants(f);
  assert.equal((await rejection(p.execute(ws, f.root, randomUUID()))).databaseCode, "CONTINUATION_ATTEMPT_NOT_FOUND");
  assert.equal((await rejection(p.reportExecutionError(ws, f.root, randomUUID()))).databaseCode, "CONTINUATION_ATTEMPT_NOT_FOUND");
  assert.equal((await rejection(p.reportPreparationError(ws, f.root, randomUUID()))).databaseCode, "CONTINUATION_PREPARATION_ATTEMPT_NOT_FOUND");
  pass("T-I14 expired tokens, duplicate reports and late replays are idempotent; unknown tokens are refused with a constant code");
}

async function i15() {
  await reset();
  const fixtures = [ready(351), ready(352), ready(353)];
  const one = connect(), two = connect();
  const results = await Promise.all([tick(one.ports), tick(two.ports)]);
  for (const f of fixtures) assert.ok(successors(f.root) <= 1);
  for (const r of results) assert.deepEqual([r.tokenAnomalies, r.aborted, r.workspacesFailed], [0, false, 0], inspect(r));
  console.log(`INFO concurrent ticks: ${JSON.stringify(results.map((r) => ({ preparationBegins: r.preparationBegins, preparations: r.preparations, executions: r.executions, errors: r.errorCodes })))}`);
  for (let i = 0; i < 6 && fixtures.some((f) => successors(f.root) === 0); i++) {
    for (const f of fixtures) { duePrep(f.root); due(f.root); }
    await Promise.all([tick(one.ports), tick(two.ports)]);
  }
  fixtures.forEach(invariants);
  assert.equal(q("select count(*) from backlink_auto_contact_decisions where supersedes_decision_id is not null"), "3");
  // forced overlap: both ticks hold the SAME work list before either acquires, so the SQL token protocol must arbitrate
  for (const lane of ["preparation", "prepared"] as const) {
    await reset();
    const raced = lane === "preparation" ? [ready(354), ready(355), ready(356)] : [ready(357), ready(358), ready(359)];
    const left = connect(), right = connect();
    if (lane === "prepared") for (const f of raced) await prepareDirectly(left, f);
    let arrived = 0, release!: () => void;
    const both = new Promise<void>((done) => { release = done; });
    const barrier = async () => { if (++arrived === 2) release(); await both; };
    // the barrier applies to the raced workspace only; the other one goes straight to the real functions
    const view = (c: Connection): AutoContactContinuationPorts => lane === "preparation"
      ? { ...c.ports, discover: async (w, limit) => { if (w !== ws) return c.ports.discover(w, limit); await barrier(); return raced.map((f) => ({ decisionId: f.root, disposition: "ELIGIBLE" as const })); } }
      : { ...c.ports, listContinuationCandidates: async (w, limit) => { const listed = await c.ports.listContinuationCandidates(w, limit); if (w === ws) { assert.equal(listed.length, 3); await barrier(); } return listed; } };
    const pair = await Promise.all([tick(view(left)), tick(view(right))]);
    assert.equal(arrived, 2);
    for (const r of pair) assert.deepEqual([r.tokenAnomalies, r.aborted, r.workspacesFailed], [0, false, 0], inspect(r));
    console.log(`INFO forced ${lane} race: ${JSON.stringify(pair.map((r) => ({ preparationBegins: r.preparationBegins, preparations: r.preparations, executionBegins: r.executionBegins, executions: r.executions, errors: r.errorCodes })))}`);
    for (const f of raced) {
      assert.ok(successors(f.root) <= 1);
      assert.ok(tokens("preparation", f.root, true) <= 1 && tokens("continuation", f.root, true) === 0);
    }
    for (let i = 0; i < 6 && raced.some((f) => successors(f.root) === 0); i++) {
      for (const f of raced) { duePrep(f.root); due(f.root); }
      await tick(left.ports);
    }
    raced.forEach(invariants);
    assert.equal(q("select count(*) from backlink_auto_contact_decisions where supersedes_decision_id is not null"), "3");
  }
  pass("T-I15 concurrent ticks on separate connections, free and forced onto the same work: exactly one successor, exclusion and continuation per decision");
}

async function i16() {
  const unproven = (f: Fixture) => {
    assert.equal(retries(f.root), 0, "nothing debited");
    assert.equal(tokens("preparation", f.root, true), 1, "token left open");
    assert.equal(q(`select count(*) from backlink_auto_contact_continuation_notices where decision_id=${lit(f.root)} and reason='PREPARATION_ADMISSIBILITY_UNPROVEN' and category='repairable'`), "1");
  };
  const recovers = async (c: Connection, f: Fixture) => {
    const token = openToken("preparation", f.root);
    const report = await c.ports.reportPreparationError(ws, f.root, token);
    assert.equal(report.state, "retry_scheduled");
    assert.deepEqual(await c.ports.reportPreparationError(ws, f.root, token), report);
    assert.equal(retries(f.root), 1, "charged exactly once, once provable");
  };
  // path 1: begin after lease expiry
  await reset();
  let c = connect(), f = ready(361);
  expire("preparation", (await c.ports.beginPreparation(ws, f.root)).attemptId!);
  const begins = c.count("beginPreparation");
  await holding(sourceLock(f), async () => {
    const r = await tick(c.ports);
    assert.deepEqual([r.preparationBegins, r.reports, r.admissibilityUnproven, c.count("beginPreparation") - begins], [{ ADMISSIBILITY_UNPROVEN: 1 }, 0, 1, 1], inspect(r));
    unproven(f);
  });
  assert.deepEqual((await tick(c.ports)).preparationBegins, { EXPIRED: 1 });
  assert.equal(retries(f.root), 1);
  // path 2: prepare with an expired lease
  await reset();
  c = connect(); f = ready(362);
  let session = new Session();
  try {
    const r = await tick(after(c.ports, "beginPreparation", async (begun) => { expire("preparation", begun.attemptId!); await session.send(`begin; ${sourceLock(f)}`); }));
    assert.deepEqual([r.preparations, r.reports, r.leaseFallbacks, r.admissibilityUnproven], [{ ADMISSIBILITY_UNPROVEN: 1, unproven: 1 }, 2, 1, 3], inspect(r));
    unproven(f);
  } finally { await session.send("rollback"); await session.close(); }
  await recovers(c, f);
  // path 3: the admissibility check itself raises
  await reset();
  c = connect(); f = ready(363);
  const original = q("select pg_get_functiondef('public._backlink_auto_contact_continuation_check(uuid,uuid)'::regprocedure)");
  try {
    const r = await tick(after(c.ports, "beginPreparation", () => q(`create or replace function public._backlink_auto_contact_continuation_check(p_workspace uuid, p_decision uuid, out o_code text, out o_verification_id uuid, out o_fingerprint text, out o_resume_state text)
      language plpgsql stable security definer set search_path = '' as $x$ begin raise exception 'ALT03_FORCED_CHECK'; end $x$`)));
    assert.deepEqual([r.preparations, r.reports, r.leaseFallbacks], [{ ADMISSIBILITY_UNPROVEN: 1, unproven: 1 }, 2, 1], inspect(r));
    unproven(f);
  } finally { q(original); }
  q("select public._backlink_auto_contact_continuation_assert_acl()");
  await recovers(c, f);
  // path 4: a concurrent write on the resume state, resolved while the service still holds the token
  await reset();
  c = connect(); f = ready(364);
  session = new Session();
  let waits = 0, committed = false;
  try {
    const hooked = after(c.ports, "beginPreparation", () => session.send(`begin; set local session_replication_role=replica; update backlink_auto_contact_decision_resumes set state=state where decision_id=${lit(f.root)}`));
    const r = await tick({ ...hooked, prepare: async () => { throw new AutoContactPostgresError("AUTO_CONTACT_PG_QUERY_FAILED", { sqlState: "57014" }); } },
      { sleep: async () => { if (++waits === 2) { await session.send("commit"); committed = true; } } });
    assert.deepEqual([r.preparations, r.reports, r.admissibilityUnproven, r.leaseFallbacks], [{ "reported:retry_scheduled": 1 }, 3, 2, 0], inspect(r));
  } finally { if (!committed) await session.send("rollback"); await session.close(); }
  assert.deepEqual([retries(f.root), tokens("preparation", f.root, true)], [1, 0]);
  pass("T-I16 ADMISSIBILITY_UNPROVEN on its four paths (begin after expiry, expired prepare, raising check, concurrent resume write): token open, no debit, bounded reports, single later debit");
}

function seedSecondWorkspace() {
  const definition = q("select pg_get_functiondef('public.__mk(integer,text,interval)'::regprocedure)");
  const copy = definition.replace("public.__mk(", "public.__mk2(").replaceAll(ws, ws2)
    .replaceAll(places[ws].domain, places[ws2].domain).replaceAll(places[ws].opportunity, places[ws2].opportunity)
    .replaceAll("50000000-0000-4000-8000-000000000001", "50000000-0000-4000-8000-000000000002");
  assert.ok(copy.includes("__mk2(") && !copy.includes(ws));
  q(copy);
  q(`insert into backlink_domains values (${lit(places[ws2].domain)},${lit(ws2)},null,'fixture.test');
     insert into backlink_opportunities values (${lit(places[ws2].opportunity)},${lit(ws2)},${lit(places[ws2].domain)},null,'https://fixture.test/article','Blog Article','editorial');
     insert into backlink_promotion_applications values ('50000000-0000-4000-8000-000000000002',${lit(ws2)},${lit(places[ws2].domain)},${lit(places[ws2].opportunity)})`);
}
async function i17() {
  await reset();
  let c = connect();
  const a = ready(371), b = ready(971, ws2);
  const both = await tick(c.ports);
  assert.equal(both.successorsCreated, 2, inspect(both));
  invariants(a); invariants(b);
  for (const f of [a, b]) {
    const next = successor(f.root);
    assert.equal(next.workspace_id, f.w);
    assert.equal(next.selected_contact_id, f.contacts[1]);
    assert.equal(q(`select count(*) from backlink_contact_exclusions where workspace_id<>${lit(f.w)} and contact_id in (${f.contacts.map(lit).join(",")})`), "0");
  }
  assert.equal((await c.ports.beginPreparation(ws2, a.root)).disposition, "NOT_FOUND");
  assert.equal((await rejection(c.ports.beginAttempt(ws2, a.root))).databaseCode, "CONTINUATION_NOT_PREPARED");
  assert.ok((await c.ports.listStops(ws2, 100, "0")).every((n) => n.decisionId !== a.root));
  // contention across workspaces: a write held in B makes the writer of A give up, twice, then the tick stops acquiring
  await reset();
  c = connect();
  const queued = [ready(372), ready(373), ready(374)], other = ready(972, ws2);
  for (const f of [...queued, other]) await prepareDirectly(c, f);
  c.calls.length = 0;
  await holding(`update backlink_contacts set archived_at=archived_at where id=${lit(other.contacts[0])}`, async () => {
    const r = await tick(c.ports);
    assert.deepEqual([r.executions, r.circuitBreakerTrips, r.actionsUsed], [{ RETRY_LATER: 2 }, 1, 2], inspect(r));
  });
  assert.deepEqual(queued.map((f) => state(f.root).consecutive_temporary_count), [1, 1, 0], "the third one was never acquired");
  assert.ok(c.calls.filter((x) => x[0] === "beginAttempt").every((x) => x[1] === ws));
  assert.deepEqual(c.calls.filter((x) => x[0] === "listStops").map((x) => x[1]), [ws, ws2]);
  for (const f of queued) due(f.root);
  assert.equal((await tick(c.ports)).successorsCreated, 4);
  [...queued, other].forEach(invariants);
  pass("T-I17 workspaces are isolated; contention from another workspace is debited by SQL and trips the breaker after two");
}

async function i18() {
  const fault = (table: string, when: string, event: string, code: string) => q(`create function public.__alt03_fault() returns trigger language plpgsql security definer as $f$ begin if ${when} then raise exception '${code}'; end if; return new; end $f$;
    create trigger __alt03_fault before ${event} on ${table} for each row execute function public.__alt03_fault()`);
  const heal = (table: string) => q(`drop trigger __alt03_fault on ${table}; drop function public.__alt03_fault()`);
  // an error before any token: one call, nothing persisted, the other decision served
  await reset();
  let c = connect();
  const bad = ready(381), good = ready(382);
  fault("backlink_auto_contact_preparation_attempts", `new.predecessor_decision_id=${lit(bad.root)}`, "insert", "ALT03_FORCED_TOKEN");
  try {
    const r = await tick(c.ports);
    assert.deepEqual([r.preTokenErrors, r.errorCodes, r.successorsCreated], [1, { ALT03_FORCED_TOKEN: 1 }, 1], inspect(r));
    assert.equal(c.calls.filter((x) => x[0] === "beginPreparation" && x[2] === bad.root).length, 1);
    assert.deepEqual([tokens("preparation", bad.root), retries(bad.root)], [0, 0]);
    invariants(good);
  } finally { heal("backlink_auto_contact_preparation_attempts"); }
  // a raising discovery page keeps its cursor: the prepared lane and the other workspace are served
  await reset();
  c = connect();
  const prepared = ready(383), elsewhere = ready(983, ws2);
  await prepareDirectly(c, prepared);
  const hidden = ready(384);
  fault("backlink_auto_contact_discovery_cursors", `new.workspace_id=${lit(ws)}`, "update", "ALT03_FORCED_DISCOVERY");
  try {
    for (let i = 0; i < 2; i++) {
      const r = await tick(c.ports);
      assert.deepEqual([r.preTokenErrors, r.errorCodes, r.successorsCreated], [1, { ALT03_FORCED_DISCOVERY: 1 }, i === 0 ? 2 : 0], inspect(r));
    }
    invariants(prepared); invariants(elsewhere);
    assert.equal(tokens("preparation", hidden.root), 0, "behind the faulty page until a durable skip exists (C-02-B-05)");
  } finally { heal("backlink_auto_contact_discovery_cursors"); }
  // N-5: the resume stop notice raises; the resume call persists nothing, the continuation lanes are unaffected
  await reset();
  c = connect();
  const stopped = fixture(385), served = ready(386);
  q(`insert into backlink_email_suppressions select workspace_id,email_normalized from backlink_contacts where id=${lit(stopped.contacts[0])}`);
  fault("backlink_auto_contact_continuation_notices", `new.decision_id=${lit(stopped.root)}`, "insert", "ALT03_FORCED_NOTICE");
  try {
    assert.equal((await rejection(resume(c, stopped.root))).databaseCode, "ALT03_FORCED_NOTICE");
    assert.equal(q(`select count(*) from backlink_auto_contact_decision_resumes where decision_id=${lit(stopped.root)}`), "0");
    assert.equal((await tick(c.ports)).successorsCreated, 1);
    assert.equal((await resume(c, successor(served.root).id)).outcome, "run_created");
  } finally { heal("backlink_auto_contact_continuation_notices"); }
  q("select public._backlink_auto_contact_continuation_assert_acl()");
  pass("T-I18 (B-03 scope) trigger error, error before a token and faulty discovery page: one call each, nothing persisted, other lanes served");
}

async function run() {
  if (!/^\/private\/tmp\/norixo-auto-orch\.[^/]+\/socket$/.test(socket)) throw new Error("AUTHORIZED_DISPOSABLE_INSTANCE_REQUIRED");
  const foreign = Object.keys(process.env).filter((k) => /^PG|DATABASE|SUPABASE|KEY|TOKEN|SECRET|PASSWORD/.test(k) && !k.startsWith("ALT03_"));
  assert.deepEqual(foreign, [], "no inherited connection target or secret");
  assert.equal(q("show listen_addresses"), "");
  assert.ok(q("show data_directory").startsWith(socket.slice(0, -"/socket".length)));
}

async function main() {
  const [mode, argument] = process.argv.slice(2);
  if (mode == null) return launch();
  await run();
  if (mode === "crash-child") return crashChild(argument!);
  assert.equal(mode, "run");
  seedSecondWorkspace();
  const keep = new Set(["workspaces", "automation_workspace_controls", "backlink_domains", "backlink_opportunities", "backlink_promotion_applications"]);
  const names = j<string[]>("select jsonb_agg(tablename order by tablename) from pg_tables where schemaname='public'").filter((t) => !keep.has(t));
  for (const t of names) assert.equal(q(`select count(*) from public.${t}`), "0", `${t} starts empty`);
  emptyTables = names;
  try {
    for (const scenario of [i05, i06, i07i08, i09, i10, i11, i12, i13, i14, i15, i16, i17, i18]) await scenario();
    await reset();
    console.log(`ALT03 integration validation completed: ${passed.length}/14`);
  } finally {
    await Promise.allSettled(opened.splice(0).map((database) => database.close()));
  }
}
main().catch((error: unknown) => { console.error(error); process.exitCode = 1; });
