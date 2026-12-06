/**
 * AUTO-CONTACT-ALT-01-C-02-B-05-D: final integrated validation on PostgreSQL 16 - F7 (designated, revocable service actor resolved at action
 * time), the REAL production tick with the REAL worker and the REAL task repositories over the REAL durable engine, F6 recovery up to the worker,
 * real lease renewal and loss. Provider adapters and the campaign/draft writers are NEUTRALISED synthetic doubles (no provider, no send).
 * Runs ONLY inside scripts/backlink-auto-contact-final-integration-postgres-harness.sh (disposable instance, private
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
import { completeAutomationRun, failAutomationRun, getAutomationRunById, getAutomationWorkspaceControl, startAutomationRun } from "../lib/automation/repositories/automationRunsRepository";
import { claimNextBacklinkAutonomyTask, completeAutomationTask, createOrGetAutomationTask as createTask, failAutomationTask, getAutomationTaskByIdInRun, heartbeatAutomationTask, reclaimExpiredBacklinkAutonomyTasks } from "../lib/automation/repositories/automationTasksRepository";
import { listAutomationTasksForRun } from "../lib/automation/repositories/automationRunResumeRepository";
import { resolveBacklinkAutonomyServiceActor } from "../lib/automation/repositories/backlinkAutonomyServiceActorRepository";
import { runBacklinkAutonomyProductionTick, type BacklinkAutonomyProductionDependencies } from "../lib/automation/backlink-autonomy-production-composition";
import { runOneBacklinkAutonomyWorkerTask } from "../lib/automation/backlink-autonomy-worker";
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
      if (!/duplicate key/.test(stderr)) console.error(`TRANSPORT-ERROR ${this.table}: ${stderr.slice(0, 300)}`);
      return { data: null, error: { code: /duplicate key value violates unique constraint/.test(stderr) ? "23505" : "DATABASE", message: "test transport database error" } };
    }
  }
  single() { return Promise.resolve(this.execute(true)); }
  maybeSingle() { return Promise.resolve(this.execute(true)); }
  then(done: (result: { data: unknown; error: unknown }) => unknown) { return Promise.resolve(this.execute(false)).then(done); }
}
/** Named-argument RPC over psql under service_role: same shape the repositories receive from PostgREST ({ data, error }). */
function rpc(name: string, args: Record<string, unknown>): Promise<{ data: unknown; error: unknown }> {
  assert.match(name, /^[a-z_]+$/);
  const named = Object.entries(args).map(([k, v]) => { assert.match(k, /^p_[a-z_]+$/); return `${k} => ${lit(v)}`; }).join(", ");
  try {
    const setof = q(`select bool_or(proretset)::text from pg_proc where proname = ${lit(name)} and pronamespace = 'public'::regnamespace`) === "true";
    const sql = setof ? `select coalesce(json_agg(x), '[]'::json) from public.${name}(${named}) x` : `select coalesce(to_json(public.${name}(${named}))::text, 'null')`;
    return Promise.resolve({ data: JSON.parse(q(`set role service_role; ${sql}`)), error: null });
  } catch (error) {
    const stderr = String((error as { stderr?: unknown }).stderr ?? "");
    if (!/duplicate key/.test(stderr)) console.error(`TRANSPORT-ERROR rpc ${name}: ${stderr.slice(0, 300)}`);
    return Promise.resolve({ data: null, error: { code: /duplicate key value violates unique constraint/.test(stderr) ? "23505" : "DATABASE", message: "test transport database error" } });
  }
}
const client = { from: (table: string) => new Query(table), rpc } as unknown as BacklinkRepositoryClient;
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


