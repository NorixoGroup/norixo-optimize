/* eslint-disable @typescript-eslint/no-explicit-any -- test doubles and a test transport */
/**
 * Test driver, run ONLY by scripts/backlink-contact-observation-pipeline-postgres-harness.sh against its disposable
 * PostgreSQL 16 (private socket, port 55432, no TCP). SIMULATED: the websites and the contact/domain/opportunity storage.
 * REAL: autonomy worker, task RPCs, resolver, evidence builder, producer login and RPC, evaluator, writer, selection step.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { runOneBacklinkAutonomyWorkerTask } from "../lib/automation/backlink-autonomy-worker";
import { createContactObservationRecorder } from "../lib/automation/backlink-contact-observation-producer";
import { createAutoContactPostgres, type AutoContactPostgresTarget } from "../lib/automation/backlink-auto-contact-postgres";
import { createAutoContactPostgresPorts } from "../lib/automation/backlink-auto-contact-postgres-ports";
import { emptyAutoContactSelectionCounters, runAutoContactSelectionStep } from "../lib/automation/backlink-auto-contact-selection-service";
import { claimNextBacklinkAutonomyTask, completeAutomationTask, createOrGetAutomationTask, failAutomationTask, heartbeatAutomationTask } from "../lib/automation/repositories/automationTasksRepository";
import { listAutomationWorkspaceControlsForBacklinkAutonomy } from "../lib/automation/repositories/automationWorkspaceControlsRepository";
import type { BacklinkRepositoryClient } from "../lib/backlinks/repositories/repositoryClient";

const socket = process.env.PIPELINE_SOCKET ?? "";
if (!socket.startsWith("/private/tmp/norixo-auto-orch.") || process.env.PIPELINE_PORT !== "55432") throw new Error("TEST_INSTANCE_REQUIRED");
const PSQL = "/usr/local/opt/postgresql@16/bin/psql";
const WS = "00000000-0000-4000-8000-000000000001";
const ACTOR = "0000aaaa-0000-4000-8000-00000000aaaa";
const PRODUCER = "norixo_contact_observation_producer";

const lit = (v: unknown): string => v == null ? "null" : typeof v === "number" || typeof v === "boolean" ? String(v) : `'${(typeof v === "object" ? JSON.stringify(v) : String(v)).replaceAll("'", "''")}'`;
function psql(command: string, login?: string, role?: string): string {
  const args = ["-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-h", socket, "-p", "55432", "-d", "postgres", ...(login ? ["-U", login] : [])];
  return execFileSync(PSQL, [...args, "-c", role ? `set role ${role}; ${command}` : command], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}
const rows = (command: string, role?: string): any[] => JSON.parse(psql(command, undefined, role));
const count = (sql: string) => Number(psql(`select count(*) from ${sql}`));

// psql transport for the REAL supabase-style automation repositories
class Query {
  private where: string[] = []; private payload: Record<string, unknown> | null = null; private orderings: string[] = []; private max: number | null = null;
  constructor(private table: string) { if (!["automation_tasks", "automation_workspace_controls"].includes(table)) throw new Error("TABLE_NOT_ALLOWED"); }
  select() { return this; }
  insert(payload: Record<string, unknown>) { this.payload = payload; return this; }
  eq(k: string, v: unknown) { this.where.push(`${k}=${lit(v)}`); return this; }
  is(k: string) { this.where.push(`${k} is null`); return this; }
  order(k: string, o: { ascending: boolean }) { this.orderings.push(`${k} ${o.ascending ? "asc" : "desc"}`); return this; }
  limit(v: number) { this.max = v; return this; }
  private execute(single: boolean) {
    const command = this.payload
      ? `with x as (insert into public.${this.table} (${Object.keys(this.payload).join(",")}) values (${Object.values(this.payload).map(lit).join(",")}) returning *) select coalesce(json_agg(x),'[]'::json) from x`
      : `select coalesce(json_agg(x),'[]'::json) from (select * from public.${this.table}${this.where.length ? ` where ${this.where.join(" and ")}` : ""}${this.orderings.length ? ` order by ${this.orderings.join(",")}` : ""}${this.max != null ? ` limit ${this.max}` : ""}) x`;
    const data = rows(command, "service_role");
    return { data: single ? data[0] ?? null : data, error: null };
  }
  single() { return Promise.resolve(this.execute(true)); }
  maybeSingle() { return Promise.resolve(this.execute(true)); }
  then(resolve: (r: { data: unknown; error: unknown }) => unknown) { return Promise.resolve(this.execute(false)).then(resolve); }
}
const client = {
  from: (table: string) => new Query(table),
  rpc: async (fn: string, args: Record<string, unknown>) => ({
    data: rows(`select coalesce(json_agg(x),'[]'::json) from public.${fn}(${Object.entries(args).map(([k, v]) => `${k} := ${Array.isArray(v) ? `array[${v.map(lit).join(",")}]` : lit(v)}`).join(", ")}) x`, "service_role"),
    error: null,
  }),
} as unknown as BacklinkRepositoryClient;

// ---- simulated sites -----------------------------------------------------------------------------------------------
type Site = { email?: string; person?: "full" | "role-only"; };
function pagesFor(host: string, site: Site) {
  const origin = `https://${host}`;
  const person = site.email && site.person ? `<script type="application/ld+json">${JSON.stringify({ "@type": "Person", name: "Jane Doe", email: site.email, jobTitle: "Editor",
    ...(site.person === "full" ? { worksFor: { "@type": "Organization", url: origin }, knowsAbout: `${origin}/article` } : {}) })}</script>` : "";
  const contact = `<html><head>${person}</head><body><h1>Contact</h1>${site.email ? `<a href="mailto:${site.email}">${site.email}</a>` : ""}
    <form action="/contact" method="post"><input type="email" name="email"><textarea name="message"></textarea><button type="submit">Send</button></form>
    <a href="https://www.linkedin.com/in/${host.split(".")[0]}-editor">LinkedIn</a></body></html>`;
  return async (url: string) => {
    const path = new URL(url).pathname.replace(/\/$/, "");
    const body = path === "/contact" ? contact : path === "" ? `<html><body><a href="/contact">Contact us</a></body></html>` : null;
    return { url, status: body == null ? 404 : 200, contentType: "text/html; charset=utf-8", body: body ?? "" };
  };
}

type Target = { n: number; host: string; domain: string; opportunity: string; promotion: string };
const hex = (prefix: string, n: number) => `${prefix}000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
function target(n: number): Target {
  const t = { n, host: `site${n}.test`, domain: hex("11", n), opportunity: hex("21", n), promotion: hex("51", n) };
  psql(`insert into backlink_domains values (${lit(t.domain)},${lit(WS)},null,${lit(t.host)});
    insert into backlink_opportunities values (${lit(t.opportunity)},${lit(WS)},${lit(t.domain)},null,${lit(`https://${t.host}/article`)},'Blog Article','editorial');
    insert into backlink_promotion_applications values (${lit(t.promotion)},${lit(WS)},${lit(t.domain)},${lit(t.opportunity)})`);
  return t;
}

const producerTarget: AutoContactPostgresTarget = { kind: "socket", directory: socket, port: 55432, database: "postgres", user: PRODUCER };
const recorder = createContactObservationRecorder(producerTarget);
let runs = 0;

/** One real worker step on one fresh autonomy run. The claim is dated 60 s ago: only the heartbeat keeps the lease valid. */
async function resolve(t: Target, site: Site) {
  const run = hex("61", ++runs), task = hex("41", runs), at = new Date(Date.now() - 60_000).toISOString();
  psql(`insert into automation_runs(id,workspace_id,system,run_kind,idempotency_key,status,trigger_source,scheduled_at,started_at) values (${lit(run)},${lit(WS)},'backlinks','backlinks.autonomy','pipeline-${runs}','running','internal',${lit(at)},${lit(at)});
    insert into automation_tasks(id,workspace_id,run_id,system,task_kind,task_key,status,scheduled_at,available_at,input) values (${lit(task)},${lit(WS)},${lit(run)},'backlinks','backlinks.contact_resolution','contact-resolution:${t.opportunity}:${t.domain}','queued',${lit(at)},${lit(at)},
      ${lit({ promotionApplicationId: t.promotion, domainId: t.domain, opportunityId: t.opportunity, actorUserId: ACTOR })})`);
  const contacts = () => rows(`select coalesce(json_agg(c),'[]'::json) from backlink_contacts c where domain_id=${lit(t.domain)}`);
  const result = await runOneBacklinkAutonomyWorkerTask({
    runtimeConfig: () => ({ autonomyEnabled: true }),
    getWorkspaceControl: async () => (await listAutomationWorkspaceControlsForBacklinkAutonomy(client, 10)).find((c) => c.workspaceId === WS) ?? null,
    claimNextAllowedTask: (input: any) => claimNextBacklinkAutonomyTask(client, input),
    heartbeatTask: (input: any) => heartbeatAutomationTask(client, input),
    completeTask: (input: any) => completeAutomationTask(client, input),
    failTask: (input: any) => failAutomationTask(client, input),
    createOrGetTask: (input: any) => createOrGetAutomationTask(client, input),
    getDependencyOutput: async () => null, getActorUserId: async () => ACTOR,
    resolution: {
      getDomain: async () => ({ id: t.domain, workspace_id: WS, hostname: t.host, lifecycle_status: "active", archived_at: null }),
      getOpportunity: async () => ({ id: t.opportunity, workspace_id: WS, domain_id: t.domain, lifecycle_status: "active", archived_at: null }),
      listContactsByDomain: async () => contacts(),
      createContact: async (_w: string, _a: string, c: any) => ({ id: psql(`insert into backlink_contacts(workspace_id,domain_id,email_normalized,contact_status,linkedin_url,contact_form_url,full_name,role_title)
        values (${[WS, t.domain, c.email_normalized, c.contact_status, c.linkedin_url, c.contact_form_url, c.full_name, c.role_title].map(lit).join(",")}) returning id`) }),
      fetchPage: pagesFor(t.host, site),
      // replayed inside the lease: the second call must not create anything
      recordObservations: async (input: any) => {
        const first = await recorder(input), before = count("backlink_contact_observations");
        if (first.failed === 0) { assert.deepEqual(await recorder(input), first); assert.equal(count("backlink_contact_observations"), before, "replay duplicated an observation"); }
        return first;
      },
    },
  } as any, { workspaceId: WS, runId: run, workerId: "pipeline-worker", at });
  assert.ok(result.kind === "terminal" && result.reasonCodes.includes("CONTACT_SELECTION_REQUIRED"), `worker: ${result.kind} ${result.reasonCodes} ${psql(`select coalesce(error_message,'') from automation_tasks where id=${lit(task)}`)}`);
  psql(`update automation_runs set status='completed', completed_at=now() where id=${lit(run)}`);
  const output = rows(`select json_agg(output) from automation_tasks where id=${lit(task)}`)[0];
  return { task, result, output, evidence: output.observationEvidence };
}

