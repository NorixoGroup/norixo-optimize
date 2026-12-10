/** AUTO-CONTACT-ALT-01-C-02-B-02: dedicated PostgreSQL access and ORCH ports. T-U01-T-U03 and T-I01-T-I04.
 * `unit` (default): no database, a scripted pool.
 * `integration`: ONLY through scripts/backlink-auto-contact-production-ports-postgres-harness.sh (disposable PostgreSQL 16,
 * private socket, port 55432, no TCP, synthetic data). Writer and evaluator calls go through the REAL ports over `pg`;
 * runs, tasks and controls go through the REAL repositories on a psql transport under service_role.
 */
import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { inspect, promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { Client, type PoolConfig } from "pg";
import {
  AUTO_CONTACT_EVALUATOR_ROLE, AUTO_CONTACT_WRITER_ROLE, AutoContactPostgresError, createAutoContactPostgres,
  readAutoContactPostgresConfig, type AutoContactPool, type AutoContactPoolClient, type AutoContactPostgres,
  type AutoContactPostgresConfig,
} from "../lib/automation/backlink-auto-contact-postgres";
import { SUPABASE_ROOT_CA_2021_PEM } from "../lib/automation/supabase-root-ca";
import { createAutoContactPostgresPorts } from "../lib/automation/backlink-auto-contact-postgres-ports";
import {
  autoContactSelectionResumeRunKey, resumeAutoContactDecision, runBacklinkAutoContactSelectionTick, selectContactAutomatically,
  type AutoContactSelectionPorts, type AutoContactWriterResult,
} from "../lib/automation/backlink-auto-contact-selection-service";
import { createOrGetAutomationRun } from "../lib/automation/repositories/automationRunsRepository";
import { createOrGetAutomationTask } from "../lib/automation/repositories/automationTasksRepository";
import { listAutomationWorkspaceControlsForBacklinkAutonomy } from "../lib/automation/repositories/automationWorkspaceControlsRepository";
import type { BacklinkRepositoryClient } from "../lib/backlinks/repositories/repositoryClient";

const writerRole = AUTO_CONTACT_WRITER_ROLE, evaluatorRole = AUTO_CONTACT_EVALUATOR_ROLE;
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const passed: string[] = [];
const pass = (label: string) => { passed.push(label); console.log(`PASS ${label}`); };

async function failure(promise: Promise<unknown>): Promise<AutoContactPostgresError> {
  try { await promise; } catch (error) { assert.ok(error instanceof AutoContactPostgresError, inspect(error)); return error; }
  return assert.fail("expected a failure");
}

// ---------------------------------------------------------------------------------------------------------------- unit
type Script = (text: string, values: unknown[], role: string) => { rows?: Record<string, unknown>[]; command?: string } | undefined;
const goodIdentity = (role: string) => ({ session_identity: role, current_identity: role, rolsuper: false, rolbypassrls: false, rolcreaterole: false, rolcreatedb: false, rolreplication: false });
function scripted(script: Script = () => undefined, connectError?: () => unknown) {
  const log: string[] = [], configs: PoolConfig[] = [], released: boolean[] = [];
  let ended = 0, created = 0;
  const createPool = (config: PoolConfig): AutoContactPool => {
    configs.push(config);
    const role = String(config.application_name);
    let client: AutoContactPoolClient | null = null;
    return {
      on: () => undefined,
      end: async () => { ended++; },
      connect: async () => {
        if (connectError) throw connectError();
        if (client == null) {
          created++;
          client = {
            on: () => undefined,
            release: (destroy?: boolean) => { released.push(Boolean(destroy)); if (destroy) client = null; },
            query: async (text: string, values: unknown[] = []) => {
              const word = text.startsWith("select session_user") ? "identity" : text.startsWith("select pg_catalog.set_config") ? "timeouts" : text.split(" ")[0] === "select" ? "rpc" : text;
              log.push(word);
              const answer = script(text, values, role);
              if (answer) return { rows: answer.rows ?? [], command: answer.command };
              if (word === "identity") return { rows: [goodIdentity(role)] };
              return { rows: [], command: text === "commit" ? "COMMIT" : undefined };
            },
          };
        }
        return client;
      },
    };
  };
  return { createPool, log, configs, released, ended: () => ended, created: () => created };
}
const SECRET = "S3NTINEL-pw-91c2", EMAIL = "sentinel.person@fixture.test", TOKEN = "7f9d1c1e-5e55-4c11-9d77-5e471ae10000";
const env = (writer?: string, evaluator?: string) => ({ BACKLINK_AUTO_CONTACT_WRITER_DATABASE_URL: writer, BACKLINK_AUTO_CONTACT_EVALUATOR_DATABASE_URL: evaluator });
const url = (user: string, extra = "", password: string = SECRET, host = "db.fixture.invalid") => `postgresql://${user}:${password}@${host}:6543/postgres${extra}`;
function enabledConfig(): AutoContactPostgresConfig {
  const result = readAutoContactPostgresConfig(env(url(writerRole), url(evaluatorRole)));
  assert.equal(result.status, "enabled");
  return (result as Extract<typeof result, { status: "enabled" }>).config;
}
function portsOver(rows: Record<string, unknown>[]) {
  const fake = scripted((text) => (/ from public\.|public\.evaluate_/.test(text) ? { rows } : undefined));
  const database = createAutoContactPostgres(enabledConfig(), { createPool: fake.createPool });
  return { fake, ports: createAutoContactPostgresPorts(database), database };
}

async function mapping() {
  const u = [id(1), id(2), id(3), id(4), id(5), id(6)];
  const at = "2026-12-05T10:00:00.123456+00:00";
  const written: AutoContactWriterResult = { decisionId: u[0]!, disposition: "created", outcome: "AUTO_SELECTED", snapshotDigest: "d", reasonCodes: ["A"] };
  type Case = [string, (ports: ReturnType<typeof createAutoContactPostgresPorts>) => Promise<unknown>, Record<string, unknown>[], unknown, Record<string, unknown>[][]];
  const readyRow = { status: "READY", source_autonomy_run_id: u[0], source_resolution_task_id: u[1], promotion_application_id: u[2], domain_id: u[3], opportunity_id: u[4], selected_contact_id: u[5] };
  const writerRow = { decision_id: u[0], disposition: "created", outcome: "AUTO_SELECTED", snapshot_digest: "d", reason_codes: ["A"] };
  const attemptRow = { state: "retry_scheduled", next_attempt_at: at, attempt_count: 2, effective_decision_kind: null, effective_decision_id: null };
  const supervisionRow = { decision_id: u[0], supervision_reason: "CANONICAL_INCONSISTENCY_PERSISTENT", supervision_since: at, consecutive_temporary_count: 5, next_attempt_at: null, last_reason_codes: ["CANONICAL_READ_FAILED"] };
  const cases: Case[] = [
    ["listCandidates", (p) => p.listCandidates(u[0]!, 5), [{ source_resolution_task_id: u[1], source_autonomy_run_id: u[2] }],
      [{ sourceResolutionTaskId: u[1], sourceAutonomyRunId: u[2] }], [[{ source_resolution_task_id: "x", source_autonomy_run_id: u[2] }]]],
    ["evaluate", (p) => p.evaluate(u[0]!, u[1]!), [{ result: { outcome: "DEFERRED" } }], { outcome: "DEFERRED", snapshotDigest: null },
      [[{ result: { outcome: "MAYBE" } }], [{ result: null }], []]],
    ["record", (p) => p.record(u[0]!, u[1]!, "k", null), [writerRow], written,
      [[{ ...writerRow, disposition: "accepted" }], [{ ...writerRow, outcome: "OTHER" }], [{ ...writerRow, decision_id: null }], [{ ...writerRow, reason_codes: [1] }], [writerRow, writerRow]]],
    ["recordAttempt", (p) => p.recordAttempt(u[0]!, u[1]!, written), [attemptRow],
      { state: "retry_scheduled", nextAttemptAt: at, attemptCount: 2, effectiveDecisionKind: null, effectiveDecisionId: null },
      [[{ ...attemptRow, state: "queued" }], [{ ...attemptRow, attempt_count: "2" }], [{ ...attemptRow, effective_decision_kind: "robot" }], []]],
    ["listDecisionsForResume", (p) => p.listDecisionsForResume(u[0]!, 5), [{ decision_id: u[1] }], [u[1]], [[{ decision_id: null }]]],
    ["beginResume READY", (p) => p.beginResume(u[0]!, u[1]!), [readyRow],
      { status: "READY", sourceAutonomyRunId: u[0], sourceResolutionTaskId: u[1], promotionApplicationId: u[2], domainId: u[3], opportunityId: u[4], selectedContactId: u[5] },
      [[{ ...readyRow, selected_contact_id: null }], [{ ...readyRow, status: "GO" }]]],
    ["beginResume RESUMED", (p) => p.beginResume(u[0]!, u[1]!), [{ status: "RESUMED", resume_run_id: u[0], resume_task_id: u[1] }],
      { status: "RESUMED", resumeRunId: u[0], resumeTaskId: u[1] }, [[{ status: "RESUMED", resume_run_id: null, resume_task_id: u[1] }]]],
    ...(["IN_PROGRESS", "NOT_DUE", "RETRY_SCHEDULED", "REFUSED", "ALTERNATIVE_REQUIRED", "NOT_FOUND"].map((status): Case => [
      `beginResume ${status}`, (p) => p.beginResume(u[0]!, u[1]!), [{ status, reason_codes: ["R"], next_attempt_at: null }],
      { status, reasonCodes: ["R"], nextAttemptAt: null }, [[{ status, reason_codes: null }], [{ status: status.toLowerCase(), reason_codes: [] }]]])),
    ["completeResume", (p) => p.completeResume(u[0]!, u[1]!, u[2]!, u[3]!), [{ status: "RESUMED", resume_run_id: u[2], resume_task_id: u[3] }],
      { status: "RESUMED", runId: u[2], taskId: u[3] },
      [[{ status: "DONE", resume_run_id: u[2], resume_task_id: u[3] }], [{ status: "RESUMED", resume_run_id: u[4], resume_task_id: u[3] }]]],
    ["recordResumeError", (p) => p.recordResumeError(u[0]!, u[1]!), [{ resume_state: "retry_scheduled", next_attempt_at: at }],
      { state: "retry_scheduled", nextAttemptAt: at }, [[{ resume_state: "lost" }]]],
    ["listResumeSupervision", (p) => p.listResumeSupervision(u[0]!, 5), [supervisionRow],
      [{ decisionId: u[0], supervisionReason: "CANONICAL_INCONSISTENCY_PERSISTENT", supervisionSince: at, consecutiveTemporaryCount: 5, nextAttemptAt: null, reasonCodes: ["CANONICAL_READ_FAILED"] }],
      [[{ ...supervisionRow, consecutive_temporary_count: -1 }]]],
  ];
  let refused = 0;
  for (const [label, invoke, rows, expected, invalid] of cases) {
    const ok = portsOver(rows);
    assert.deepEqual(await invoke(ok.ports), expected, label);
    assert.deepEqual(ok.fake.log, ["identity", "begin isolation level read committed", "timeouts", "rpc", "commit"], `${label}: one complete transaction`);
    assert.equal(ok.fake.configs.length, 1, `${label}: only the required login connects`);
    assert.equal(ok.fake.configs[0]!.application_name, label === "evaluate" ? evaluatorRole : writerRole, label);
    for (const bad of invalid) {
      const closed = portsOver(bad);
      assert.equal((await failure(invoke(closed.ports))).code, "AUTO_CONTACT_PG_CONTRACT_VIOLATION", `${label}: ${JSON.stringify(bad)}`);
      assert.deepEqual(closed.fake.log.slice(-1), ["rollback"], `${label}: never committed`);
      assert.deepEqual(closed.fake.released, [false], `${label}: client released`);
      refused++;
    }
  }
  const sources = readFileSync("lib/automation/backlink-auto-contact-postgres-ports.ts", "utf8");
  assert.ok(!/set\s+role|service_role/i.test(sources.replace(/\/\*[\s\S]*?\*\//g, "")));
  pass(`T-U01 ${cases.length} response mappings; ${refused} answers outside the contract fail closed and roll back`);
}

async function configuration() {
  const disabled = (writer: string | undefined, evaluator: string | undefined, reason: string) => {
    const result = readAutoContactPostgresConfig(env(writer, evaluator));
    assert.deepEqual(result, { status: "disabled", reason });
  };
  const w = url(writerRole), e = url(evaluatorRole);
  disabled(undefined, undefined, "WRITER_URL_MISSING"); disabled("   ", e, "WRITER_URL_MISSING"); disabled(w, undefined, "EVALUATOR_URL_MISSING"); disabled(w, "", "EVALUATOR_URL_MISSING");
  disabled("[SENSITIVE]", e, "WRITER_URL_MASKED"); disabled("********", e, "WRITER_URL_MASKED"); disabled(w, url(evaluatorRole, "", "********"), "EVALUATOR_URL_MASKED");
  disabled(url(writerRole, "", "[YOUR-PASSWORD]"), e, "WRITER_URL_MASKED"); disabled(url(writerRole, "", "%5BSENSITIVE%5D"), e, "WRITER_URL_MASKED");
  for (const bad of ["not a url", `https://${writerRole}:${SECRET}@db.fixture.invalid/postgres`, `postgresql://${writerRole}@db.fixture.invalid/postgres`,
    `postgresql://:${SECRET}@db.fixture.invalid/postgres`, `postgresql://${writerRole}:${SECRET}@db.fixture.invalid`, url(writerRole, "", SECRET, "%2Fprivate%2Ftmp"),
    url(writerRole, "?host=/private/tmp"), url(writerRole, "?options=-c%20role%3Dx"), url(writerRole, "?ssl=false"), url(writerRole, "#x"), url(writerRole, "", "%E0%A4%A")])
    disabled(bad, e, "WRITER_URL_INVALID");
  for (const mode of ["disable", "allow", "prefer", "no-verify", ""]) disabled(url(writerRole, `?sslmode=${mode}`), e, "WRITER_TLS_UNSAFE");
  for (const login of ["service_role", "postgres", "postgres.projectref", "service_role.projectref", "supabase_admin", "anon", "authenticated", "authenticator"]) {
    disabled(url(login), e, "WRITER_LOGIN_FORBIDDEN"); disabled(w, url(login), "EVALUATOR_LOGIN_FORBIDDEN");
  }
  disabled(w, w, "IDENTITIES_IDENTICAL"); disabled(w, url(writerRole, "?sslmode=require", "other"), "IDENTITIES_IDENTICAL");
  // no fallback: the service key and a generic database URL never enable the step
  assert.deepEqual(readAutoContactPostgresConfig({ SUPABASE_SERVICE_ROLE_KEY: SECRET, DATABASE_URL: w, NEXT_PUBLIC_SUPABASE_URL: "https://fixture.invalid" }), { status: "disabled", reason: "WRITER_URL_MISSING" });
  for (const extra of ["", "?sslmode=require", "?sslmode=verify-ca", "?sslmode=verify-full"])
    assert.equal(readAutoContactPostgresConfig(env(url(`${writerRole}.projectref`, extra), url(`${evaluatorRole}.projectref`, extra))).status, "enabled", extra);

  // the effective driver parameters, under hostile PG* variables
  const fake = scripted();
  const database = createAutoContactPostgres(enabledConfig(), { createPool: fake.createPool });
  assert.equal(fake.configs.length, 0, "no pool before the first transaction");
  await database.writer(async () => 1); await database.evaluator(async () => 2);
  const saved = { ...process.env };
  try {
    Object.assign(process.env, { PGHOST: "elsewhere.invalid", PGUSER: "postgres", PGPASSWORD: "other", PGSSLMODE: "no-verify", PGDATABASE: "other", PGPORT: "1" });
    for (const [index, role] of [writerRole, evaluatorRole].entries()) {
      const effective = (new Client(fake.configs[index]!) as unknown as { connectionParameters: Record<string, unknown> }).connectionParameters;
      const ssl = effective.ssl as { rejectUnauthorized?: boolean; ca?: string[]; checkServerIdentity?: unknown };
      assert.deepEqual([effective.host, effective.port, effective.user, effective.database], ["db.fixture.invalid", 6543, role, "postgres"]);
      assert.equal(ssl.rejectUnauthorized, true);
      assert.ok(Array.isArray(ssl.ca) && ssl.ca.includes(SUPABASE_ROOT_CA_2021_PEM), "embedded Supabase root is trusted");
      assert.equal(ssl.checkServerIdentity, undefined, "default host name verification is kept");
      assert.equal(typeof effective.password, "function");
      assert.equal(fake.configs[index]!.max, 1);
    }
  } finally { process.env = saved; }
  assert.throws(() => createAutoContactPostgres({ writer: enabledConfig().writer, evaluator: enabledConfig().writer }), /AUTO_CONTACT_PG_INVALID_OPTIONS/);
  assert.throws(() => createAutoContactPostgres(enabledConfig(), { statementTimeoutMs: 0 }), /AUTO_CONTACT_PG_INVALID_OPTIONS/);
  assert.throws(() => createAutoContactPostgres(enabledConfig(), { statementTimeoutMs: 600_000 }), /AUTO_CONTACT_PG_INVALID_OPTIONS/);
  await database.close();
  pass("T-U02 missing, masked, unsafe, forbidden or identical logins disable the step; full TLS verification; no fallback; lazy pools");
}

async function transactions() {
  const run = async (script: Script, work: Parameters<AutoContactPostgres["writer"]>[0] = (q) => q("select 1"), connectError?: () => unknown) => {
    const fake = scripted(script, connectError);
    const database = createAutoContactPostgres(enabledConfig(), { createPool: fake.createPool });
    const error = await failure(database.writer(work));
    return { fake, error, database };
  };
  const serverError = (code: string, message: string) => Object.assign(new Error(message), { severity: "ERROR", code, detail: `${EMAIL} ${TOKEN}` });
  const throwing = (match: string, error: unknown): Script => (text) => { if (text.startsWith(match)) throw error; return undefined; };

  let r = await run(throwing("select 1", serverError("P0001", "AUTO_CONTACT_RESUME_CHAIN_INVALID")));
  assert.deepEqual([r.error.code, r.error.sqlState, r.error.databaseCode, r.error.commitOutcome], ["AUTO_CONTACT_PG_QUERY_FAILED", "P0001", "AUTO_CONTACT_RESUME_CHAIN_INVALID", "not_committed"]);
  assert.deepEqual([r.fake.log.at(-1), r.fake.released], ["rollback", [false]]);
  r = await run(throwing("select 1", Object.assign(new Error(`read ECONNRESET ${url(writerRole)}`), { code: "EPIPE" })));
  assert.deepEqual([r.error.sqlState, r.fake.log.includes("rollback"), r.fake.released], [null, false, [true]], "unknown connection state: destroyed");
  r = await run((text) => { if (text === "select 1") throw serverError("P0001", "X_Y"); if (text === "rollback") throw new Error("broken"); return undefined; });
  assert.deepEqual(r.fake.released, [true], "failed rollback destroys the client");
  r = await run(() => undefined, async () => { throw new Error(`${SECRET} ${EMAIL}`); });
  assert.deepEqual([r.error.code, r.fake.log.at(-1), r.fake.released], ["AUTO_CONTACT_PG_UNEXPECTED", "rollback", [false]]);
  r = await run(throwing("commit", Object.assign(new Error("socket hang up"), { code: "ECONNRESET" })));
  assert.deepEqual([r.error.code, r.error.commitOutcome, r.fake.released], ["AUTO_CONTACT_PG_COMMIT_FAILED", "unknown", [true]]);
  r = await run((text) => (text === "commit" ? { command: "ROLLBACK" } : undefined));
  assert.equal(r.error.code, "AUTO_CONTACT_PG_TRANSACTION_ABORTED");
  for (const identity of [{ current_identity: "service_role" }, { session_identity: "other" }, { rolsuper: true }, { rolbypassrls: true }, { rolcreaterole: true }, { rolreplication: true }]) {
    r = await run((text, _v, role) => (text.startsWith("select session_user") ? { rows: [{ ...goodIdentity(role), ...identity }] } : undefined));
    assert.deepEqual([r.error.code, r.fake.log, r.fake.released], ["AUTO_CONTACT_PG_IDENTITY_MISMATCH", ["identity"], [true]], JSON.stringify(identity));
  }
  r = await run(() => undefined, undefined, () => Object.assign(new Error(`getaddrinfo ENOTFOUND ${url(writerRole)}`), { code: "ENOTFOUND" }));
  assert.deepEqual([r.error.code, r.error.sqlState, r.fake.released], ["AUTO_CONTACT_PG_CONNECTION_FAILED", null, []]);

  const fake = scripted();
  const database = createAutoContactPostgres(enabledConfig(), { createPool: fake.createPool });
  let leaked: ((sql: string) => Promise<unknown>) | null = null;
  await database.writer(async (q) => { leaked = q; }); await database.writer(async () => 1);
  assert.equal(fake.log.filter((x) => x === "identity").length, 1, "identity verified once per physical connection");
  assert.equal((await failure(leaked!("select 2"))).code, "AUTO_CONTACT_PG_CLOSED", "a query handle dies with its transaction");
  await database.close(); await database.close();
  assert.equal(fake.ended(), 1, "only the opened pool is ended, once");
  assert.equal((await failure(database.writer(async () => 1))).code, "AUTO_CONTACT_PG_CLOSED");
  const unused = scripted();
  await createAutoContactPostgres(enabledConfig(), { createPool: unused.createPool }).close();
  assert.equal(unused.configs.length, 0);
}

async function leaks() {
  await transactions();
  const secrets = [SECRET, EMAIL, TOKEN, "db.fixture.invalid", "postgresql://"];
  const clean = (value: unknown, label: string) => {
    const rendered = inspect(value, { depth: 20, showHidden: true }) + JSON.stringify(value) + (value instanceof Error ? String(value.stack) + value.message : "");
    for (const secret of secrets) assert.ok(!rendered.includes(secret), `${label} leaks ${secret}`);
  };
  const printed: unknown[] = [];
  const original = { log: console.log, error: console.error, warn: console.warn, info: console.info, debug: console.debug };
  try {
    for (const key of Object.keys(original) as (keyof typeof original)[]) console[key] = (...a: unknown[]) => { printed.push(a); };
    const fake = scripted((text) => {
      if (text.includes("public.")) throw Object.assign(new Error(`duplicate key (${EMAIL}) token ${TOKEN} ${url(writerRole)}`), { severity: "ERROR", code: "23505", detail: EMAIL, where: TOKEN });
      return undefined;
    });
    const database = createAutoContactPostgres(enabledConfig(), { createPool: fake.createPool });
    const ports = createAutoContactPostgresPorts(database);
    const error = await failure(ports.completeResume(TOKEN, TOKEN, TOKEN, TOKEN));
    assert.deepEqual([error.sqlState, error.databaseCode, error.cause], ["23505", null, undefined]);
    clean(error, "server error"); clean(database, "database handle"); clean(ports, "ports");
    // the REAL driver, never connected anywhere: the pool object does not display the password
    const real = createAutoContactPostgres(enabledConfig(), { createPool: (config) => { const c = new Client(config); assert.ok(!inspect(c, { depth: 6 }).includes(SECRET)); throw new Error(SECRET); } });
    clean(await failure(real.writer(async () => 1)), "pool creation error");
    clean(readAutoContactPostgresConfig(env(url(writerRole, "?sslmode=disable"), url(evaluatorRole))), "disabled reason");
    await database.close();
  } finally { Object.assign(console, original); }
  assert.deepEqual(printed, [], "nothing is printed");
  for (const file of ["lib/automation/backlink-auto-contact-postgres.ts", "lib/automation/backlink-auto-contact-postgres-ports.ts"])
    assert.ok(!/console\.|process\.std/.test(readFileSync(file, "utf8")), `${file} never logs`);
  pass("T-U03 rollback, destruction and release on every failure; errors carry constant codes only; no URL, password, address or token");
}

// --------------------------------------------------------------------------------------------------------- integration
const PSQL = "/usr/local/opt/postgresql@16/bin/psql";
const socket = process.env.ALT02B_SOCKET ?? "";
const ws = id(1), at = "2026-12-02T12:00:00.000Z";
const lit = (v: unknown): string => v == null ? "null" : typeof v === "number" ? String(v) : `'${(typeof v === "object" ? JSON.stringify(v) : String(v)).replaceAll("'", "''")}'`;
const psqlArgs = (user?: string) => ["-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-h", socket, "-p", "55432", "-d", "postgres", ...(user ? ["-U", user] : [])];
const q = (sql: string, user?: string) => execFileSync(PSQL, [...psqlArgs(user), "-c", sql], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
function refusedByServer(sql: string, expected: RegExp, user?: string) {
  const r = spawnSync(PSQL, [...psqlArgs(user), "-c", sql], { encoding: "utf8" });
  assert.notEqual(r.status, 0, sql); assert.match(r.stderr, expected, sql);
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
  then(resolve: (result: { data: unknown; error: unknown }) => unknown) { return Promise.resolve(this.execute(false)).then(resolve); }
}
const client = { from: (table: string) => new Query(table) } as unknown as BacklinkRepositoryClient;
const target = (user: string) => ({ kind: "socket" as const, directory: socket, port: 55432, database: "postgres", user });
const connect = (writer: string = writerRole, evaluator: string = evaluatorRole, options = {}) => createAutoContactPostgres({ writer: target(writer), evaluator: target(evaluator) }, options);
function fullPorts(database: AutoContactPostgres) {
  return {
    ...createAutoContactPostgresPorts(database),
    listWorkspaceControls: (limit: number) => listAutomationWorkspaceControlsForBacklinkAutonomy(client, limit),
    createOrGetRun: (input: Parameters<AutoContactSelectionPorts["createOrGetRun"]>[0]) => createOrGetAutomationRun(client, input),
    createOrGetTask: (input: Parameters<AutoContactSelectionPorts["createOrGetTask"]>[0]) => createOrGetAutomationTask(client, input),
  };
}
const control = { backlinksEnabled: true, disabledReason: null, backlinkAutonomyEnabled: true };
const resume = (ports: AutoContactSelectionPorts, decisionId: string) => resumeAutoContactDecision(ports, { workspaceId: ws, decisionId, control, scheduledAt: at });
const runKey = (d: string) => lit(autoContactSelectionResumeRunKey(d));
const chain = (d: string) => q(`select count(distinct r.id)||'|'||count(k.id)||'|'||coalesce(min(r.id::text),'')||'|'||coalesce(min(k.id::text),'') from automation_runs r left join automation_tasks k on k.run_id=r.id where r.idempotency_key=${runKey(d)}`);
const lifecycle = (d: string) => q(`select coalesce((select state||'|'||coalesce(resume_run_id::text,'')||'|'||coalesce(resume_task_id::text,'') from backlink_auto_contact_decision_resumes where decision_id=${lit(d)}),'NONE')`);
/** test-only time travel past a lease or a backoff */
const due = (d: string) => q(`update backlink_auto_contact_decision_resumes set next_attempt_at=now()-interval '1 second' where decision_id=${lit(d)}`);
async function decide(ports: AutoContactSelectionPorts, n: number) {
  const task = q(`select public.__mk(${n})`);
  const selected = await selectContactAutomatically(ports, { workspaceId: ws, sourceResolutionTaskId: task });
  assert.equal(selected.disposition, "created", JSON.stringify(selected));
  return { task, decision: selected.decisionId! };
}
const backends = () => q(`select count(*) from pg_stat_activity where application_name in (${lit(writerRole)},${lit(evaluatorRole)})`);
async function eventually(read: () => string, expected: string) {
  for (let i = 0; i < 200 && read() !== expected; i++) await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(read(), expected);
}
const lockProbe = "begin; set local lock_timeout='1s'; lock table public.automation_runs, public.automation_tasks in row exclusive mode; rollback";

async function identities() {
  const database = connect();
  for (const [login, role] of [[database.writer, writerRole], [database.evaluator, evaluatorRole]] as const) {
    const [row] = await login((query) => query("select session_user::text s, current_user::text c, current_setting('transaction_isolation') i, current_setting('statement_timeout') t"));
    assert.deepEqual(row, { s: role, c: role, i: "read committed", t: "20s" });
    assert.equal(q(`select string_agg(distinct usename,',') from pg_stat_activity where application_name=${lit(role)}`), role);
  }
  const zero = lit(id(999));
  const writerCalls = [
    `public.list_backlink_auto_contact_selection_candidates(${zero},1)`,
    `public.record_authoritative_backlink_auto_contact_decision(${zero},${zero},'k',null)`,
    `public.record_backlink_auto_contact_selection_attempt(${zero},${zero},'created',null,'[]')`,
    `public.list_backlink_auto_contact_resume_candidates(${zero},1)`,
    `public.begin_backlink_auto_contact_decision_resume(${zero},${zero})`,
    `public.complete_backlink_auto_contact_decision_resume(${zero},${zero},${zero},${zero})`,
    `public.record_backlink_auto_contact_decision_resume_error(${zero},${zero})`,
    `public.list_backlink_auto_contact_resume_supervision(${zero},1)`,
  ];
  const evaluation = `public.evaluate_backlink_contact_selection(${zero},${zero})`;
  for (const call of [...writerCalls, evaluation]) refusedByServer(`set role service_role; select * from ${call}`, /permission denied for function/);
  for (const call of writerCalls) assert.equal((await failure(database.evaluator((query) => query(`select * from ${call}`)))).sqlState, "42501", call);
  assert.equal((await failure(database.writer((query) => query(`select * from ${evaluation}`)))).sqlState, "42501");
  // even the superuser is refused by the session_user guard: only a real connection with the login is accepted
  refusedByServer(`select * from public.list_backlink_auto_contact_resume_candidates(${zero},1)`, /AUTO_CONTACT_ORCHESTRATION_FORBIDDEN/);
  await database.close();

  const mismatch = async (writer: string, evaluator: string = evaluatorRole, code = "AUTO_CONTACT_PG_IDENTITY_MISMATCH") => {
    const other = connect(writer, evaluator);
    assert.equal((await failure(other.writer((query) => query("select 1")))).code, code, writer);
    await other.close();
  };
  await mismatch(q("select current_user"));
  await mismatch(evaluatorRole, writerRole);
  await mismatch("norixo_contact_snapshot_reader");
  await mismatch("service_role", evaluatorRole, "AUTO_CONTACT_PG_CONNECTION_FAILED");
  q("alter role service_role login");
  try { await mismatch("service_role"); } finally { q("alter role service_role nologin"); }
  // a member that BECOMES the writer (SET ROLE at connection start) is not the writer
  q(`create role alt02b_member login; grant ${writerRole} to alt02b_member`);
  const saved = process.env.PGOPTIONS;
  try {
    await mismatch("alt02b_member");
    process.env.PGOPTIONS = `-c role=${writerRole}`;
    await mismatch("alt02b_member");
  } finally {
    if (saved === undefined) delete process.env.PGOPTIONS; else process.env.PGOPTIONS = saved;
    q(`revoke ${writerRole} from alt02b_member; drop role alt02b_member`);
  }
  q(`alter role ${writerRole} bypassrls`);
  try { await mismatch(writerRole); } finally { q(`alter role ${writerRole} nobypassrls`); }
  await eventually(backends, "0");
  pass("T-I01 real session_user per login; writer and evaluator separated; service_role refused on all 9 RPCs; borrowed or privileged identities refused");
}

async function selection() {
  const database = connect(), ports = fullPorts(database);
  const task = q("select public.__mk(1)");
  const tick = () => runBacklinkAutoContactSelectionTick(ports, { scheduledAt: at, env: { BACKLINK_AUTO_CONTACT_SELECTION_ENABLED: "true" } });
  const first = await tick();
  assert.deepEqual(first.selections.map((s) => [s.sourceResolutionTaskId, s.disposition, s.outcome]), [[task, "created", "AUTO_SELECTED"]]);
  const decision = first.selections[0]!.decisionId!;
  assert.equal(q(`select count(*)||'|'||min(producer)||'|'||min(selected_contact_id::text) from backlink_auto_contact_decisions where source_resolution_task_id=${lit(task)}`), `1|${writerRole}|${q("select public.__a(1)")}`);
  assert.equal(q(`select count(*)||'|'||min(state)||'|'||min(attempt_count) from backlink_auto_contact_selection_attempts where source_resolution_task_id=${lit(task)}`), "1|decided|1");
  assert.deepEqual(first.resumes.map((x) => [x.decisionId, x.outcome]), [[decision, "run_created"]]);
  assert.match(chain(decision), /^1\|1\|/);
  assert.equal(q(`select mode||'|'||trigger_source||'|'||coalesce(requested_by::text,'NULL') from automation_runs where idempotency_key=${runKey(decision)}`), "dry_run|internal|NULL");
  const second = await tick();
  assert.deepEqual([second.selections.length, second.resumes.length], [0, 0]);
  // replay of the same source through the real ports
  assert.equal((await selectContactAutomatically(ports, { workspaceId: ws, sourceResolutionTaskId: task })).disposition, "replayed");
  assert.equal(q(`select count(*) from backlink_auto_contact_decisions where source_resolution_task_id=${lit(task)}`), "1");
  await database.close();
  pass("T-I02 ORCH-01 through the real ports: 1 decision, 1 report, 1 dry_run chain; replay creates nothing");
}

const CRASH_POINTS = ["begin", "run", "task", "complete"] as const;
async function crashChild(point: string, decision: string) {
  const database = connect(), ports = fullPorts(database);
  const after = <A extends unknown[], R>(name: string, fn: (...a: A) => Promise<R>) => async (...a: A) => {
    const result = await fn(...a);
    if (name === point) process.exit(70); // the process dies right after the step succeeded
    return result;
  };
  await resume({ ...ports, beginResume: after("begin", ports.beginResume), createOrGetRun: after("run", ports.createOrGetRun),
    createOrGetTask: after("task", ports.createOrGetTask), completeResume: after("complete", ports.completeResume) }, decision);
  process.exit(3);
}

async function resumption() {
  const database = connect(), ports = fullPorts(database);
  let n = 20;
  for (const point of CRASH_POINTS) {
    const { decision } = await decide(ports, ++n);
    const child = spawnSync("node_modules/.bin/tsx", ["scripts/backlink-auto-contact-postgres-ports.test.ts", "crash-child", point, decision], { encoding: "utf8", env: process.env });
    assert.equal(child.status, 70, `${point}: ${child.stdout}${child.stderr}`);
    const left = chain(decision);
    assert.equal(left.split("|").slice(0, 2).join("|"), { begin: "0|0", run: "1|0", task: "1|1", complete: "1|1" }[point], point);
    assert.equal(lifecycle(decision).split("|")[0], point === "complete" ? "resumed" : "pending", point);
    if (point !== "complete") {
      assert.equal((await resume(ports, decision)).outcome, "in_progress", `${point}: the lease is respected`);
      assert.equal(chain(decision), left);
      due(decision);
    }
    const recovered = await resume(ports, decision);
    assert.equal(recovered.outcome, point === "begin" ? "run_created" : point === "complete" ? "resumed" : "run_existing", `${point}: ${JSON.stringify(recovered)}`);
    const final = chain(decision).split("|");
    assert.deepEqual(final, ["1", "1", recovered.runId, recovered.taskId], point);
    if (point !== "begin") assert.equal(final[2], left.split("|")[2], `${point}: same run`);
    if (point === "task" || point === "complete") assert.equal(final[3], left.split("|")[3], `${point}: same task`);
    assert.equal(lifecycle(decision), `resumed|${final[2]}|${final[3]}`, point);
    assert.equal((await resume(ports, decision)).outcome, "resumed");
    assert.equal(chain(decision), final.join("|"));
  }
  // a transient failure inside the chain: reported through the real port, then the same run
  const transient = await decide(ports, ++n);
  const failed = await resume({ ...ports, createOrGetTask: async () => { throw new Error("SIMULATED"); } }, transient.decision);
  assert.equal(failed.outcome, "error");
  assert.equal(lifecycle(transient.decision).split("|")[0], "retry_scheduled");
  const runBefore = chain(transient.decision).split("|")[2];
  assert.equal((await resume(ports, transient.decision)).outcome, "not_due");
  due(transient.decision);
  const healed = await resume(ports, transient.decision);
  assert.deepEqual([healed.outcome, healed.runId], ["run_existing", runBefore]);
  // the dedicated connection is killed between begin and complete
  const cut = await decide(ports, ++n);
  const broken = await resume({ ...ports, createOrGetTask: async (input) => {
    const made = await ports.createOrGetTask(input);
    assert.notEqual(q(`select count(pg_terminate_backend(pid)) from pg_stat_activity where application_name=${lit(writerRole)}`), "0");
    await eventually(() => q(`select count(*) from pg_stat_activity where application_name=${lit(writerRole)}`), "0");
    return made;
  } }, cut.decision);
  if (broken.outcome === "error") { if (lifecycle(cut.decision).startsWith("retry_scheduled") || lifecycle(cut.decision).startsWith("pending")) due(cut.decision); await resume(ports, cut.decision); }
  else assert.equal(broken.outcome, "run_created", JSON.stringify(broken));
  assert.match(chain(cut.decision), /^1\|1\|/);
  assert.equal(lifecycle(cut.decision).split("|")[0], "resumed");
  console.log(`INFO connection cut between begin and complete: first outcome ${broken.outcome}, converged to one chain`);
  // SQL refusals reach the caller as constant codes
  const mismatch = await failure(ports.completeResume(ws, cut.decision, randomUUID(), randomUUID()));
  assert.deepEqual([mismatch.sqlState, mismatch.databaseCode], ["P0001", "AUTO_CONTACT_RESUME_CHAIN_MISMATCH"]);
  assert.equal((await failure(ports.recordResumeError(ws, cut.decision))).databaseCode, "AUTO_CONTACT_RESUME_STATE_INVALID");
  assert.equal((await ports.beginResume(ws, randomUUID())).status, "NOT_FOUND");
  assert.deepEqual(await ports.listDecisionsForResume(ws, 100), []);
  assert.deepEqual(await ports.listResumeSupervision(ws, 100), []);
  const flagged = await decide(ports, ++n);
  assert.equal((await ports.beginResume(ws, flagged.decision)).status, "READY");
  q(`update backlink_auto_contact_decision_resumes set supervision_reason='CANONICAL_INCONSISTENCY_PERSISTENT', supervision_since=now() where decision_id=${lit(flagged.decision)}`);
  assert.deepEqual((await ports.listResumeSupervision(ws, 100)).map((x) => [x.decisionId, x.supervisionReason]), [[flagged.decision, "CANONICAL_INCONSISTENCY_PERSISTENT"]]);
  const reported = await ports.recordResumeError(ws, flagged.decision);
  assert.equal(reported.state, "retry_scheduled"); assert.ok(Number.isFinite(Date.parse(reported.nextAttemptAt!)));
  await database.close();
  pass(`T-I03 ORCH-02 through the real ports: process death after ${CRASH_POINTS.join(", ")}, transient failure and cut connection all converge to the same single run and task`);
}

async function commitBoundary() {
  const database = connect(), ports = fullPorts(database);
  const ready = await decide(ports, 40);
  assert.equal((await ports.beginResume(ws, ready.decision)).status, "READY");
  assert.equal(q(`select state from pg_stat_activity where application_name=${lit(writerRole)}`), "idle", "no open transaction after begin");
  assert.equal(q(`select count(*) from pg_locks l join pg_stat_activity a on a.pid=l.pid where a.application_name=${lit(writerRole)}`), "0");
  q(lockProbe);
  due(ready.decision);
  assert.equal((await resume(ports, ready.decision)).outcome, "run_created", "run and task are created while no writer transaction is open");

  // negative control and real rollback: while begin is NOT committed those tables are blocked; the failure undoes it
  const held = await decide(ports, 41);
  const aborted = await failure(database.writer(async (query) => {
    const [row] = await query("select status from public.begin_backlink_auto_contact_decision_resume($1::uuid,$2::uuid)", [ws, held.decision]);
    assert.equal(row!.status, "READY");
    refusedByServer(lockProbe, /lock timeout/);
    throw new Error("abort");
  }));
  assert.equal(aborted.code, "AUTO_CONTACT_PG_UNEXPECTED");
  assert.equal(lifecycle(held.decision), "NONE", "rolled back");
  q(lockProbe);
  assert.equal((await resume(ports, held.decision)).outcome, "run_created", "the released connection serves the next transaction");
  await database.close();

  const short = connect(writerRole, evaluatorRole, { statementTimeoutMs: 300 });
  const pid = async () => String((await short.writer((query) => query("select pg_backend_pid() p")))[0]!.p);
  const before = await pid();
  assert.equal((await failure(short.writer((query) => query("select pg_sleep(3)")))).sqlState, "57014");
  assert.equal(await pid(), before, "a server timeout rolls back and keeps the verified connection");
  await short.close();
  const killed = connect(writerRole, evaluatorRole);
  const doomed = failure(killed.writer((query) => query("select pg_sleep(10)")));
  await eventually(() => q(`select count(*) from pg_stat_activity where application_name=${lit(writerRole)} and wait_event='PgSleep'`), "1");
  await promisify(execFile)(PSQL, [...psqlArgs(), "-c", `select pg_terminate_backend(pid) from pg_stat_activity where application_name=${lit(writerRole)}`]);
  assert.equal((await doomed).code, "AUTO_CONTACT_PG_QUERY_FAILED");
  assert.equal((await killed.writer((query) => query("select session_user::text s")))[0]!.s, writerRole, "a destroyed client is replaced and re-verified");
  const evaluated = await createAutoContactPostgresPorts(killed).evaluate(ws, held.task);
  assert.ok(["AUTO_SELECTED", "DEFERRED", "BLOCKED"].includes(evaluated.outcome));
  await killed.close();
  await eventually(backends, "0");
  assert.equal(q("select (select count(*) from backlink_campaigns)+(select count(*) from backlink_outreach)+(select count(*) from backlink_outreach_attempts)"), "0", "nothing downstream");
  pass("T-I04 begin_resume is committed before run creation (no self-blocking); real rollback, timeout, killed backend and pool closure leave no connection");
}

async function main() {
  const [mode = "unit", a1, a2] = process.argv.slice(2);
  if (mode === "unit") {
    await mapping(); await configuration(); await leaks();
    console.log(`ALT02B unit validation completed: ${passed.length}/3`);
    return;
  }
  if (!/^\/private\/tmp\/norixo-auto-orch\.[^/]+\/socket$/.test(socket)) throw new Error("AUTHORIZED_DISPOSABLE_INSTANCE_REQUIRED");
  if (mode === "crash-child") return crashChild(a1!, a2!);
  assert.equal(mode, "integration");
  assert.equal(q("show listen_addresses"), "");
  assert.ok(q("show data_directory").startsWith(socket.slice(0, -"/socket".length)));
  await identities(); await selection(); await resumption(); await commitBoundary();
  console.log(`ALT02B integration validation completed: ${passed.length}/4`);
}
main().catch((error: unknown) => { console.error(error); process.exitCode = 1; });