const qErr = (sql: string, user?: string): string => { try { q(sql, user); return ""; } catch (error) { return String((error as { stderr?: unknown }).stderr ?? error); } };
const W_ROLE = AUTO_CONTACT_WRITER_ROLE;
const ADMIN = "0000aaaa-0000-4000-8000-00000000aaaa";
const ACTOR = "5e000000-0000-4000-8000-000000000001";
const OTHER = "5e000000-0000-4000-8000-000000000002";
const ws2 = "00000000-0000-4000-8000-000000000002";
type Hooks = { slowBeginMs?: number; onSlowStart?: () => void };
function access(hooks: Hooks = {}): BacklinkAutoContactDurableAccess {
  const target = (user: string) => ({ kind: "socket" as const, directory: socket, port: 55432, database: "postgres", user });
  const config = { writer: target(AUTO_CONTACT_WRITER_ROLE), evaluator: target(AUTO_CONTACT_EVALUATOR_ROLE) };
  const database = createAutoContactPostgres(config), leaseDatabase = createAutoContactPostgres(config);
  opened.push(database, leaseDatabase);
  const orchestration = createAutoContactPostgresPorts(database);
  const real = createAutoContactContinuationPostgresPorts(database);
  const continuation = { ...real, listWorkspaceControls: async () => [],
    beginPreparation: async (w: string, d: string) => { if (hooks.slowBeginMs != null) { hooks.onSlowStart?.(); await new Promise((r) => setTimeout(r, hooks.slowBeginMs)); } return real.beginPreparation(w, d); } } as Record<string, unknown>;
  for (const operatorOnly of ["listSupervisionFirstPage", "recordNote", "listNotes"]) delete continuation[operatorOnly];
  const leasePorts = createAutoContactDurablePorts(leaseDatabase);
  const killAt = process.env.KILL_AT ?? "";
  const die = (point: string) => { if (killAt === point) process.kill(process.pid, "SIGKILL"); };
  return {
    status: "enabled",
    selection: {
      ...orchestration, listWorkspaceControls: async () => [],
      createOrGetRun: (input) => createOrGetAutomationRun(client, input),
      createOrGetTask: (input) => createOrGetAutomationTask(client, input),
      completeResume: async (...args) => { const r = await orchestration.completeResume(...args); die("complete"); return r; },
    },
    continuation: continuation as unknown as AutoContactContinuationPorts,
    durable: createAutoContactDurablePorts(database),
    recovery: createAutoContactRecoveryPorts(database),
    getRun: (workspaceId, runId) => getAutomationRunById(client, { workspaceId, runId }),
    lease: { acquireLease: leasePorts.acquireLease, renewLease: leasePorts.renewLease, releaseLease: leasePorts.releaseLease },
    close: async () => { await Promise.all([database.close(), leaseDatabase.close()]); },
  };
}
const FLAGSETS: Record<string, Record<string, string>> = { both: BOTH, sel: SEL, cont: CONT, off: {} };