const login = (user: string): AutoContactPostgresTarget => ({ kind: "socket", directory: socket, port: 55432, database: "postgres", user });
const database = createAutoContactPostgres({ writer: login("norixo_auto_contact_selection_writer"), evaluator: login("norixo_contact_selection_evaluator") });
const ports = createAutoContactPostgresPorts(database);
/** The production selection step (listing, writer, attempt report). */
async function select() {
  const control = (await listAutomationWorkspaceControlsForBacklinkAutonomy(client, 10)).find((c) => c.workspaceId === WS)!;
  const counters = emptyAutoContactSelectionCounters();
  const results = await runAutoContactSelectionStep(ports, { control, counters });
  assert.equal(counters.selectionErrors + counters.listErrors + counters.attemptReportErrors, 0, JSON.stringify(counters));
  return { counters, of: (task: string) => results.find((r) => r.sourceResolutionTaskId === task)! };
}
const observations = (task: string) => count(`backlink_contact_observations where source_task_id=${lit(task)}`);
const selected = (task: string) => psql(`select c.email_normalized from backlink_auto_contact_decisions d join backlink_contacts c on c.id=d.selected_contact_id where d.source_resolution_task_id=${lit(task)}`);
const pass = (label: string) => console.log(`PASS ${label}`);

async function main() {
  // 1. historic situation: no producer login yet. The resolution succeeds, the failure is visible, nothing is invented.
  const historic = target(1);
  const before = await resolve(historic, { email: "jane@site1.test", person: "full" });
  assert.equal(before.evidence.recorded, 0); assert.equal(before.evidence.failed, 1);
  assert.ok(before.result.reasonCodes.includes("CONTACT_OBSERVATION_RECORD_FAILED"));
  let pass1 = await select();
  assert.equal(pass1.of(before.task).outcome, "DEFERRED");
  assert.deepEqual(pass1.of(before.task).reasonCodes, ["UNCERTAIN_CANDIDATES"]);
  assert.equal(pass1.counters.technicalDeferrals.total, 0);
  pass(`without the producer login: resolution completed, CONTACT_OBSERVATION_RECORD_FAILED ${JSON.stringify(before.evidence.errorCodes)}, 0 observation, business DEFERRED`);

  // 2. owner configuration, then a NEW resolution of the same opportunity
  execFileSync(PSQL, ["-X", "-q", "-v", "ON_ERROR_STOP=1", "-h", socket, "-p", "55432", "-d", "postgres", "-f", "scripts/backlink-contact-observation-producer-owner-setup.sql"], { stdio: ["ignore", "pipe", "pipe"] });
  const contactsBefore = count(`backlink_contacts where domain_id=${lit(historic.domain)}`);
  const after = await resolve(historic, { email: "jane@site1.test", person: "full" });
  assert.deepEqual([after.evidence.recorded, after.evidence.failed, after.evidence.documentedContacts], [1, 0, 1], JSON.stringify(after.evidence));
  assert.equal(observations(after.task), 1); assert.equal(observations(before.task), 0, "no retroactive observation");
  assert.equal(count(`backlink_contacts where domain_id=${lit(historic.domain)}`), contactsBefore, "contacts duplicated");
  assert.ok(after.output.createdContactIds.length + after.output.existingContactIds.length >= 2);
  pass("observation recorded by the dedicated login during the lease (kept alive by the heartbeat), replay idempotent, contacts reused");
  pass1 = await select();
  assert.equal(pass1.of(after.task).outcome, "AUTO_SELECTED", JSON.stringify(pass1.of(after.task)));
  assert.equal(selected(after.task), "jane@site1.test");
  pass("re-resolution of the historic opportunity: AUTO_SELECTED with e-mail-less candidates (form, LinkedIn) present");

  // 3. BLOCKED for lack of any e-mail, then new contacts for the same opportunity
  const formsOnly = target(2);
  const blocked = await resolve(formsOnly, {});
  assert.equal((await select()).of(blocked.task).outcome, "BLOCKED");
  const unblocked = await resolve(formsOnly, { email: "jane@site2.test", person: "full" });
  assert.equal((await select()).of(unblocked.task).outcome, "AUTO_SELECTED");
  pass("a source BLOCKED for lack of e-mail does not prevent a later resolution of the opportunity: AUTO_SELECTED");

  // 4. insufficient documentation stays DEFERRED; an undeliverable address is never selected
  const bare = target(3), roleOnly = target(4), bounced = target(5), broken = target(6);
  const s3 = await resolve(bare, { email: "jane@site3.test" });
  const s4 = await resolve(roleOnly, { email: "jane@site4.test", person: "role-only" });
  const s5 = await resolve(bounced, { email: "jane@site5.test", person: "full" });
  const s6 = await resolve(broken, { email: "jane@site6.test", person: "full" });
  assert.equal(s3.evidence.documentedContacts, 0); assert.equal(observations(s3.task), 0);
  psql(`insert into backlink_contact_mailbox_verifications(workspace_id,contact_id,verification_key,email_fingerprint,provider,result,checked_at)
    select ${lit(WS)}, id, 'pipeline-bounce', encode(sha256(convert_to(email_normalized,'UTF8')),'hex'), 'simulated', 'undeliverable', now() from backlink_contacts where domain_id=${lit(bounced.domain)} and email_normalized is not null`);
  psql(`update backlink_contacts set email_normalized='Not An Address' where domain_id=${lit(broken.domain)} and email_normalized is not null`);
  const pass4 = await select();
  assert.deepEqual([pass4.of(s3.task).outcome, pass4.of(s3.task).reasonCodes], ["DEFERRED", ["UNCERTAIN_CANDIDATES"]]);
  assert.deepEqual([pass4.of(s4.task).outcome, pass4.of(s4.task).reasonCodes], ["DEFERRED", ["SCORE_BELOW_THRESHOLD"]]);
  pass("insufficient evidence stays DEFERRED (no structured person; role without published relevance scores 80 < 85)");
  assert.equal(pass4.of(s5.task).outcome, "BLOCKED"); assert.equal(selected(s5.task), "");
  pass("a documented but undeliverable address is not selected");
  assert.deepEqual(pass4.counters.technicalDeferrals, { total: 1, CANONICAL_READ_FAILED: 1, CANONICAL_SNAPSHOT_INVALID: 0 }, JSON.stringify(pass4.of(s6.task)));
  pass("unreadable canonical facts are counted as technicalDeferrals; business deferrals are not");

  // 5. permissions and side effects
  const denied = (sql: string, user?: string, role?: string) => assert.throws(() => psql(sql, user, role), /permission denied|FORBIDDEN/);
  denied("select * from backlink_contacts", PRODUCER);
  denied("select * from backlink_contact_observations", PRODUCER);
  denied(`select public.record_authoritative_backlink_auto_contact_decision(${lit(WS)},${lit(after.task)},'pipeline-forbidden-0001',null)`, PRODUCER);
  const record = `select public.record_backlink_contact_observation_context(${[WS, historic.domain, historic.opportunity, historic.domain, after.task].map(lit).join(",")},'https://site1.test/contact','mailto','a@site1.test',now(),'Editor','a@site1.test Editor','contact-resolution-selection-v1',repeat('a',64))`;
  denied(record, undefined, "service_role"); denied(record, "norixo_auto_contact_selection_writer"); denied(record, "norixo_contact_selection_evaluator");
  assert.equal(count("backlink_outreach"), 0); assert.equal(count("backlink_outreach_attempts"), 0); assert.equal(count("backlink_campaigns"), 0);
  assert.equal(count("(select 1 from backlink_auto_contact_decisions where outcome='AUTO_SELECTED' group by source_resolution_task_id having count(*)>1) x"), 0);
  pass("producer login reads nothing and decides nothing; other identities cannot record; no campaign, outreach or send attempt");
  await database.close();
  console.log("CONTACT OBSERVATION PIPELINE completed");
}
main().catch(async (error) => { console.error(error?.message ?? error, error?.stderr?.toString() ?? ""); await database.close().catch(() => {}); process.exit(1); });
