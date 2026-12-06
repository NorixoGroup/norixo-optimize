/**
 * AUTO-CONTACT-ALT-01-C-02-B-05-C: PostgreSQL 16 validation of the durable automatic step on the REAL SQL and the REAL ports:
 * real successor creation by the continuation writer, real resume (dry_run, unattributed), flags, lease exclusivity, fencing and
 * cursor advance. Runs ONLY inside scripts/backlink-auto-contact-durable-engine-postgres-harness.sh (disposable instance, private
 * socket, no TCP, synthetic data).
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";

import { runBacklinkAutoContactDurableStep, type BacklinkAutoContactDurableAccess } from "../lib/automation/backlink-auto-contact-durable-step";
import { AUTO_CONTACT_EVALUATOR_ROLE, AUTO_CONTACT_WRITER_ROLE, createAutoContactPostgres, type AutoContactPostgres } from "../lib/automation/backlink-auto-contact-postgres";
import { createAutoContactDurablePorts } from "../lib/automation/backlink-auto-contact-durable-ports";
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
    } catch {
      return { data: null, error: { code: "DATABASE", message: "test transport database error" } };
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
  return {
    status: "enabled",
    selection: { ...orchestration, listWorkspaceControls: async () => [], createOrGetRun: (input) => createOrGetAutomationRun(client, input), createOrGetTask: (input) => createOrGetAutomationTask(client, input) },
    continuation: continuation as unknown as AutoContactContinuationPorts,
    durable: createAutoContactDurablePorts(database),
    lease: { acquireLease: leasePorts.acquireLease, renewLease: leasePorts.renewLease, releaseLease: leasePorts.releaseLease },
    close: async () => { await Promise.all([database.close(), leaseDatabase.close()]); },
  };
}
const step = (env: Record<string, string>, more: { access?: () => BacklinkAutoContactDurableAccess } = {}) =>
  runBacklinkAutoContactDurableStep({ env, sleep: async () => undefined, openDedicatedAccess: more.access ?? access }, { scheduledAt: AT });
const resumeKey = (decision: string) => `backlinks-autonomy:auto-contact-selection-resume:${decision}`;
const dryRunUnattributed = (decision: string) => Number(q(`select count(*) from automation_runs where idempotency_key=${lit(resumeKey(decision))} and mode='dry_run' and requested_by is null`));
const leaseFree = () => q("select (owner_token is null)::text from public.backlink_auto_contact_engine_lease");
const cursorOf = (stage: string) => q(`select coalesce(last_workspace_id::text,'-')||'|'||generation from public.backlink_auto_contact_step_cursors where stage=${lit(stage)}`);

async function e1RealSuccessor() {
  reset();
  const f = continuable(61);
  const out = await step(BOTH);
  const s = out.summary;
  assert.deepEqual([s.unavailable, s.stepFailed, s.continuation.successorsCreated, s.continuation.errorCodes], [null, false, 1, {}], inspectSummary(s));
  const successor = j<{ id: string; selected_contact_id: string }>(`select to_jsonb(x) from backlink_auto_contact_decisions x where supersedes_decision_id=${lit(f.root)}`);
  assert.equal(successor.selected_contact_id, f.contacts[1], "the REAL continuation writer created the successor on the second contact");
  // the question left open by B-05-B: a successor created by the real path is PROVEN by its continuation row
  assert.equal(q(`select public._backlink_auto_contact_decision_origin(${lit(successor.id)})`), "successor");
  assert.equal(q(`select state||'|'||(successor_decision_id=${lit(successor.id)})::text from backlink_auto_contact_continuations where predecessor_decision_id=${lit(f.root)}`), "continued|true");
  assert.equal(dryRunUnattributed(successor.id), 1, "the successor was resumed by origin (continuation window) into ONE dry_run, unattributed run");
  assert.equal(Number(q(`select count(*) from automation_tasks k join automation_runs r on r.id=k.run_id where r.idempotency_key=${lit(resumeKey(successor.id))}`)), 1);
  assert.ok(s.resume.runsHandedToWorker >= 1 && out.resumedRuns.length >= 1, "the run reaches the worker through resumedRuns");
  assert.equal(leaseFree(), "true", "lease released");
  assert.equal(s.durable?.lease.acquired, 1); assert.equal(s.durable?.lease.released, 1);
  assert.ok(cursorOf("continuation").startsWith(`${id(2)}|`) || cursorOf("continuation").startsWith(`${ws}|`), `the window of two workspaces was settled and committed: ${cursorOf("continuation")}`);
  assert.equal(s.workspaces.fairness, "durable_cursor");
  const second = await step(BOTH);
  assert.deepEqual([second.summary.continuation.successorsCreated, second.resumedRuns.length], [0, 0], "nothing is duplicated at the next tick");
  assert.equal(Number(q(`select count(*) from backlink_auto_contact_decisions where supersedes_decision_id=${lit(f.root)}`)), 1);
  await closeAll();
  pass("E1 REAL successor: continuation writer creates it, continuation row proves its origin, resumed by origin into one dry_run run, cursors advance, lease released, no duplicate at the next tick");
}
async function e2FlagsOnRealSql() {
  reset();
  const f = continuable(62);
  const pending = q("select public.__mk(63,'ok')");
  const only = await step(CONT);
  assert.equal(only.summary.continuation.successorsCreated, 1, "OFF/ON: the engaged decision is continued");
  assert.equal(Number(q(`select count(*) from backlink_auto_contact_decisions where source_resolution_task_id=${lit(pending)}`)), 0, "OFF/ON: no new root selection");
  const successor = q(`select id from backlink_auto_contact_decisions where supersedes_decision_id=${lit(f.root)}`);
  assert.equal(dryRunUnattributed(successor), 1, "OFF/ON: the demonstrated successor is resumed");
  await closeAll();
  reset();
  const g = continuable(64);
  const pend = q("select public.__mk(65,'ok')");
  const selOnly = await step(SEL);
  assert.equal(Number(q(`select count(*) from backlink_auto_contact_decisions where source_resolution_task_id=${lit(pend)}`)), 1, "ON/OFF: the root is selected");
  const rootDecision = q(`select id from backlink_auto_contact_decisions where source_resolution_task_id=${lit(pend)}`);
  assert.equal(dryRunUnattributed(rootDecision), 1, "ON/OFF: the root is resumed");
  assert.equal(Number(q(`select count(*) from backlink_auto_contact_decisions where supersedes_decision_id=${lit(g.root)}`)), 0, "ON/OFF: no new continuation");
  assert.equal(selOnly.summary.continuation.successorsCreated, 0);
  await closeAll();
  reset();
  const off = await step({});
  assert.deepEqual([off.summary.disabled, q("select count(*) from public.backlink_auto_contact_engine_lease"), q("select count(*) from public.backlink_auto_contact_step_cursors")], [true, "0", "0"], "OFF/OFF: no lease row, no cursor row: nothing was touched");
  pass("E2 flags on the real SQL: OFF/ON continues and resumes successors without new roots; ON/OFF selects and resumes roots without continuation; OFF/OFF touches nothing");
}
async function e3LeaseExclusivity() {
  reset();
  continuable(66);
  const [a, b] = await Promise.all([step(BOTH), step(BOTH)]);
  const unavailable = [a, b].filter((r) => r.summary.unavailable === "AUTO_CONTACT_LEASE_HELD").length;
  const worked = [a, b].filter((r) => r.summary.unavailable == null).length;
  assert.deepEqual([worked, unavailable], [1, 1], "two concurrent ticks: exactly one runs the automatic sub-engine");
  assert.equal(Number(q("select count(*) from backlink_auto_contact_decisions where supersedes_decision_id is not null")), 1, "one successor, no double effect");
  assert.equal(leaseFree(), "true");
  // a stale owner is fenced on the real SQL
  const stale = access();
  if (stale.status !== "enabled") throw new Error("unreachable");
  const l1 = await stale.lease.acquireLease(30);
  if (l1.status !== "ACQUIRED") throw new Error("lease expected");
  q("update public.backlink_auto_contact_engine_lease set lease_until = clock_timestamp() - interval '1 second'");
  const l2 = await stale.lease.acquireLease(30);
  assert.equal(l2.status, "ACQUIRED");
  await assert.rejects(() => stale.durable.claimWindow({ token: l1.token, fence: l1.fence }, "selection"), (e: unknown) => (e as { databaseCode?: string }).databaseCode === "AUTO_CONTACT_DURABLE_LEASE_INVALID");
  await closeAll();
  pass("E3 real lease exclusivity between two concurrent ticks (one works, one unavailable, one successor) and fencing of a stale owner");
}
function inspectSummary(s: unknown) { return JSON.stringify(s); }

async function runPostgres() {
  if (!/^\/private\/tmp\/norixo-auto-orch\.[^/]+\/socket$/.test(socket)) throw new Error("AUTHORIZED_DISPOSABLE_INSTANCE_REQUIRED");
  const foreign = Object.keys(process.env).filter((k) => /^PG|DATABASE|SUPABASE|KEY|TOKEN|SECRET|PASSWORD/.test(k) && !k.startsWith("ALT04_"));
  assert.deepEqual(foreign, [], "no inherited connection target or secret");
  assert.equal(q("show listen_addresses"), "");
  const keep = new Set(["workspaces", "automation_workspace_controls", "backlink_domains", "backlink_opportunities", "backlink_promotion_applications"]);
  emptyTables = j<string[]>("select jsonb_agg(tablename order by tablename) from pg_tables where schemaname='public'").filter((t) => !keep.has(t));
  try {
    await e1RealSuccessor(); await e2FlagsOnRealSql(); await e3LeaseExclusivity();
    reset();
    console.log(`B05C engine postgres validation completed: ${passed.length}/3`);
  } finally {
    await Promise.allSettled(opened.splice(0).map((database) => database.close()));
  }
}
if (process.argv[2] === "run") runPostgres().catch((error) => { console.error(error); process.exitCode = 1; });
else { console.error("run only through the harness"); process.exitCode = 2; }