// ---- the REAL worker, REAL task repositories; neutralised handlers (no provider, no send) ----------------------------------------
const spy = { prepareCampaign: [] as string[], createDraft: [] as string[], onPrepare: null as null | (() => void) };
const row1 = <T,>(sql: string): T => JSON.parse(q(sql)) as T;
const scoped = (table: string) => async (_w: string, id: string) => row1<Record<string, unknown>>(`select to_jsonb(t) || jsonb_build_object('contact_form_url', null, 'linkedin_url', null, 'source_reference', null) from ${table} t where id = ${lit(id)}`) as never;
function workerDeps(campaignApplyAuthorized: boolean) {
  const unconfigured = new Proxy({}, { get: () => async () => { throw new Error("NEUTRALISED_UNCONFIGURED"); } });
  return {
    resolution: unconfigured, mailbox: unconfigured, contactForm: unconfigured, decision: unconfigured,
    validation: { getDomain: scoped("backlink_domains"), getOpportunity: scoped("backlink_opportunities"), getContact: scoped("backlink_contacts") },
    campaign: {
      getDomain: scoped("backlink_domains"), getOpportunity: scoped("backlink_opportunities"), getContact: scoped("backlink_contacts"),
      findCampaignMembership: async () => null,
      prepareCampaign: async (input: { actorUserId: string }) => { spy.prepareCampaign.push(input.actorUserId); spy.onPrepare?.(); return { campaignId: id(7777), disposition: "created", membershipStatus: "active" }; },
    },
    draft: {
      getDomain: scoped("backlink_domains"), getOpportunity: scoped("backlink_opportunities"), getContact: scoped("backlink_contacts"),
      getCampaign: async () => ({ id: id(7777), workspace_id: ws, lifecycle_status: "active" }), getActiveOutreach: async () => null,
      createDraft: async (input: { actorUserId: string }) => { spy.createDraft.push(input.actorUserId); return { outreachId: id(8888), disposition: "created", status: "draft" }; },
    },
    runtimeConfig: () => ({ autonomyEnabled: true, source: "environment" as const }),
    getWorkspaceControl: (workspaceId: string) => getAutomationWorkspaceControl(client, workspaceId),
    claimNextTask: async () => { throw new Error("GENERIC_CLAIM_FORBIDDEN"); },
    claimNextAllowedTask: (input: Parameters<typeof claimNextBacklinkAutonomyTask>[1]) => claimNextBacklinkAutonomyTask(client, input),
    getDependencyOutput: async (task: { workspaceId: string; runId: string; dependsOnTaskId: string | null }) => {
      if (task.dependsOnTaskId == null) return null;
      const dep = await getAutomationTaskByIdInRun(client, { workspaceId: task.workspaceId, runId: task.runId, taskId: task.dependsOnTaskId });
      return dep?.output != null && typeof dep.output === "object" && !Array.isArray(dep.output) ? dep.output as Record<string, unknown> : null;
    },
    // the REAL production resolver (database-decided, at action time)
    getActorUserId: ({ workspaceId, task }: { workspaceId: string; task: { taskKind: string } }) => resolveBacklinkAutonomyServiceActor(client, { workspaceId, taskKind: task.taskKind }),
    createOrGetTask: (input: Parameters<typeof createTask>[1]) => createTask(client, input),
    completeTask: (input: Parameters<typeof completeAutomationTask>[1]) => completeAutomationTask(client, input),
    failTask: (input: Parameters<typeof failAutomationTask>[1]) => failAutomationTask(client, input),
    heartbeatTask: (input: Parameters<typeof heartbeatAutomationTask>[1]) => heartbeatAutomationTask(client, input),
    reclaimExpiredTasks: async () => { throw new Error("GENERIC_RECLAIM_FORBIDDEN"); }, cancelTask: async () => null,
    // SIMULATED: the per-workspace human campaign-apply authorisation (Lot E RPC is not part of this schema)
    campaignApplyAuthorized: async () => campaignApplyAuthorized,
  };
}
function tick(flags: string, campaignApplyAuthorized = true, hooks: Hooks = {}) {
  const deps = {
    runtimeConfig: () => ({ autonomyEnabled: true, source: "environment" as const }),
    scheduler: async () => ({ outcome: "applied", workspacesScanned: 0, promotionsScanned: 0, proposed: [], autonomyRuns: [], autonomyRunIds: [], created: 0, existing: 0, skipped: [] }),
    schedulerDependencies: {}, runWorker: runOneBacklinkAutonomyWorkerTask, workerDependencies: workerDeps(campaignApplyAuthorized),
    reclaimAutonomyTasks: (input: Parameters<typeof reclaimExpiredBacklinkAutonomyTasks>[1]) => reclaimExpiredBacklinkAutonomyTasks(client, input),
    lifecycle: {
      getRun: (input: { workspaceId: string; runId: string }) => getAutomationRunById(client, input), listTasks: (input: Parameters<typeof listAutomationTasksForRun>[1]) => listAutomationTasksForRun(client, input),
      startRun: (input: Parameters<typeof startAutomationRun>[1]) => startAutomationRun(client, input), completeRun: (input: Parameters<typeof completeAutomationRun>[1]) => completeAutomationRun(client, input), failRun: (input: Parameters<typeof failAutomationRun>[1]) => failAutomationRun(client, input),
    },
    autoSelectContacts: (input: { scheduledAt: string }) => runBacklinkAutoContactDurableStep({ env: FLAGSETS[flags], sleep: async () => undefined, openDedicatedAccess: () => access(hooks) }, input),
  } as unknown as BacklinkAutonomyProductionDependencies;
  return runBacklinkAutonomyProductionTick(deps, { at: new Date().toISOString(), workerId: "b05d-worker" });
}
const taskRows = () => JSON.parse(q("select coalesce(json_agg(json_build_object('kind', task_kind, 'status', status, 'reasons', coalesce(output->'reasonCodes','[]'::jsonb)) order by created_at, task_kind), '[]'::json) from automation_tasks where task_kind <> 'backlinks.contact_resolution'")) as { kind: string; status: string; reasons: string[] }[];
const kinds = () => taskRows().map((t) => t.kind.replace("backlinks.", ""));
const asAdmin = (sql: string) => q(`set role authenticated; select set_config('request.jwt.claim.sub', ${lit(ADMIN)}, false); ${sql}`);
const asAdminErr = (sql: string) => qErr(`set role authenticated; select set_config('request.jwt.claim.sub', ${lit(ADMIN)}, false); ${sql}`);
const designate = (kindsList = "'backlinks.campaign_prepare','backlinks.draft_prepare'", actor = ACTOR, workspace = ws) => asAdmin(`select public.designate_backlink_autonomy_service_actor(${lit(workspace)}, ${lit(actor)}, array[${kindsList}])`).split("\n").pop()!;
const revoke = () => asAdmin(`select public.revoke_backlink_autonomy_service_actor(${lit(ws)}, 'b05d test')`);
function members() {
  q(`insert into auth.users(id) values (${lit(ACTOR)}), (${lit(OTHER)}) on conflict do nothing;
     insert into workspace_members(workspace_id, user_id, role) values (${lit(ws)}, ${lit(ACTOR)}, 'member'), (${lit(ws)}, ${lit(ADMIN)}, 'owner')`);
}
/** A continuable decision whose second contact is already verified: the chain does not stop at the (paid) mailbox verification. */
function fixture(n: number) { const f = continuable(n); q(`update backlink_contacts set contact_status = 'verified' where id = ${lit(f.contacts[1])}`); return f; }
const counts = () => ({ outreach: Number(q("select count(*) from backlink_outreach")), campaigns: Number(q("select count(*) from backlink_campaigns")), sendLike: Number(q("select count(*) from automation_tasks where task_kind like '%send%' or task_kind like '%execution%'")) });

async function f1ChainWithoutDesignation() {
  reset(); members(); spy.prepareCampaign.length = 0; spy.createDraft.length = 0;
  const f = fixture(401);
  const r = await tick("both");
  assert.equal(r.disposition, "completed");
  const t = taskRows();
  assert.deepEqual(t.map((x) => x.kind.replace("backlinks.", "")), ["contact_validation", "campaign_prepare"], JSON.stringify([t, r]));
  assert.equal(t[0]!.status, "completed");
  assert.equal(t[1]!.status, "completed", "the actor-required task ends terminal");
  assert.deepEqual(t[1]!.reasons, ["AUTONOMY_ACTOR_MISSING"], "no designation: fail-closed");
  assert.deepEqual([spy.prepareCampaign.length, spy.createDraft.length], [0, 0], "no handler was called without an authorised actor");
  assert.ok(r.supervision.reasonCodes.AUTONOMY_ACTOR_MISSING >= 1, "supervision counts the fail-closed stop");
  assert.deepEqual(counts(), { outreach: 0, campaigns: 0, sendLike: 0 });
  assert.equal(Number(q(`select count(*) from backlink_auto_contact_decisions where supersedes_decision_id=${lit(f.root)}`)), 1, "the real successor was created by the engine");
  await closeAll();
  pass("F7-1 REAL tick + REAL worker, no designation: successor created, run resumed, validation executed, campaign_prepare stops AUTONOMY_ACTOR_MISSING (no handler, no draft, no send, counted)");
}
async function f2ChainWithDesignation() {
  reset(); members(); spy.prepareCampaign.length = 0; spy.createDraft.length = 0;
  fixture(402);
  const id1 = designate();
  assert.match(id1, /^[0-9a-f-]{36}$/);
  const r = await tick("both");
  const t = taskRows();
  assert.deepEqual(kinds(), ["contact_validation", "campaign_prepare", "draft_prepare", "outreach_decision"], JSON.stringify([t, r.supervision]));
  assert.deepEqual(t.map((x) => x.status), ["completed", "completed", "completed", "queued"], "the chain reaches the execution boundary decision; that last task is created, NOT executed");
  assert.deepEqual([spy.prepareCampaign, spy.createDraft], [[ACTOR], [ACTOR]], "the neutral adapters received exactly the designated actor");
  assert.equal(q("select count(*) from automation_runs where requested_by is not null"), "0", "requestedBy is never used as the actor");
  assert.equal(q("select count(*) from automation_runs where idempotency_key like 'backlinks-autonomy:auto-contact-selection-resume:%' and mode = 'dry_run'"), "1");
  assert.deepEqual(counts(), { outreach: 0, campaigns: 0, sendLike: 0 }, "nothing sent, nothing outside the neutral adapters");
  assert.equal(q("select count(*) from backlink_autonomy_service_actor_events where event = 'designated' and by_user = " + lit(ADMIN)), "1", "the grantor is traced");
  assert.ok(r.autoContact?.durable != null && r.autoContact.durable.version === "b05c-1" && r.autoContact.workspaces.fairness === "durable_cursor");
  const before = taskRows().length;
  const again = await tick("both");
  assert.equal(taskRows().length, before, "replay after the hand-over creates no task");
  assert.deepEqual([spy.prepareCampaign.length, spy.createDraft.length], [1, 1], "no duplicated business effect");
  assert.equal(again.runsFailed, 0);
  await closeAll();
  pass("F7-2/INT the full local chain with the REAL engine, worker and repositories: selection > successor > resume > run/task > actor resolved > validation > campaign > draft > decision task created (not executed); dry_run, unattributed, no send, replay creates nothing");
}
async function f3RevocationBetweenActions() {
  reset(); members(); spy.prepareCampaign.length = 0; spy.createDraft.length = 0;
  fixture(403); designate();
  spy.onPrepare = () => { revoke(); };
  const r = await tick("both");
  spy.onPrepare = null;
  const t = taskRows();
  assert.deepEqual(t.map((x) => x.kind.replace("backlinks.", "")), ["contact_validation", "campaign_prepare", "draft_prepare"]);
  assert.deepEqual(t[2]!.reasons, ["AUTONOMY_ACTOR_MISSING"], "revoked between two actions: the next one stops");
  assert.deepEqual([spy.prepareCampaign.length, spy.createDraft.length], [1, 0], "the action already engaged was not undone; no new action started");
  assert.ok(r.supervision.reasonCodes.AUTONOMY_ACTOR_MISSING >= 1);
  assert.deepEqual(q("select string_agg(event, ',' order by id) from backlink_autonomy_service_actor_events"), "designated,revoked");
  await closeAll();
  pass("F7-3 revocation between two actions: the engaged campaign preparation stands, the next action (draft) stops fail-closed AUTONOMY_ACTOR_MISSING");
}
async function f4RecoveryWithRevokedActor() {
  reset(); members(); spy.prepareCampaign.length = 0; spy.createDraft.length = 0;
  const task = q("select public.__mk(404,'ok')");
  const decision0 = () => q(`select id from backlink_auto_contact_decisions where source_resolution_task_id=${lit(task)} and supersedes_decision_id is null`);
  designate();
  const killed = child("sel", { KILL_AT: "complete" });
  assert.ok(killed.died, `crash after the transition to resumed: ${killed.status} ${killed.err}`);
  q("update public.backlink_auto_contact_engine_lease set lease_until = clock_timestamp() - interval '1 second' where owner_token is not null");
  const decision = decision0();
  const contact = q(`select selected_contact_id from backlink_auto_contact_decisions where id=${lit(decision)}`);
  q(`update backlink_contacts set contact_status = 'verified' where id = ${lit(contact)}`);
  const runId = q(`select resume_run_id from backlink_auto_contact_decision_resumes where decision_id=${lit(decision)}`);
  assert.equal(q(`select count(*) from automation_tasks where run_id=${lit(runId)} and status <> 'queued'`), "0", "nothing reached the worker before the crash");
  revoke();
  const r = await tick("sel");
  assert.equal(r.autoContact?.durable?.recovery.recovered, 1, "recovered durably after the restart");
  const t = JSON.parse(q(`select json_agg(json_build_object('kind', task_kind, 'status', status, 'reasons', coalesce(output->'reasonCodes','[]'::jsonb)) order by created_at) from automation_tasks where run_id=${lit(runId)}`)) as { kind: string; status: string; reasons: string[] }[];
  assert.equal(t[0]!.status, "completed", "EFFECTIVE worker takeover: the recovered run's first task was executed");
  assert.deepEqual(t[1]?.reasons, ["AUTONOMY_ACTOR_MISSING"], "the actor was revoked between recovery and the next action: fail-closed");
  assert.equal(spy.prepareCampaign.length, 0);
  const n = Number(q("select count(*) from automation_tasks"));
  await tick("sel");
  assert.equal(Number(q("select count(*) from automation_tasks")), n, "replay after the hand-over: nothing duplicated");
  await closeAll();
  pass("F6+F7 REAL crash after resumed; restart recovers the run up to the worker (validation executed); actor revoked in between: next action fail-closed; replay duplicates nothing");
}
async function f5ChainWithoutCampaignAuthorization() {
  reset(); members(); spy.prepareCampaign.length = 0;
  fixture(405); designate();
  await tick("both", false);
  assert.deepEqual(kinds(), ["contact_validation"], "without the human campaign authorisation the chain stops before the campaign (protection untouched by the service actor)");
  assert.equal(spy.prepareCampaign.length, 0);
  await closeAll();
  pass("F7-4 a service actor never replaces the per-workspace campaign authorisation: the chain stops at manual review");
}
async function f6ResolverMatrix() {
  reset(); members();
  const resolve = (kind: string, w = ws) => q(`set role service_role; select coalesce(public.resolve_backlink_autonomy_service_actor(${lit(w)}, ${lit(kind)})::text, '-')`).split("\n").pop()!;
  const C = "backlinks.campaign_prepare", D = "backlinks.draft_prepare";
  assert.equal(resolve(C), "-", "absent identity");
  // designation errors
  assert.match(asAdminErr(`select public.designate_backlink_autonomy_service_actor(${lit(ws)}, ${lit("5e000000-0000-4000-8000-0000000000ff")}, array['${C}'])`), /SERVICE_ACTOR_UNKNOWN/, "non-existent identity");
  assert.match(asAdminErr(`select public.designate_backlink_autonomy_service_actor(${lit(ws)}, ${lit(OTHER)}, array['${C}'])`), /SERVICE_ACTOR_NOT_MEMBER/, "identity of no member of the workspace");
  assert.match(asAdminErr(`select public.designate_backlink_autonomy_service_actor(${lit(ws)}, ${lit(ADMIN)}, array['${C}'])`), /SERVICE_ACTOR_SELF_DESIGNATION_FORBIDDEN/, "no self-designation");
  q(`insert into workspace_members(workspace_id, user_id, role) values (${lit(ws)}, ${lit(OTHER)}, 'admin')`);
  assert.match(asAdminErr(`select public.designate_backlink_autonomy_service_actor(${lit(ws)}, ${lit(OTHER)}, array['${C}'])`), /SERVICE_ACTOR_ROLE_FORBIDDEN/, "no implicit administrator");
  assert.match(asAdminErr(`select public.designate_backlink_autonomy_service_actor(${lit(ws)}, ${lit(ACTOR)}, array['backlinks.contact_resolution'])`), /SERVICE_ACTOR_PERMISSION_INVALID/, "only the two grantable kinds");
  assert.match(asAdminErr(`select public.designate_backlink_autonomy_service_actor(${lit(ws)}, ${lit(ACTOR)}, array['backlinks.outreach_send'])`), /SERVICE_ACTOR_PERMISSION_INVALID/, "no send permission exists");
  // the engine cannot designate, revoke or read the designation
  for (const role of [W_ROLE, AUTO_CONTACT_EVALUATOR_ROLE]) {
    assert.match(qErr(`select public.designate_backlink_autonomy_service_actor(${lit(ws)}, ${lit(ACTOR)}, array['${C}'])`, role), /permission denied/, `${role} cannot self-assign`);
    assert.match(qErr(`select public.revoke_backlink_autonomy_service_actor(${lit(ws)}, 'x')`, role), /permission denied/);
    assert.match(qErr(`select public.resolve_backlink_autonomy_service_actor(${lit(ws)}, '${C}')`, role), /permission denied/);
    assert.match(qErr(`select * from public.backlink_autonomy_service_actors`, role), /permission denied/);
  }
  for (const role of ["service_role", "anon"]) {
    assert.match(qErr(`set role ${role}; select public.designate_backlink_autonomy_service_actor(${lit(ws)}, ${lit(ACTOR)}, array['${C}'])`), /permission denied/, `${role} cannot designate`);
    assert.match(qErr(`set role ${role}; select public.revoke_backlink_autonomy_service_actor(${lit(ws)}, 'x')`), /permission denied/);
    assert.match(qErr(`set role ${role}; select * from public.backlink_autonomy_service_actors`), /permission denied/);
  }
  assert.match(qErr(`set role authenticated; select public.resolve_backlink_autonomy_service_actor(${lit(ws)}, '${C}')`), /permission denied/, "an authenticated user cannot read the resolution");
  assert.match(qErr(`set role authenticated; select set_config('request.jwt.claim.sub', ${lit(ACTOR)}, false); select public.designate_backlink_autonomy_service_actor(${lit(ws)}, ${lit(ACTOR)}, array['${C}'])`), /SERVICE_ACTOR_FORBIDDEN/, "a non-admin cannot designate");
  assert.match(qErr(`set role authenticated; select public.designate_backlink_autonomy_service_actor(${lit(ws)}, ${lit(ACTOR)}, array['${C}'])`), /SERVICE_ACTOR_FORBIDDEN/, "no auth.uid(): refused");
  assert.equal(q("select count(*) from backlink_autonomy_service_actors"), "0");
  // authorised designation: campaign only
  designate(`'${C}'`);
  assert.equal(resolve(C), ACTOR, "explicitly authorised identity");
  assert.equal(resolve(D), "-", "insufficient permission (kind not granted)");
  assert.equal(resolve(C, ws2), "-", "another workspace: nothing");
  assert.match(asAdminErr(`select public.designate_backlink_autonomy_service_actor(${lit(ws)}, ${lit(ACTOR)}, array['${C}'])`), /SERVICE_ACTOR_ALREADY_DESIGNATED/);
  // facts that change after the designation are honoured at action time
  q(`update workspace_members set role = 'admin' where user_id = ${lit(ACTOR)}`); assert.equal(resolve(C), "-", "promoted to administrator: refused");
  q(`update workspace_members set role = 'member' where user_id = ${lit(ACTOR)}`); assert.equal(resolve(C), ACTOR);
  q(`delete from workspace_members where user_id = ${lit(ACTOR)}`); assert.equal(resolve(C), "-", "removed from the workspace: refused");
  q(`insert into workspace_members(workspace_id, user_id, role) values (${lit(ws)}, ${lit(ACTOR)}, 'member')`); assert.equal(resolve(C), ACTOR);
  q("update automation_workspace_controls set backlink_autonomy_enabled = false where workspace_id = " + lit(ws)); assert.equal(resolve(C), "-", "autonomy disabled on the workspace: refused");
  q("update automation_workspace_controls set backlink_autonomy_enabled = true where workspace_id = " + lit(ws)); assert.equal(resolve(C), ACTOR);
  assert.equal(await resolveBacklinkAutonomyServiceActor(client, { workspaceId: ws, taskKind: C }), ACTOR, "the production repository returns the designated actor");
  assert.equal(await resolveBacklinkAutonomyServiceActor(client, { workspaceId: ws, taskKind: D }), null);
  assert.equal(asAdmin(`select public.revoke_backlink_autonomy_service_actor(${lit(ws)}, 'b05d')`).split("\n").pop(), "t");
  assert.equal(resolve(C), "-", "revoked");
  assert.equal(asAdmin(`select public.revoke_backlink_autonomy_service_actor(${lit(ws)}, 'b05d')`).split("\n").pop(), "f", "revocation is idempotent");
  assert.match(qErr("update public.backlink_autonomy_service_actor_events set event = 'designated'"), /SERVICE_ACTOR_EVENT_IMMUTABLE/);
  assert.match(qErr("delete from public.backlink_autonomy_service_actor_events"), /SERVICE_ACTOR_EVENT_IMMUTABLE/);
  assert.equal(q("select string_agg(event || ':' || (by_user = " + lit(ADMIN) + ")::text, ',' order by id) from backlink_autonomy_service_actor_events"), "designated:true,revoked:true", "the authority that granted and revoked is traced; the actor is never the grantor");
  q("select public._backlink_auto_contact_continuation_assert_acl()");
  pass("F7-5 resolver and authority matrix on PostgreSQL: absent/unknown/non-member/admin/foreign workspace/insufficient permission/revoked/removed/promoted/disabled all fail closed; the engine roles cannot self-assign, revoke or read; events immutable and traced; protected-object ACL assertion green");
}
async function l1RealLeaseRenewal() {
  reset(); members();
  continuable(411);
  let started = 0;
  const t0 = Date.now();
  const out = await runBacklinkAutoContactDurableStep({ env: BOTH, sleep: async () => undefined, openDedicatedAccess: () => access({ slowBeginMs: 50_000, onSlowStart: () => { started++; } }) }, { scheduledAt: new Date().toISOString() });
  const elapsed = Math.round((Date.now() - t0) / 1000);
  assert.ok(started >= 1 && elapsed >= 50, `a real 50 s business operation (${elapsed}s)`);
  assert.ok((out.summary.durable?.lease.renewed ?? 0) >= 1, `the REAL renewal (every 40 s, dedicated connection) progressed during the long call: ${JSON.stringify(out.summary.durable?.lease)}`);
  assert.equal(out.summary.durable?.lease.lost, 0);
  assert.equal(q("select count(*) from automation_workspace_controls where false"), "0");
  assert.equal(q("select (owner_token is null)::text from public.backlink_auto_contact_engine_lease"), "true", "released at the end");
  await closeAll();
  pass(`L1 REAL lease renewal: a ${elapsed}s business call, the 40 s renewal ran on its own connection (renewed=${out.summary.durable?.lease.renewed}), lease kept and released`);
}
async function l2LeaseLossDuringEngagedOperation() {
  reset(); members();
  const a = continuable(421), b = continuable(422);
  const t0 = Date.now();
  const out = await runBacklinkAutoContactDurableStep({
    env: CONT, sleep: async () => undefined, leaseTtlSeconds: 30,
    openDedicatedAccess: () => access({ slowBeginMs: 22_000, onSlowStart: () => { setTimeout(() => { q("update public.backlink_auto_contact_engine_lease set owner_token = gen_random_uuid(), fence = fence + 1, lease_until = clock_timestamp() + interval '10 minutes'"); }, 2_000); } }),
  }, { scheduledAt: new Date().toISOString() });
  const d = out.summary.durable!;
  assert.equal(d.lease.lost, 1, "the renewal reported the takeover: the lease is LOST");
  assert.equal(d.lease.state, "lost");
  assert.equal(Number(q("select count(*) from backlink_auto_contact_decisions where supersedes_decision_id is not null")), 0, "no new action after the loss: no execution begin, no successor");
  assert.ok(Number(q("select count(*) from backlink_auto_contact_preparation_attempts")) <= 1, "only the operation already engaged exists; the second decision was never started");
  assert.equal(d.cursor.commitErrors + d.cursor.advanced, 0, "no cursor write after the loss");
  assert.equal(q("select (owner_token is not null)::text from public.backlink_auto_contact_engine_lease"), "true", "the new owner's lease was not released by the stale one");
  assert.ok(a.root !== b.root && Math.round((Date.now() - t0) / 1000) >= 20);
  await closeAll();
  pass("L2 REAL lease loss during an engaged operation: takeover detected by the renewal, no new reservation or launch, no cursor write, the engaged preparation is neither cancelled nor completed by the stale owner, the new owner's lease untouched");
}

async function childMain() {
  const flags = process.argv[3] ?? "both";
  const out = await runBacklinkAutoContactDurableStep({ env: FLAGSETS[flags] ?? {}, sleep: async () => undefined, openDedicatedAccess: () => access() }, { scheduledAt: new Date().toISOString() });
  console.log(`CHILD_RESULT ${JSON.stringify({ resumed: out.resumedRuns, summary: out.summary })}`);
  await Promise.allSettled(opened.splice(0).map((d) => d.close()));
}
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

async function runPostgres() {
  if (!/^\/private\/tmp\/norixo-auto-orch\.[^/]+\/socket$/.test(socket)) throw new Error("AUTHORIZED_DISPOSABLE_INSTANCE_REQUIRED");
  assert.equal(q("show listen_addresses"), "");
  const keep = new Set(["workspaces", "automation_workspace_controls", "backlink_domains", "backlink_opportunities", "backlink_promotion_applications"]);
  emptyTables = j<string[]>("select jsonb_agg(tablename order by tablename) from pg_tables where schemaname='public'").filter((t) => !keep.has(t));
  try {
    await f1ChainWithoutDesignation(); await f2ChainWithDesignation(); await f3RevocationBetweenActions(); await f4RecoveryWithRevokedActor();
    await f5ChainWithoutCampaignAuthorization(); await f6ResolverMatrix();
    if (process.env.B05D_SKIP_LONG !== "1") { await l1RealLeaseRenewal(); await l2LeaseLossDuringEngagedOperation(); }
    reset();
    console.log(`B05D final integration validation completed: ${passed.length}/${passed.length}`);
  } finally {
    await Promise.allSettled(opened.splice(0).map((database) => database.close()));
  }
}
if (process.argv[2] === "run") runPostgres().catch((error) => { console.error(error); process.exitCode = 1; });
else if (process.argv[2] === "child") childMain().catch((error) => { console.error(error); process.exitCode = 1; });
else { console.error("run only through the harness"); process.exitCode = 2; }
