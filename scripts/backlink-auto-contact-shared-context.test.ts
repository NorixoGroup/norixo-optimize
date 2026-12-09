/** ALT-01-C R4-D: prepared, NOT executed. Run only through the dedicated disposable harness.
 * S01-S14, review findings R1-R9, D-01..D-08, N-2/N-3/N-4/N-8 and the R5 ACL closure. Real SQL functions and dedicated logins; fixtures are owner-seeded.
 * Concurrency proofs use distinct PostgreSQL sessions and observed lock waits; no elapsed-time assumption proves an ordering.
 * Identity rules: LOGIN roles connect with -U (session_user checks are real). NOLOGIN API roles are exercised with SET ROLE
 * by the disposable superuser: current_user (ACL) is the role, session_user stays the superuser, no privilege is added.
 * Historical migrations, TS evaluator and parity lock are never changed by this test.
 */
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { createCanonicalContactSelectionReader } from "../lib/backlinks/services/contactSelectionCanonicalSnapshot";
const asyncExec = promisify(execFile);
const socket = process.env.ALT01C_SOCKET ?? "";
if (process.env.ALT01C_VALIDATION_AUTHORIZED !== "yes" || !/^\/private\/tmp\/norixo-auto-orch\.[^/]+\/socket$/.test(socket)
  || process.env.ALT01C_PORT !== "55432") throw new Error("AUTHORIZED_DISPOSABLE_INSTANCE_REQUIRED");
const bin = "/usr/local/opt/postgresql@16/bin/psql";
const args = ["-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-h", socket, "-p", "55432", "-d", "postgres"];
const writer = "norixo_auto_contact_selection_writer";
const ws = "00000000-0000-4000-8000-000000000001", ws2 = "00000000-0000-4000-8000-000000000002";
const dom = "10000000-0000-4000-8000-000000000001", opp = "20000000-0000-4000-8000-000000000001";
const promotion = "50000000-0000-4000-8000-000000000001";
const admin = "0000aaaa-0000-4000-8000-00000000aaaa";
const lit = (v: unknown) => v == null ? "null" : `'${String(v).replaceAll("'", "''")}'`;
function q(sql: string, role?: string): string {
  return execFileSync(bin, [...args, ...(role ? ["-U", role] : []), "-c", sql], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}
async function concurrent(sql: string, role?: string, app: string = randomUUID(), env: Record<string, string> = {}): Promise<string> {
  return (await asyncExec(bin, [...args, ...(role ? ["-U", role] : []), "-c", sql],
    { env: { ...process.env, PGAPPNAME: app, ...env }, maxBuffer: 8 * 1024 * 1024 })).stdout.trim();
}
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** One persistent psql session: a statement has completed (its locks are held) when send() resolves. */
class Session {
  private out = ""; private err = ""; private exit: number | null | undefined;
  private proc; private done: Promise<void>;
  constructor(app: string, role?: string) {
    this.proc = spawn(bin, [...args, ...(role ? ["-U", role] : [])], { env: { ...process.env, PGAPPNAME: app }, stdio: ["pipe", "pipe", "pipe"] });
    this.proc.stdout.on("data", (d) => { this.out += String(d); });
    this.proc.stderr.on("data", (d) => { this.err += String(d); });
    this.done = new Promise((resolve) => this.proc.on("close", (code) => { this.exit = code; resolve(); }));
  }
  async send(sql: string): Promise<string> {
    const mark = `__mark_${randomUUID()}__`;
    this.proc.stdin.write(`${sql};\nselect '${mark}';\n`);
    for (let i = 0; i < 2000; i++) {
      const at = this.out.indexOf(mark);
      if (at >= 0) { const result = this.out.slice(0, at).trim(); this.out = this.out.slice(at + mark.length).trimStart(); return result; }
      assert.equal(this.exit, undefined, `session ended: ${this.err}`);
      await pause(10);
    }
    return assert.fail(`session statement did not complete: ${this.err}`);
  }
  async close() { this.proc.stdin.end(); await this.done; }
}
async function holding<T>(statement: string, body: () => T | Promise<T>, app = "alt01c-holder", role?: string): Promise<T> {
  const session = new Session(app, role);
  try { await session.send(`begin; ${statement}`); return await body(); }
  finally { await session.send("rollback"); await session.close(); }
}
/** Observes the server-side wait; the poll interval only bounds the observation and proves nothing by itself. */
async function waitBlocked(app: string) {
  for (let i = 0; i < 400; i++) {
    if (q(`select count(*) from pg_stat_activity where application_name=${lit(app)} and wait_event_type='Lock'`) !== "0") return;
    await pause(10);
  }
  assert.fail(`${app} never reached a lock wait`);
}
const j = <T = any>(sql: string, role?: string): T => JSON.parse(q(sql, role));
function rpc(name: string, values: unknown[], role = writer): any {
  assert.match(name, /^[a-z_]+$/);
  return j(`select to_jsonb(x) from public.${name}(${values.map(lit).join(",")}) x`, role);
}
function fails(sql: string, role?: string, expected?: RegExp) {
  try { q(sql, role); assert.fail("expected SQL refusal"); }
  catch (error) {
    if (error instanceof assert.AssertionError) throw error;
    if (expected) assert.match(String((error as { stderr?: unknown }).stderr), expected);
  }
}
const state = (id: string) => j(`select to_jsonb(x) from public.backlink_auto_contact_continuations x where predecessor_decision_id=${lit(id)}`);
const due = (id: string) => q(`update public.backlink_auto_contact_continuations set next_attempt_at='2000-01-01' where predecessor_decision_id=${lit(id)}`);
const begin = (id: string) => rpc("begin_backlink_auto_contact_continuation_attempt", [ws, id]);
const execute = (id: string, token: string) => rpc("record_authoritative_backlink_auto_contact_continuation", [ws, id, token]);
const report = (id: string, token: string) => rpc("record_backlink_auto_contact_continuation_error", [ws, id, token]);
const run = (id: string) => { const a = begin(id); assert.equal(a.disposition, "READY"); return { token: a.attempt_id, result: execute(id, a.attempt_id) }; };
const events = (id: string) => Number(q(`select count(*) from backlink_auto_contact_continuation_events where predecessor_decision_id=${lit(id)}`));
const ref = () => q("select clock_timestamp()");
function evaluate(task: string, anchor: string | null, at = ref()) {
  return j(`select public._backlink_contact_selection_evaluate_internal(${lit(ws)},${lit(task)},${lit(at)}::timestamptz,${lit(anchor)}::uuid)`);
}
type Evidence = { role?: string; url?: string; context?: string };
function evidence(task: string, contact: string, full: boolean, age = "1 hour", o: Evidence = {}) {
  const id = randomUUID(), role = o.role ?? "Editor";
  const context = o.context != null ? lit(o.context) : `(jsonb_build_object('email',c.email_normalized,'jobTitle',${lit(role)}) ${full ? "|| jsonb_build_object('organizationUrl','https://fixture.test','subjectUrl','https://fixture.test/article')" : ""})::text`;
  q(`insert into backlink_contact_observations(id,workspace_id,domain_id,opportunity_id,contact_id,source_task_id,producer,source_url,observation_type,facts,contract_version,collected_at,fingerprint)
     select ${lit(id)},${lit(ws)},${lit(dom)},${lit(opp)},c.id,${lit(task)},'fixture',${lit(o.url ?? "https://fixture.test/team")},'mailto',jsonb_build_object('value',c.email_normalized),
     'contact-observation-sql-v1',clock_timestamp()-${lit(age)}::interval,encode(sha256(convert_to(${lit(id)},'UTF8')),'hex') from backlink_contacts c where c.id=${lit(contact)};
     insert into backlink_contact_observation_context(observation_id,role_title,context_text,extractor_version,content_fingerprint,context_fingerprint)
     select ${lit(id)},${lit(role)},${context},'contact-resolution-selection-v1',repeat('a',64),repeat('b',64) from backlink_contacts c where c.id=${lit(contact)};`);
}
function appendCandidate(task: string, id: string, email: string | null) {
  q(`insert into backlink_contacts(id,workspace_id,domain_id,email_normalized,contact_status) values(${lit(id)},${lit(ws)},${lit(dom)},${lit(email)},'unverified');
     update automation_tasks set output=jsonb_set(output,'{createdContactIds}',(output->'createdContactIds')||jsonb_build_array(${lit(id)}::text)) where id=${lit(task)}`);
}
function addContact(task: string, full = false, age = "1 hour", email?: string, o: Evidence = {}) {
  const id = randomUUID();
  appendCandidate(task, id, email ?? `${id}@fixture.test`);
  evidence(task, id, full, age, o); return id;
}
function fixture(n: number, count = 2) {
  const task = q(`select public.__mk(${n},${lit(count === 1 ? "single" : "ok")})`);
  const contacts = [q(`select public.__a(${n})`), ...(count > 1 ? [q(`select public.__b(${n})`)] : [])];
  while (contacts.length < count) contacts.push(addContact(task));
  const root = rpc("record_authoritative_backlink_auto_contact_decision", [ws, task, `initial-shared-context-${task}`, null]);
  assert.equal(root.disposition, "created"); return { task, contacts, root: root.decision_id as string };
}
function trigger(id: string, reasons = ["MAILBOX_UNDELIVERABLE"]) {
  q(`insert into backlink_auto_contact_decision_resumes(decision_id,workspace_id,source_resolution_task_id,state,last_reason_codes,terminal_at)
     select id,workspace_id,source_resolution_task_id,'alternative_required',${lit(JSON.stringify(reasons))}::jsonb,clock_timestamp()
     from backlink_auto_contact_decisions where id=${lit(id)} on conflict do nothing`);
}
/** The real mailbox RPC under its real API role (NOLOGIN service_role through SET ROLE); fixtures are read by the owner. */
function mailboxSql(contact: string, key: string, result: string) {
  const f = j(`select jsonb_build_object('ws',c.workspace_id,'fp',encode(sha256(convert_to(c.email_normalized,'UTF8')),'hex')) from backlink_contacts c where c.id=${lit(contact)}`);
  return `set role service_role; select to_jsonb(x) from public.record_backlink_contact_mailbox_verification_and_maybe_promote(${lit(f.ws)},${lit(contact)},${lit(key)},${lit(f.fp)},'fixture',${lit(result)},clock_timestamp()) x`;
}
function undeliverable(id: string) {
  const contact = q(`select selected_contact_id from backlink_auto_contact_decisions where id=${lit(id)}`);
  assert.equal(j(mailboxSql(contact, `shared-context-reject-${id}`, "undeliverable")).disposition, "created");
}
function reject(id: string, reasons = ["MAILBOX_UNDELIVERABLE"]) { undeliverable(id); trigger(id, reasons); }
const beginPrep = (id: string) => rpc("begin_backlink_auto_contact_continuation_preparation", [ws, id]);
const prepareWith = (id: string, token: string) => rpc("prepare_backlink_auto_contact_continuation", [ws, id, token]);
const reportPrep = (id: string, token: string) => rpc("record_backlink_auto_contact_continuation_preparation_error", [ws, id, token]);
function prepToken(id: string): string { const a = beginPrep(id); assert.equal(a.disposition, "READY", JSON.stringify(a)); return a.attempt_id; }
function prepare(id: string) { const r = prepareWith(id, prepToken(id)); assert.equal(r.disposition, "created", JSON.stringify(r)); return r; }
function refusedPrep(id: string, code: string) {
  const a = beginPrep(id); assert.equal(a.disposition, "NOT_ELIGIBLE", JSON.stringify(a)); assert.equal(a.attempt_id, null);
  assert.ok(a.reason_codes.includes(code), JSON.stringify(a));
}
const retries = (id: string) => j(`select coalesce((select to_jsonb(x) from public.backlink_auto_contact_preparation_retries x where predecessor_decision_id=${lit(id)}),'null'::jsonb)`);
const duePrep = (id: string) => q(`update public.backlink_auto_contact_preparation_retries set next_attempt_at='2000-01-01' where predecessor_decision_id=${lit(id)}`);
const notices = (id: string) => j<{ reason: string; category: string }[]>(`select coalesce(jsonb_agg(jsonb_build_object('reason',reason,'category',category) order by id),'[]'::jsonb) from public.backlink_auto_contact_continuation_notices where decision_id=${lit(id)}`);
const resumeBegin = (id: string) => rpc("begin_backlink_auto_contact_decision_resume", [ws, id]);
const resumeDue = (id: string) => q(`update public.backlink_auto_contact_decision_resumes set next_attempt_at='2000-01-01' where decision_id=${lit(id)}`);
const successors = (id: string) => Number(q(`select count(*) from backlink_auto_contact_decisions where supersedes_decision_id=${lit(id)}`));
const enable = (on: boolean) => q(`update automation_workspace_controls set backlink_autonomy_enabled=${on} where workspace_id=${lit(ws)}`);
const sourceLock = (task: string) => `select pg_advisory_xact_lock(hashtextextended('backlink_contact_selection:source:${ws}:${task}',0))`;
const rowLock = (contact: string) => `select 1 from backlink_contacts where id=${lit(contact)} for update`;
const executeSql = (id: string, token: string) => `select to_jsonb(x) from public.record_authoritative_backlink_auto_contact_continuation(${lit(ws)},${lit(id)},${lit(token)}) x`;
const prepareSql = (id: string, token: string) => `select to_jsonb(x) from public.prepare_backlink_auto_contact_continuation(${lit(ws)},${lit(id)},${lit(token)}) x`;
function ready(n: number) { const f = fixture(n); reject(f.root); evidence(f.task, f.contacts[1]!, true); return f; }
function insertOutreach(contact: string) {
  const id = randomUUID();
  q(`insert into backlink_outreach(id,workspace_id,contact_id,opportunity_id,current_attempt) values(${lit(id)},${lit(ws)},${lit(contact)},${lit(opp)},0)`);
  return id;
}
const successorInsert = (root: string, contact: string, depth: number) => `insert into backlink_auto_contact_decisions(workspace_id,promotion_application_id,opportunity_id,source_resolution_task_id,selected_contact_id,outcome,policy_version,score,reasons,observation_ids,facts_fingerprint,producer,idempotency_key,supersedes_decision_id,chain_depth)
  select workspace_id,promotion_application_id,opportunity_id,source_resolution_task_id,${lit(contact)},outcome,policy_version,score,reasons,observation_ids,facts_fingerprint,producer,'alt01c-lineage-'||gen_random_uuid(),id,${depth} from backlink_auto_contact_decisions where id=${lit(root)}`;
function humanSql(task: string, contact: string) {
  const fp = q(`select public.__humanfp(${lit(task)})`);
  return `set role authenticated; select set_config('request.jwt.claim.sub',${lit(admin)},false); select to_jsonb(x) from public.record_backlink_contact_selection_decision(${lit(ws)},${lit(promotion)},${lit(task)},${lit(contact)},${lit(fp)},${lit(`alt01c-human-${task}`)},'HUMAN_REVIEW_SELECTED',true) x`;
}
function tableDigests(): Record<string, string> {
  const union = q(`select string_agg(format('select %L as t, coalesce(md5(string_agg(r::text, chr(10) order by r::text)),%L) as h from public.%I r', c.relname, '-', c.relname), ' union all ') from pg_class c where c.relnamespace='public'::regnamespace and c.relkind='r'`);
  return j(`select jsonb_object_agg(t,h) from (${union}) x`);
}
const changedTables = (a: Record<string, string>, b: Record<string, string>) => Object.keys({ ...a, ...b }).filter((t) => a[t] !== b[t]).sort();
type Evaluation = Record<string, any>;
/** Same canonical data, same reference time: PostgreSQL result versus the UNCHANGED TypeScript reader/evaluator. */
async function parity(taskId: string, snapshot: unknown, sql: Evaluation, label: string) {
  const client = { rpc: async (_name: "read_backlink_contact_selection_snapshot", _args: { p_workspace: string; p_task: string }) =>
    snapshot == null ? { data: null, error: { message: "canonical read failed" } } : { data: snapshot, error: null } };
  const ts: Evaluation = await createCanonicalContactSelectionReader(client)(ws, taskId);
  assert.equal(ts.outcome, sql.outcome, `${label}: outcome`);
  assert.equal(ts.selectedContactId, sql.selectedContactId, `${label}: contact`);
  assert.deepEqual(ts.reasonCodes, sql.reasonCodes, `${label}: reasons`);
  assert.equal(ts.assessments !== undefined, sql.assessments !== undefined, `${label}: assessments presence`);
  if (sql.assessments !== undefined) assert.deepEqual(ts.assessments, sql.assessments, `${label}: assessments`);
  return sql.assessments !== undefined;
}
/** The contextual snapshot is reshaped IN THE TEST (candidate set = effective set) so the TS reader needs no change. */
async function contextualParity(taskId: string, anchor: string, at: string, label: string) {
  const { candidateContext, effectiveCandidateIds, ...rest } = j(`select public._backlink_contact_selection_snapshot_internal(${lit(ws)},${lit(taskId)},${lit(at)}::timestamptz,${lit(anchor)}::uuid)`);
  assert.ok(candidateContext && effectiveCandidateIds.length > 0, `${label}: contextual snapshot`);
  await parity(taskId, { ...rest, sourceCandidateIds: effectiveCandidateIds }, evaluate(taskId, anchor, at), label);
}
function scan(limit = 100): any[] {
  return j(`select coalesce(jsonb_agg(x),'[]'::jsonb) from public.discover_backlink_auto_contact_continuations(${lit(ws)},${limit}) x`, writer);
}
type Scenario = [n: number, label: string, kind: string, age: string, assessed: boolean, mutate: (task: string, a: string, b: string) => void];
const set = (contact: string, change: string) => q(`update backlink_contacts set ${change} where id=${lit(contact)}`);
const suppress = (contact: string) => q(`insert into backlink_email_suppressions select workspace_id,email_normalized from backlink_contacts where id=${lit(contact)}`);
const baselineAttempt = "9a000000-0000-4000-8000-000000000109", solicitedAttempt = "9a000000-0000-4000-8000-000000000206";
const scenarios: Scenario[] = [
  [101, "ranked", "ok", "1 hour", true, () => {}],
  [102, "tie", "tie", "1 hour", true, () => {}],
  [103, "single", "single", "1 hour", true, () => {}],
  [104, "expired", "single", "31 days", true, () => {}],
  [105, "all-suppressed", "ok", "1 hour", true, (_t, a, b) => { suppress(a); suppress(b); }],
  [106, "suppressed-top", "ok", "1 hour", true, (_t, a) => { suppress(a); }],
  [107, "archived-top", "ok", "1 hour", true, (_t, a) => { set(a, "archived_at=now(),contact_status='archived'"); }],
  [108, "opposed-top", "ok", "1 hour", true, (_t, a) => { set(a, "do_not_contact_at=now()"); }],
  [109, "prior-attempt-top", "ok", "1 hour", true, (_t, a) => { q(`insert into backlink_outreach_attempts(id,workspace_id,recipient) select ${lit(baselineAttempt)},workspace_id,email_normalized from backlink_contacts where id=${lit(a)}`); }],
  [110, "mailbox-undeliverable-top", "ok", "1 hour", true, (_t, a) => { j(mailboxSql(a, "alt01c-baseline-110", "undeliverable")); }],
  [111, "generic-mailbox", "single", "1 hour", true, (t) => { addContact(t, true, "1 hour", "info@fixture.test"); }],
  [112, "foreign-company-domain", "single", "1 hour", true, (t) => { addContact(t, true, "1 hour", "editor112@elsewhere.test"); }],
  [113, "unofficial-source-url", "ok", "1 hour", true, (t, _a, b) => { evidence(t, b, true, "1 hour", { url: "https://elsewhere.test/team" }); }],
  [114, "mismatched-email", "ok", "1 hour", false, (_t, _a, b) => { set(b, "email_normalized='moved114@fixture.test'"); }],
  [115, "null-email", "single", "1 hour", false, (t) => { appendCandidate(t, randomUUID(), null); }],
  [116, "marketing-manager", "single", "1 hour", true, (t, a) => { addContact(t, true, "1 hour", undefined, { role: "Marketing Manager" }); suppress(a); }],
  [117, "contradictory-roles", "ok", "1 hour", true, (t, _a, b) => { evidence(t, b, true, "1 hour", { role: "Writer" }); }],
  [118, "invalid-context", "ok", "1 hour", true, (t, _a, b) => { evidence(t, b, true, "1 hour", { context: "not json" }); }],
  [119, "future-evidence", "ok", "1 hour", true, (t, _a, b) => { evidence(t, b, true, "-1 hour"); }],
  [120, "missing-context", "ok", "1 hour", false, (t, _a, b) => { q(`insert into backlink_contact_observations(id,workspace_id,domain_id,opportunity_id,contact_id,source_task_id,producer,source_url,observation_type,facts,contract_version,collected_at,fingerprint)
    select gen_random_uuid(),workspace_id,domain_id,${lit(opp)},id,${lit(t)},'fixture','https://fixture.test/team','mailto',jsonb_build_object('value',email_normalized),'contact-observation-sql-v1',clock_timestamp(),repeat('d',64) from backlink_contacts where id=${lit(b)}`); }],
  [121, "domain-mismatch", "ok", "1 hour", false, (_t, _a, b) => { set(b, "domain_id='10000000-0000-4000-8000-000000000099'"); }],
  [122, "below-threshold", "tie", "1 hour", true, (_t, _a, b) => { suppress(b); }],
];
async function baseline() {
  q(`create table public.__alt01c_baseline(n integer primary key,task uuid,at timestamptz,captured jsonb,evaluation jsonb);
     create function public.__alt01c_capture(p_ws uuid,p_task uuid,p_at timestamptz) returns jsonb language plpgsql as $capture$
     begin return jsonb_build_object('snapshot',public._backlink_contact_selection_snapshot_internal(p_ws,p_task,p_at));
     exception when others then return jsonb_build_object('error',sqlerrm); end $capture$`);
  for (const [n, , kind, age, , mutate] of scenarios) {
    const task = q(`select public.__mk(${n},${lit(kind)},${lit(age)}::interval)`);
    mutate(task, q(`select public.__a(${n})`), q(`select public.__b(${n})`));
    q(`insert into __alt01c_baseline select ${n},${lit(task)},t,public.__alt01c_capture(${lit(ws)},${lit(task)},t),
      public._backlink_contact_selection_evaluate_internal(${lit(ws)},${lit(task)},t) from (select clock_timestamp() as t) x`);
  }
  // A resume stopped BEFORE C: C must record it in the durable inbox without touching the lifecycle row.
  const stopped = fixture(190);
  q(`insert into backlink_auto_contact_decision_resumes(decision_id,workspace_id,source_resolution_task_id,state,last_reason_codes,terminal_at)
     values(${lit(stopped.root)},${lit(ws)},${lit(stopped.task)},'refused','["SELECTED_CONTACT_NOT_IN_SOURCE"]',clock_timestamp());
     create table public.__alt01c_backfill as select r.decision_id,md5(r::text) as h from backlink_auto_contact_decision_resumes r`);
  uninventoriedInstall();
  console.log(`Captured S01 ${scenarios.length} initial snapshots/results before C`);
}
async function verify() {
  assert.equal(q("select count(*) from pg_proc where oid='public._backlink_contact_selection_evaluate_internal(uuid,uuid,timestamptz,uuid)'::regprocedure"), "1");
  const baselines = j<any[]>("select jsonb_agg(x order by x.n) from __alt01c_baseline x");
  assert.equal(baselines.length, scenarios.length);
  const reasons = new Set<string>(); let assessed = 0;
  for (const b of baselines) {
    const [, label, , , expectAssessments] = scenarios.find((s) => s[0] === b.n)!;
    const after = j(`select public.__alt01c_capture(${lit(ws)},${lit(b.task)},${lit(b.at)}::timestamptz)`);
    assert.deepEqual(after, b.captured, `S01 ${label}: complete snapshot or identical read error`);
    const ev = evaluate(b.task, null, b.at); assert.deepEqual(ev, b.evaluation, `S01 ${label}: complete result including digest`);
    assert.equal(ev.assessments !== undefined, expectAssessments, `S01 ${label}: expected comparison shape ${JSON.stringify(ev)}`);
    if (await parity(b.task, after.snapshot ?? null, ev, `S01 ${label}`)) assessed++;
    for (const r of ev.reasonCodes) reasons.add(r);
  }
  assert.equal(assessed, scenarios.filter((s) => s[4]).length, "every expected assessment comparison was performed");
  for (const r of ["THRESHOLD_AND_GAP_MET","GAP_BELOW_THRESHOLD","SINGLE_ADMISSIBLE_CANDIDATE","UNCERTAIN_CANDIDATES","SCORE_BELOW_THRESHOLD","NO_ADMISSIBLE_CANDIDATE","CANONICAL_READ_FAILED","CANONICAL_SNAPSHOT_INVALID"])
    assert.ok(reasons.has(r), `S01 scenario matrix must exercise ${r}: ${[...reasons].join(",")}`);
  const backfilled = j(`select to_jsonb(b) from __alt01c_backfill b`);
  assert.deepEqual(notices(backfilled.decision_id), [{ reason: "SELECTED_CONTACT_NOT_IN_SOURCE", category: "definitive_stop" }]);
  assert.equal(q(`select md5(r::text) from backlink_auto_contact_decision_resumes r where decision_id=${lit(backfilled.decision_id)}`), backfilled.h, "backfill never rewrites a lifecycle row");
  console.log("S01 initial equivalence and SQL/TS parity after C; pre-existing stop recorded");

  const f = fixture(201); evidence(f.task,f.contacts[1]!,true); reject(f.root);
  q(`update backlink_contacts set email_normalized='changed-201@fixture.test' where id=${lit(f.contacts[0])}`);
  const t = ref(), e = evaluate(f.task,f.root,t);
  assert.equal(e.outcome,"AUTO_SELECTED"); assert.equal(e.selectedContactId,f.contacts[1]);
  prepare(f.root); const made=run(f.root); assert.equal(made.result.disposition,"created"); const child=made.result.successor_decision_id;
  assert.deepEqual(execute(f.root,made.token),made.result,"token replay freezes complete result");
  const beforeEvents=events(f.root); report(f.root,made.token); assert.equal(events(f.root),beforeEvents);
  assert.equal(rpc("prepare_backlink_auto_contact_decision_resume",[ws,child]).status,"READY");
  const anchor=j(`select to_jsonb(x) from public._backlink_contact_selection_resume_anchor_internal(${lit(ws)},${lit(child)}) x`);
  assert.equal(anchor.predecessor_decision_id,f.root);
  assert.ok(evaluate(f.task,null,t).reasonCodes.includes("CANONICAL_SNAPSHOT_INVALID"),"S04 without the lineage context the changed ancestor still poisons the set");
  const resumed=evaluate(f.task,anchor.predecessor_decision_id,t);
  assert.deepEqual(resumed,e,"S04/S14 exact context + result at same reference time");
  await contextualParity(f.task,f.root,t,"changed ancestor");
  assert.equal(made.result.outcome,"AUTO_SELECTED");
  const decision=j(`select to_jsonb(d) from backlink_auto_contact_decisions d where id=${lit(child)}`);
  assert.deepEqual(decision.observation_ids,e.selectedObservationIds,"exact selected observations");
  assert.equal(decision.facts_fingerprint,e.snapshotDigest);
  assert.deepEqual(resumed.selectedObservationIds,decision.observation_ids,"ORCH revalidation reads the proof the writer persisted");
  assert.equal(resumed.snapshotDigest,decision.facts_fingerprint,"ORCH revalidation digest equals the written digest");
  assert.equal(rpc("begin_backlink_auto_contact_decision_resume",[ws,child]).status,"READY");
  console.log("S02/S03/S04/S14 changed ancestor ignored; B revalidated; exact proof and digest");

  const chain=fixture(202,6); let leaf=chain.root;
  // Give every remaining contact valid baseline evidence; at each step the current
  // candidate is upgraded to the unchanged 85-point evidence profile.
  for(let i=2;i<chain.contacts.length;i++) evidence(chain.task,chain.contacts[i]!,false);
  for(let i=1;i<5;i++) {
    reject(leaf); evidence(chain.task,chain.contacts[i]!,true); prepare(leaf);
    const next=run(leaf).result; assert.equal(next.disposition,"created");
    const d=j(`select to_jsonb(x) from backlink_auto_contact_decisions x where id=${lit(next.successor_decision_id)}`);
    assert.equal(d.selected_contact_id,chain.contacts[i]); assert.equal(d.chain_depth,i+1); leaf=d.id;
  }
  reject(leaf); evidence(chain.task,chain.contacts[5]!,true);
  refusedPrep(leaf,"CHAIN_LIMIT_REACHED");
  assert.ok(notices(leaf).some(x=>x.category==="contact_limit"));
  const onLeaf=rpc("record_backlink_auto_contact_selection_attempt",[ws,chain.task,"created","AUTO_SELECTED","[]"]);
  assert.equal(onLeaf.effective_decision_id,leaf,"a source report names the leaf of the chain");
  assert.equal(q(`select count(distinct selected_contact_id) from backlink_auto_contact_decisions where source_resolution_task_id=${lit(chain.task)}`),"5");
  assert.equal(q(`select count(*) from backlink_auto_contact_decisions where source_resolution_task_id=${lit(chain.task)} and supersedes_decision_id is null`),"1");
  console.log("S05 and D5: five distinct contacts, no sixth root or successor");

  const same=fixture(203); reject(same.root); evidence(same.task,same.contacts[1]!,true);
  const badEmail=q(`select email_normalized from backlink_contacts where id=${lit(same.contacts[0])}`);
  const alias=addContact(same.task,true,"1 hour",badEmail);
  const eligibility=j(`select public._backlink_contact_selection_eligibility_internal(${lit(ws)},${lit(alias)},${lit(opp)})`);
  assert.ok(eligibility.reasons.includes("MAILBOX_UNDELIVERABLE"));
  assert.equal(evaluate(same.task,same.root).selectedContactId,same.contacts[1],"S06 identical rejected email stays excluded");
  await contextualParity(same.task,same.root,ref(),"excluded alias");

  for(const [n,change] of [[204,"do_not_contact_at=now()"],[205,"archived_at=now()"]] as const) {
    const z=fixture(n); evidence(z.task,z.contacts[1]!,true); reject(z.root); prepare(z.root);
    const b=run(z.root).result.successor_decision_id;
    q(`update backlink_contacts set ${change} where id=${lit(z.contacts[1])}`);
    assert.equal(rpc("prepare_backlink_auto_contact_decision_resume",[ws,b]).status,"REFUSED","S07 forbidden B never resumes");
    fails(`delete from backlink_contacts where id=${lit(z.contacts[1])}`,undefined,/foreign key/i);
  }
  const solicited=fixture(206); evidence(solicited.task,solicited.contacts[1]!,true); reject(solicited.root); prepare(solicited.root);
  const solB=run(solicited.root).result.successor_decision_id;
  q(`insert into backlink_outreach_attempts(id,workspace_id,recipient) select ${lit(solicitedAttempt)},${lit(ws)},email_normalized from backlink_contacts where id=${lit(solicited.contacts[1])}`);
  assert.equal(rpc("prepare_backlink_auto_contact_decision_resume",[ws,solB]).status,"REFUSED");

  const defer=fixture(207); reject(defer.root); prepare(defer.root);
  let firstToken="";
  for(let i=0;i<6;i++) {
    if(i) due(defer.root);
    const x=run(defer.root); if(!i) firstToken=x.token;
    assert.equal(x.result.outcome,"DEFERRED");
    assert.equal(state(defer.root).deferred_retry_count,Math.min(i+1,5));
    assert.equal(state(defer.root).consecutive_temporary_count,0);
    assert.equal(state(defer.root).state,i===5?"supervision_required":"deferred");
    if(i<5) assert.equal(begin(defer.root).disposition,"NOT_DUE");
  }
  const ended=state(defer.root), endedEvents=events(defer.root);
  report(defer.root,firstToken); assert.deepEqual(state(defer.root),ended); assert.equal(events(defer.root),endedEvents);
  const gap=fixture(208,3); reject(gap.root); evidence(gap.task,gap.contacts[1]!,true); evidence(gap.task,gap.contacts[2]!,true);
  assert.ok(evaluate(gap.task,gap.root).reasonCodes.includes("GAP_BELOW_THRESHOLD"));
  await contextualParity(gap.task,gap.root,ref(),"contextual gap");
  const empty=fixture(209,1); reject(empty.root); prepare(empty.root);
  assert.equal(run(empty.root).result.continuation_state,"blocked","S09 valid subtraction to empty");
  console.log("S07/S08/S09: forbidden B, threshold/margin, empty candidates and five business retries");

  const technical=fixture(210); reject(technical.root); prepare(technical.root);
  q(`update backlink_contacts set email_normalized=null where id=${lit(technical.contacts[1])}`);
  let technicalToken="";
  for(let i=0;i<6;i++) {
    if(i) due(technical.root);
    const x=run(technical.root); if(!i) technicalToken=x.token;
    const r=state(technical.root);
    assert.equal(r.deferred_retry_count,0,"canonical failure never consumes D6");
    assert.equal(r.consecutive_temporary_count,Math.min(i+1,5));
    assert.equal(r.state,i===5?"supervision_required":"retry_scheduled");
    if(i<5) assert.ok(Date.parse(r.next_attempt_at)-Date.now()<=3_600_000);
  }
  const tState=state(technical.root),tEvents=events(technical.root);
  report(technical.root,technicalToken); assert.deepEqual(state(technical.root),tState); assert.equal(events(technical.root),tEvents);
  const reset=fixture(211); reject(reset.root); prepare(reset.root);
  const original=q(`select email_normalized from backlink_contacts where id=${lit(reset.contacts[1])}`);
  q(`update backlink_contacts set email_normalized=null where id=${lit(reset.contacts[1])}`);
  run(reset.root); assert.equal(state(reset.root).consecutive_temporary_count,1);
  q(`update backlink_contacts set email_normalized=${lit(original)} where id=${lit(reset.contacts[1])}`);
  due(reset.root);run(reset.root);assert.equal(state(reset.root).consecutive_temporary_count,0);assert.equal(state(reset.root).deferred_retry_count,1);
  console.log("D6/D10 independent; technical initial attempt + five retries; business result resets technical series");

  const concurrentError=fixture(212);reject(concurrentError.root);prepare(concurrentError.root);
  const errToken=begin(concurrentError.root).attempt_id;
  const errSql=`select to_jsonb(x) from public.record_backlink_auto_contact_continuation_error(${lit(ws)},${lit(concurrentError.root)},${lit(errToken)}) x`;
  const results=await Promise.all([concurrent(errSql,writer),concurrent(errSql,writer)]);assert.equal(results[0],results[1]);
  assert.equal(state(concurrentError.root).consecutive_temporary_count,1);
  due(concurrentError.root);const later=begin(concurrentError.root).attempt_id;
  const lateBefore=state(concurrentError.root),lateEvents=events(concurrentError.root);
  report(concurrentError.root,errToken);assert.deepEqual(state(concurrentError.root),lateBefore);assert.equal(events(concurrentError.root),lateEvents);
  execute(concurrentError.root,later);assert.equal(state(concurrentError.root).deferred_retry_count,1);
  fails(`select * from public.record_backlink_auto_contact_continuation_error(${lit(ws)},${lit(concurrentError.root)})`,writer,/TOKEN_REQUIRED/);
  fails(`select * from public.record_backlink_auto_contact_continuation_error(${lit(ws2)},${lit(concurrentError.root)},${lit(errToken)})`,writer,/NOT_FOUND/);
  console.log("D13 concurrent, delayed and cross-workspace reports; untokenized reports fail closed");

  assert.ok(evaluate(f.task,randomUUID()).reasonCodes.includes("CONTACT_SELECTION_CONTEXT_INVALID"));
  fails(`select public._backlink_contact_selection_context_internal(${lit(ws2)},${lit(f.task)},${lit(f.root)})`,undefined,/CONTEXT_INVALID/);
  fails(`select public._backlink_contact_selection_context_internal(${lit(ws)},${lit(chain.task)},${lit(f.root)})`,undefined,/CONTEXT_INVALID/);
  // Deliberate corruption stays in a rolled-back transaction in the disposable database only.
  fails(`begin;alter table backlink_auto_contact_decisions disable trigger auto_contact_decision_immutable;
    update backlink_auto_contact_decisions set chain_depth=4 where id=${lit(child)};
    select public._backlink_contact_selection_resume_anchor_internal(${lit(ws)},${lit(child)});rollback`,undefined,/CONTEXT_INVALID/);
  const expired=evaluate(f.task,f.root,new Date(Date.parse(t)+31*86400_000).toISOString());assert.equal(expired.outcome,"DEFERRED");
  assert.equal(expired.snapshotDigest,e.snapshotDigest,"S14 digest excludes time but freshness is re-evaluated");
  const invalid=fixture(213);reject(invalid.root);
  q(`update backlink_contacts set email_normalized='mismatch@fixture.test' where id=${lit(invalid.contacts[1])}`);
  assert.ok(evaluate(invalid.task,invalid.root).reasonCodes.includes("CANONICAL_SNAPSHOT_INVALID"));
  await contextualParity(invalid.task,invalid.root,ref(),"contextual inconsistent remainder");
  console.log("S10/S12 invalid lineage and inconsistent/expired remaining evidence fail closed");

  const mixed=fixture(214);reject(mixed.root,["MAILBOX_UNDELIVERABLE","EVIDENCE_EXPIRED","EVALUATION_DEFERRED"]);evidence(mixed.task,mixed.contacts[1]!,true);
  prepare(mixed.root);assert.equal(run(mixed.root).result.disposition,"created");
  for(const [n,reasons] of [[215,["EVIDENCE_EXPIRED"]],[216,["MAILBOX_UNDELIVERABLE","EMAIL_SUPPRESSED"]]] as const) {
    const z=fixture(n);reject(z.root,[...reasons]);refusedPrep(z.root,"TRIGGER_NOT_ELIGIBLE");
    assert.ok(notices(z.root).some(x=>x.category==="definitive_stop"),"a non-continuable resume stop is durable");
  }
  console.log("D11 only the approved mixed reason passes");

  // >100 durable historical anomalies, no invented address/exclusion; full keyset pagination.
  q(`do $$ declare t uuid; n integer; begin for n in 400..505 loop
    t:=public.__mk(n,'single');
    insert into backlink_auto_contact_decisions(workspace_id,promotion_application_id,opportunity_id,source_resolution_task_id,selected_contact_id,outcome,policy_version,score,reasons,observation_ids,facts_fingerprint,producer,idempotency_key)
    values(${lit(ws)},${lit(promotion)},${lit(opp)},t,public.__a(n),'AUTO_SELECTED','auto-contact-selection-v1',100,'[]','{}',repeat('c',64),'historical-fixture','unproven-'||n);
  end loop; end $$;`);
  const proofState=()=>q(`select (select count(*)||':'||coalesce(md5(string_agg(x::text,',' order by x::text)),'-') from backlink_contact_exclusions x)||'|'||(select count(*)||':'||coalesce(md5(string_agg(x::text,',' order by x::text)),'-') from backlink_contact_observations x)`);
  const proofsBefore=proofState();
  for(let i=0;i<10;i++) scan(100);
  assert.equal(proofState(),proofsBefore,"anomaly discovery invents neither exclusion nor observation");
  for(const table of ["backlink_auto_contact_continuations","backlink_auto_contact_preparation_attempts","backlink_auto_contact_preparation_retries"])
    assert.equal(q(`select count(*) from ${table} x join backlink_auto_contact_decisions d on d.id=x.predecessor_decision_id where d.producer='historical-fixture'`),"0",table);
  let cursor=0;const inbox:any[]=[];
  for(;;) {
    const page=j<any[]>(`select coalesce(jsonb_agg(x),'[]'::jsonb) from public.list_backlink_auto_contact_continuation_stops(${lit(ws)},100,${cursor}) x`,writer);
    if(!page.length) break;
    assert.ok(page.every(x=>Number(x.notice_id)>cursor));inbox.push(...page);cursor=Number(page.at(-1)!.notice_id);
  }
  assert.ok(inbox.filter(x=>x.reason==="DECISION_ADDRESS_UNPROVEN").length>=106);
  assert.ok(inbox.some(x=>x.category==="no_candidate"));assert.ok(inbox.some(x=>x.category==="business_limit"));assert.ok(inbox.some(x=>x.category==="technical_limit"));
  const noticeCount=q("select count(*) from backlink_auto_contact_continuation_notices");for(let i=0;i<5;i++)scan(100);
  assert.equal(q("select count(*) from backlink_auto_contact_continuation_notices"),noticeCount,"anomaly discovery idempotence");
  const notice=inbox.find(x=>x.reason==="DECISION_ADDRESS_UNPROVEN");const key=randomUUID();
  const note=rpc("record_backlink_auto_contact_continuation_note",[ws,notice.notice_id,key,"Investigating proof; no reactivation"]);
  assert.deepEqual(rpc("record_backlink_auto_contact_continuation_note",[ws,notice.notice_id,key,"Investigating proof; no reactivation"]),note);
  fails(`select public.record_backlink_auto_contact_continuation_note(${lit(ws)},${notice.notice_id},${lit(key)},'different')`,writer,/NOTE_CONFLICT/);
  assert.equal(proofState(),proofsBefore,"an audit note changes no proof");
  fails(`update backlink_auto_contact_continuations set state='pending',terminal_at=null where predecessor_decision_id=${lit(empty.root)}`,undefined,/TERMINAL/);
  console.log("D9/D12: >100 stops, immutable anomalies, idempotent audit notes, no reactivation");

  const late=fixture(217);trigger(late.root);for(let i=0;i<5;i++)scan(100);reject(late.root);
  let rediscovered=false;for(let i=0;i<8;i++) { const page=scan(100); if(page.some(x=>x.decision_id===late.root&&x.disposition==="ELIGIBLE"))rediscovered=true; }
  assert.ok(rediscovered,"late canonical proof is found on revisiting history");
  prepare(late.root);run(late.root);due(late.root);
  const newcomer=fixture(218);reject(newcomer.root);prepare(newcomer.root);
  const oldest=j<any[]>(`select jsonb_agg(x) from public.list_backlink_auto_contact_continuation_candidates(${lit(ws)},1) x`,writer);
  assert.equal(oldest[0].predecessor_decision_id,late.root,"new pending discovery does not overtake an overdue retry");
  // Capture a new sweep bound, then add a source. The current sweep must finish at the old bound.
  q(`update backlink_auto_contact_discovery_cursors set after_created_at=null,after_id=null,sweep_until_created_at=null,sweep_until_id=null where workspace_id=${lit(ws)}`);
  scan(1);const high=q(`select sweep_until_id from backlink_auto_contact_discovery_cursors where workspace_id=${lit(ws)}`);
  fixture(219);scan(1);assert.equal(q(`select sweep_until_id from backlink_auto_contact_discovery_cursors where workspace_id=${lit(ws)}`),high);
  console.log("D12 bounded sweep/high-water mark, late proof and prepared-lane priority");

  // Test-only barrier in the disposable database: the writer pauses AFTER it holds SHARE on the fact tables, by waiting on
  // a lock owned by a controller session. The original function is restored afterwards; production SQL is not altered.
  const enabledBody=`select exists (select 1 from public.automation_workspace_controls c where c.workspace_id = p_workspace
    and c.backlinks_enabled is true and c.backlink_autonomy_enabled is true and c.disabled_reason is null)`;
  q(`create or replace function public._backlink_auto_contact_orchestration_enabled(p_workspace uuid) returns boolean
     language plpgsql volatile security definer set search_path = '' as $barrier$
     begin
       if pg_catalog.current_setting('application_name') like 'alt01c-writer-barrier%' and exists(select 1 from pg_catalog.pg_locks l
          where l.pid=pg_catalog.pg_backend_pid() and l.relation='public.backlink_contacts'::regclass and l.mode='ShareLock' and l.granted) then
         perform pg_catalog.pg_advisory_lock_shared(424242); perform pg_catalog.pg_advisory_unlock_shared(424242);
       end if;
       return (${enabledBody});
     end $barrier$`);
  /** Writer paused on the barrier -> rival real call observed waiting -> release. Both outcomes are returned. */
  async function pausedWriter(id: string, app: string, rivalSql: string, rivalRole?: string, whileBlocked: (rivalApp: string) => void = () => {}) {
    const token=begin(id).attempt_id, rivalApp=`rival-${app}`, gate=new Session("alt01c-gate");
    await gate.send("select pg_advisory_lock(424242)");
    const writing=concurrent(executeSql(id,token),writer,app);
    let rival: Promise<{ ok: boolean; text: string }> | undefined;
    try {
      await waitBlocked(app);
      rival=concurrent(rivalSql,rivalRole,rivalApp).then((text)=>({ ok: true, text }),(error)=>({ ok: false, text: String(error.stderr ?? error.message) }));
      await waitBlocked(rivalApp);
      whileBlocked(rivalApp);
    } finally { await gate.send("select pg_advisory_unlock(424242)"); await gate.close(); }
    return { written: JSON.parse(await writing), rival: await rival! };
  }

  // S13/R8: both real RPCs cross. Mailbox owns the contact row and waits for the table; the writer must not wait for the row.
  const mailbox=ready(220);prepare(mailbox.root);
  const crossing=await pausedWriter(mailbox.root,"alt01c-writer-barrier-mailbox",mailboxSql(mailbox.contacts[1]!,"mailbox-concurrency","deliverable"),undefined,(rivalApp)=>
    assert.equal(q(`select count(*) from pg_locks l join pg_stat_activity a on a.pid=l.pid where a.application_name=${lit(rivalApp)} and not l.granted and l.relation='public.backlink_contact_mailbox_verifications'::regclass`),"1","mailbox holds the contact row and waits on the verification table"));
  assert.ok(crossing.written.reason_codes.includes("FK_ROW_CONTENTION"),JSON.stringify(crossing.written));
  assert.ok(crossing.rival.ok,crossing.rival.text);
  assert.equal(JSON.parse(crossing.rival.text).disposition,"created","the mailbox RPC completes once the writer released the table; no deadlock");
  due(mailbox.root);assert.equal(run(mailbox.root).result.disposition,"created");

  // Root writer versus continuation writer on the same source.
  const rooted=ready(232);prepare(rooted.root);
  const rootRace=await pausedWriter(rooted.root,"alt01c-writer-barrier-root",
    `select to_jsonb(x) from public.record_authoritative_backlink_auto_contact_decision(${lit(ws)},${lit(rooted.task)},${lit(`alt01c-root-rival-${rooted.task}`)},null) x`,writer);
  assert.equal(rootRace.written.disposition,"created");assert.ok(rootRace.rival.ok,rootRace.rival.text);
  assert.equal(JSON.parse(rootRace.rival.text).disposition,"SOURCE_ALREADY_DECIDED");
  assert.equal(q(`select count(*) from backlink_auto_contact_decisions where source_resolution_task_id=${lit(rooted.task)}`),"2");

  // Human decision racing the continuation writer: the real human RPC waits on the source lock, then is refused.
  const contested=ready(233);prepare(contested.root);
  const humanRace=await pausedWriter(contested.root,"alt01c-writer-barrier-human",humanSql(contested.task,contested.contacts[1]!));
  assert.equal(humanRace.written.disposition,"created");
  assert.equal(humanRace.rival.ok,false);assert.match(humanRace.rival.text,/AUTO_CONTACT_SELECTION_ALREADY_DECIDED/);
  assert.equal(q(`select count(*) from backlink_contact_selection_decisions where source_resolution_task_id=${lit(contested.task)}`),"0");
  q(`create or replace function public._backlink_auto_contact_orchestration_enabled(p_workspace uuid) returns boolean
     language sql stable security definer set search_path = '' as $restore$ ${enabledBody} $restore$`);

  const race=ready(221);prepare(race.root);
  const token=begin(race.root).attempt_id;
  const pair=await Promise.all([concurrent(executeSql(race.root,token),writer),concurrent(executeSql(race.root,token),writer)]);assert.equal(pair[0],pair[1]);
  assert.equal(successors(race.root),1);
  assert.equal(q(`select count(*) from backlink_auto_contact_continuation_events where predecessor_decision_id=${lit(race.root)} and to_state='continued'`),"1");
  const bId=JSON.parse(pair[0]!).successor_decision_id;
  await holding(`update backlink_contacts set do_not_contact_at=now() where id=${lit(race.contacts[1])}`,
    ()=>assert.equal(resumeBegin(bId).status,"RETRY_SCHEDULED","ORCH never reads through an uncommitted contact change"));
  q(`update backlink_contacts set do_not_contact_at=now() where id=${lit(race.contacts[1])}`);
  resumeDue(bId);
  assert.equal(resumeBegin(bId).status,"ALTERNATIVE_REQUIRED");
  assert.ok(notices(bId).some(x=>x.reason==="CONTACT_OPPOSED"&&x.category==="definitive_stop"));
  console.log("S13 real mailbox/continuation crossing; root and human races; same-token writers; ORCH vs contact update");

  // D10 preparation budget under persistent FK row contention (initial failure + five retries).
  const prepBudget=fixture(222);reject(prepBudget.root);
  await holding(rowLock(prepBudget.contacts[0]!),()=>{
    for(let i=0;i<6;i++) {
      if(i) duePrep(prepBudget.root);
      const result=prepareWith(prepBudget.root,prepToken(prepBudget.root));
      assert.equal(result.disposition,"RETRY_LATER");
      assert.equal(result.continuation_state,i===5?"supervision_required":"retry_scheduled");
      assert.deepEqual(result.reason_codes,[i===5?"TECHNICAL_RETRIES_EXHAUSTED":"LOCK_CONTENTION"]);
      assert.equal(retries(prepBudget.root).retry_count,Math.min(i+1,5));
    }
  });
  assert.equal(beginPrep(prepBudget.root).disposition,"TERMINAL");
  assert.equal(q(`select count(*) from backlink_auto_contact_continuations where predecessor_decision_id=${lit(prepBudget.root)}`),"0");

  // Lease loss is a continuation attempt timeout, not recovery of any automation run (D7).
  const lost=fixture(223);reject(lost.root);prepare(lost.root);const lostToken=begin(lost.root).attempt_id;
  q(`begin;alter table backlink_auto_contact_continuation_attempts disable trigger continuation_attempt_guard;
    update backlink_auto_contact_continuation_attempts set lease_until='2000-01-01' where id=${lit(lostToken)};
    alter table backlink_auto_contact_continuation_attempts enable trigger continuation_attempt_guard;commit`);
  assert.equal(begin(lost.root).disposition,"EXPIRED");assert.equal(state(lost.root).consecutive_temporary_count,1);
  const lostEvents=events(lost.root);report(lost.root,lostToken);assert.equal(events(lost.root),lostEvents);

  await correctionTests();
  await accessAndSideEffects(f);
  console.log("ALT01C shared-context targeted validation completed (this message exists only if executed successfully)");
}
/** R4-B: D-02/D-03/D-04/D-06/D-07/D-08, supervision inbox, suspension, isolation, human/outreach/lineage defences. */
async function correctionTests() {
  // D-03: persistent FK contention on the SELECTED contact; the evaluation succeeds on every attempt.
  const fk=ready(230);prepare(fk.root);
  const delays=[60,120,240,480,960];
  await holding(rowLock(fk.contacts[1]!),()=>{
    for(let i=0;i<6;i++) {
      if(i) due(fk.root);
      const x=run(fk.root);assert.equal(x.result.disposition,"RETRY_LATER");assert.ok(x.result.reason_codes.includes("FK_ROW_CONTENTION"),JSON.stringify(x.result));
      const r=state(fk.root);
      assert.equal(r.consecutive_temporary_count,Math.min(i+1,5),"the counter really advances");
      assert.equal(r.deferred_retry_count,0,"no D6 debit");
      assert.equal(r.state,i===5?"supervision_required":"retry_scheduled");
      if(i<5) assert.ok(Math.abs((Date.parse(r.next_attempt_at)-Date.parse(r.last_attempt_at))/1000-delays[i]!)<5,`backoff ${i+1}: ${r.next_attempt_at} ${r.last_attempt_at}`);
      else assert.equal(r.next_attempt_at,null);
    }
  });
  assert.equal(begin(fk.root).disposition,"TERMINAL");assert.equal(successors(fk.root),0);
  assert.ok(notices(fk.root).some(x=>x.category==="technical_limit"));
  const healed=ready(231);prepare(healed.root);
  await holding(rowLock(healed.contacts[1]!),()=>{ run(healed.root);due(healed.root);run(healed.root); });
  assert.equal(state(healed.root).consecutive_temporary_count,2);
  due(healed.root);assert.equal(run(healed.root).result.disposition,"created");
  assert.equal(state(healed.root).consecutive_temporary_count,0,"a successful business transition ends the series");
  console.log("D-03 six persistent contentions, increasing backoff, supervision, reset only on business success");

  // D-04: six interceptable preparation failures, forced by a test-only trigger on the exclusion insert.
  const forceOn=()=>q(`create function public.__alt01c_force_prep() returns trigger language plpgsql as $f$ begin raise exception 'ALT01C_FORCED_PREPARATION_FAILURE'; end $f$;
    create trigger __alt01c_force_prep before insert on backlink_contact_exclusions for each row execute function public.__alt01c_force_prep()`);
  const forceOff=()=>q("drop trigger __alt01c_force_prep on backlink_contact_exclusions;drop function public.__alt01c_force_prep()");
  const broken=ready(240);forceOn();let firstToken="",firstResult:unknown;
  for(let i=0;i<6;i++) {
    if(i) duePrep(broken.root);
    const t=prepToken(broken.root),r=prepareWith(broken.root,t);if(!i){firstToken=t;firstResult=r;}
    assert.equal(r.disposition,"RETRY_LATER");assert.deepEqual(r.reason_codes,[i===5?"TECHNICAL_RETRIES_EXHAUSTED":"PREPARATION_ERROR"]);
    assert.equal(retries(broken.root).retry_count,Math.min(i+1,5));
    if(i<5) {
      assert.ok(Math.abs((Date.parse(r.next_attempt_at)-Date.parse(ref()))/1000-delays[i]!)<10,`preparation backoff ${i+1}`);
      assert.equal(beginPrep(broken.root).disposition,"NOT_DUE");
    }
  }
  const exhausted=retries(broken.root);
  assert.deepEqual(prepareWith(broken.root,firstToken),firstResult,"a consumed token only replays");
  reportPrep(broken.root,firstToken);assert.deepEqual(retries(broken.root),exhausted,"a delayed report changes nothing");
  assert.equal(beginPrep(broken.root).disposition,"TERMINAL");
  assert.equal(q(`select (select count(*) from backlink_auto_contact_continuations where predecessor_decision_id=${lit(broken.root)})+(select count(*) from backlink_contact_exclusions where contact_id=${lit(broken.contacts[0])})`),"0");
  assert.ok(notices(broken.root).some(x=>x.category==="technical_limit"));

  // One D10 series across both phases.
  const carried=ready(241);
  for(let i=0;i<2;i++){ if(i) duePrep(carried.root); assert.equal(prepareWith(carried.root,prepToken(carried.root)).disposition,"RETRY_LATER"); }
  forceOff();duePrep(carried.root);prepare(carried.root);
  assert.equal(state(carried.root).consecutive_temporary_count,2,"preparation failures move into the registry");
  await holding(rowLock(carried.contacts[1]!),()=>run(carried.root));
  assert.equal(state(carried.root).consecutive_temporary_count,3,"execution continues the same series");
  due(carried.root);assert.equal(run(carried.root).result.disposition,"created");assert.equal(state(carried.root).consecutive_temporary_count,0);

  // Concurrent preparation and discovery owners.
  const dual=ready(239);
  const owner=new Session("alt01c-prep-owner",writer);
  const first=JSON.parse(await owner.send(`begin; select to_jsonb(x) from public.begin_backlink_auto_contact_continuation_preparation(${lit(ws)},${lit(dual.root)}) x`));
  assert.equal(first.disposition,"READY");assert.equal(beginPrep(dual.root).disposition,"IN_PROGRESS","uncommitted token");
  await owner.send("commit");assert.equal(beginPrep(dual.root).disposition,"IN_PROGRESS","committed unexpired token");
  const both=await Promise.all([concurrent(prepareSql(dual.root,first.attempt_id),writer),concurrent(prepareSql(dual.root,first.attempt_id),writer)]);
  assert.equal(both[0],both[1]);assert.equal(JSON.parse(both[0]!).disposition,"created");
  assert.equal(events(dual.root),1);assert.equal(q(`select count(*) from backlink_contact_exclusions where contact_id=${lit(dual.contacts[0])}`),"1");
  reportPrep(dual.root,first.attempt_id);assert.equal(events(dual.root),1);assert.equal(retries(dual.root),null);
  assert.equal(beginPrep(dual.root).disposition,"ALREADY_PREPARED");
  await owner.send(`begin; select count(*) from public.discover_backlink_auto_contact_continuations(${lit(ws)},1)`);
  assert.deepEqual(scan(100),[],"a second concurrent scan of the workspace does nothing and does not wait");
  await owner.send("commit");await owner.close();

  // D-06: contention never debits a decision that is not admissible, already prepared, or suspended.
  const openPreparation=(t:string)=>q(`select result is null from backlink_auto_contact_preparation_attempts where id=${lit(t)}`);
  const unready=fixture(242),done=ready(243);prepare(done.root);const doneState=state(done.root);
  await holding(`${sourceLock(unready.task)}; ${sourceLock(done.task)}`,()=>{
    refusedPrep(unready.root,"TRIGGER_NOT_ELIGIBLE");assert.equal(retries(unready.root),null);
    assert.equal(beginPrep(done.root).disposition,"ALREADY_PREPARED");assert.equal(retries(done.root),null);assert.deepEqual(state(done.root),doneState);
  });
  const contended=ready(244),contendedToken=prepToken(contended.root);
  await holding(sourceLock(contended.task),()=>{
    const r=prepareWith(contended.root,contendedToken);
    assert.equal(r.disposition,"ADMISSIBILITY_UNPROVEN",JSON.stringify(r));assert.deepEqual(r.reason_codes,["PREPARATION_ADMISSIBILITY_UNPROVEN"]);
  });
  assert.equal(retries(contended.root),null,"unproven admissibility debits nothing");
  assert.equal(openPreparation(contendedToken),"t","the attempt stays durably open");
  assert.ok(notices(contended.root).some(x=>x.reason==="PREPARATION_ADMISSIBILITY_UNPROVEN"&&x.category==="repairable"));
  assert.equal(beginPrep(contended.root).disposition,"IN_PROGRESS","no second token and no second budget");
  const recovered=reportPrep(contended.root,contendedToken);assert.equal(recovered.continuation_state,"retry_scheduled");
  assert.deepEqual(reportPrep(contended.root,contendedToken),recovered);assert.equal(retries(contended.root).retry_count,1,"charged exactly once, once provable");
  const overtaken=ready(245),overtakenToken=prepToken(overtaken.root);let overtakenOutreach="";
  await holding(sourceLock(overtaken.task),()=>{
    overtakenOutreach=insertOutreach(overtaken.contacts[1]!);
    assert.equal(prepareWith(overtaken.root,overtakenToken).disposition,"ADMISSIBILITY_UNPROVEN");
  });
  assert.deepEqual(reportPrep(overtaken.root,overtakenToken).reason_codes,["OUTREACH_EXISTS"]);
  assert.equal(openPreparation(overtakenToken),"f");assert.equal(retries(overtaken.root),null);
  q(`delete from backlink_outreach where id=${lit(overtakenOutreach)}`);
  const paused=ready(246),pausedToken=prepToken(paused.root);enable(false);
  await holding(sourceLock(paused.task),()=>assert.equal(prepareWith(paused.root,pausedToken).disposition,"WORKSPACE_AUTONOMY_DISABLED"));
  enable(true);assert.equal(retries(paused.root),null);

  // D-04: what SQL cannot intercept (statement timeout) is reported afterwards with the same server token.
  const timed=ready(247),timedToken=prepToken(timed.root);
  await holding(sourceLock(timed.task),()=>assert.rejects(concurrent(prepareSql(timed.root,timedToken),writer,"alt01c-timeout",{PGOPTIONS:"-c statement_timeout=1000"}),/statement timeout/));
  assert.equal(retries(timed.root),null);
  assert.equal(q(`select result is null from backlink_auto_contact_preparation_attempts where id=${lit(timedToken)}`),"t");
  const reported=reportPrep(timed.root,timedToken);assert.equal(reported.continuation_state,"retry_scheduled");
  assert.deepEqual(reportPrep(timed.root,timedToken),reported);assert.equal(retries(timed.root).retry_count,1);
  duePrep(timed.root);const nextToken=prepToken(timed.root),before=retries(timed.root);
  reportPrep(timed.root,timedToken);assert.deepEqual(retries(timed.root),before,"an old report cannot charge a newer attempt");
  fails(`select * from public.record_backlink_auto_contact_continuation_preparation_error(${lit(ws)},${lit(timed.root)},${lit(randomUUID())})`,writer,/PREPARATION_ATTEMPT_NOT_FOUND/);
  fails(`select * from public.record_backlink_auto_contact_continuation_preparation_error(${lit(ws)},${lit(dual.root)},${lit(nextToken)})`,writer,/PREPARATION_ATTEMPT_NOT_FOUND/);
  assert.equal(prepareWith(timed.root,nextToken).disposition,"created");assert.equal(state(timed.root).consecutive_temporary_count,1);

  // Preparation token expiry and replay.
  const expire=(t:string)=>q(`begin;alter table backlink_auto_contact_preparation_attempts disable trigger preparation_attempt_guard;
    update backlink_auto_contact_preparation_attempts set lease_until='2000-01-01' where id=${lit(t)};
    alter table backlink_auto_contact_preparation_attempts enable trigger preparation_attempt_guard;commit`);
  const lapsed=ready(248),lapsedToken=prepToken(lapsed.root);expire(lapsedToken);
  assert.equal(beginPrep(lapsed.root).disposition,"EXPIRED");assert.equal(retries(lapsed.root).retry_count,1);
  assert.deepEqual(prepareWith(lapsed.root,lapsedToken).reason_codes,["PREPARATION_LEASE_EXPIRED"]);
  reportPrep(lapsed.root,lapsedToken);assert.equal(retries(lapsed.root).retry_count,1);
  duePrep(lapsed.root);const secondToken=prepToken(lapsed.root);expire(secondToken);
  assert.deepEqual(prepareWith(lapsed.root,secondToken).reason_codes,["PREPARATION_LEASE_EXPIRED"]);
  assert.equal(retries(lapsed.root).retry_count,2);assert.equal(successors(lapsed.root),0);
  fails(`select * from public.prepare_backlink_auto_contact_continuation(${lit(ws)},${lit(lapsed.root)})`,writer,/PREPARATION_TOKEN_REQUIRED/);
  console.log("D-04/D-06 token-bound preparation: forced, external, expired, replayed, concurrent; one D10 series; no unfounded debit");

  // N-2: a fact being written when the failure is accounted makes admissibility unprovable; nothing is charged.
  const humanGuard=(on:boolean)=>q(`alter table backlink_contact_selection_decisions ${on?"enable":"disable"} trigger guard_human_contact_decision_against_auto`);
  const outreachSql=(id:string,contact:string)=>`insert into backlink_outreach(id,workspace_id,contact_id,opportunity_id,current_attempt) values(${lit(id)},${lit(ws)},${lit(contact)},${lit(opp)},0)`;
  const pendingOutreach=ready(255),pendingOutreachToken=prepToken(pendingOutreach.root),pendingId=randomUUID();
  const pendingHuman=ready(256),pendingHumanToken=prepToken(pendingHuman.root);
  for(const [z,token,write,code] of [[pendingOutreach,pendingOutreachToken,outreachSql(pendingId,pendingOutreach.contacts[1]!),"OUTREACH_EXISTS"],
    [pendingHuman,pendingHumanToken,humanSql(pendingHuman.task,pendingHuman.contacts[1]!),"HUMAN_DECISION_EXISTS"]] as const) {
    if(code==="HUMAN_DECISION_EXISTS") humanGuard(false); // otherwise unreachable: the guard refuses a human decision after an automatic one
    const intruder=new Session("alt01c-intruder");
    try {
      await intruder.send(`begin; ${write}`);
      assert.deepEqual(reportPrep(z.root,token).reason_codes,["PREPARATION_ADMISSIBILITY_UNPROVEN"],code);
      assert.equal(retries(z.root),null);assert.equal(openPreparation(token),"t");
      await intruder.send("commit");
    } finally { await intruder.close(); if(code==="HUMAN_DECISION_EXISTS") humanGuard(true); }
    assert.deepEqual(reportPrep(z.root,token).reason_codes,[code]);assert.equal(retries(z.root),null,"an inadmissible decision is never debited");
    if(code==="OUTREACH_EXISTS") q(`delete from backlink_outreach where id=${lit(pendingId)}`);
  }
  // N-2: between the proof and the debit the same writers (and a workspace disable) must WAIT for the commit.
  // Test-only gate trigger in the disposable database; it lifts lock_timeout only while parked, so no timing is assumed.
  q(`create function public.__alt01c_debit_gate() returns trigger language plpgsql as $gate$
     declare v text := current_setting('lock_timeout');
     begin
       if current_setting('application_name') like 'alt01c-debit-gate%' then
         perform set_config('lock_timeout','0',true); perform pg_advisory_lock_shared(434343); perform pg_advisory_unlock_shared(434343);
         perform set_config('lock_timeout',v,true);
       end if;
       return new;
     end $gate$;
     create trigger __alt01c_debit_gate before insert on backlink_auto_contact_preparation_retries for each row execute function public.__alt01c_debit_gate()`);
  const lateOutreachId=randomUUID();
  for(const [n,kind] of [[257,"outreach"],[258,"human"],[259,"disable"]] as const) {
    const z=ready(n),token=prepToken(z.root),app=`alt01c-debit-gate-${kind}`;
    const write=kind==="outreach"?outreachSql(lateOutreachId,z.contacts[1]!):kind==="human"?humanSql(z.task,z.contacts[1]!)
      :`update automation_workspace_controls set backlink_autonomy_enabled=false where workspace_id=${lit(ws)}`;
    if(kind==="human") humanGuard(false);
    const gate=new Session("alt01c-gate");
    await gate.send("select pg_advisory_lock(434343)");
    const reporting=concurrent(`select to_jsonb(x) from public.record_backlink_auto_contact_continuation_preparation_error(${lit(ws)},${lit(z.root)},${lit(token)}) x`,writer,app);
    let rival: Promise<string> | undefined;
    try {
      await waitBlocked(app);
      rival=concurrent(write,undefined,`rival-${app}`);rival.catch(()=>{});
      await waitBlocked(`rival-${app}`);
      assert.equal(retries(z.root),null,"the debit is not committed yet");
    } finally { await gate.send("select pg_advisory_unlock(434343)"); await gate.close(); }
    assert.equal(JSON.parse(await reporting).continuation_state,"retry_scheduled");await rival;
    assert.equal(retries(z.root).retry_count,1);
    if(kind==="outreach") q(`delete from backlink_outreach where id=${lit(lateOutreachId)}`);
    if(kind==="human") humanGuard(true);
    if(kind==="disable") enable(true);
  }
  q("drop trigger __alt01c_debit_gate on backlink_auto_contact_preparation_retries;drop function public.__alt01c_debit_gate()");
  console.log("N-2 admissibility proof held until the debit; unprovable admissibility charges nothing and stays recoverable");

  // N-8: an expired execution token used directly, without any intervening begin.
  const stale=ready(225);prepare(stale.root);const staleToken=begin(stale.root).attempt_id;
  q(`begin;alter table backlink_auto_contact_continuation_attempts disable trigger continuation_attempt_guard;
    update backlink_auto_contact_continuation_attempts set lease_until='2000-01-01' where id=${lit(staleToken)};
    alter table backlink_auto_contact_continuation_attempts enable trigger continuation_attempt_guard;commit`);
  const expiredRun=execute(stale.root,staleToken);
  assert.equal(expiredRun.disposition,"RETRY_LATER");assert.ok(expiredRun.reason_codes.includes("ATTEMPT_LEASE_EXPIRED"),JSON.stringify(expiredRun));
  assert.equal(successors(stale.root),0);assert.equal(state(stale.root).consecutive_temporary_count,1);
  const staleEvents=events(stale.root);
  assert.deepEqual(execute(stale.root,staleToken),expiredRun);report(stale.root,staleToken);
  assert.equal(events(stale.root),staleEvents,"one charge for one expired token");
  due(stale.root);assert.equal(run(stale.root).result.disposition,"created");
  console.log("N-8 expired execution token without begin: one technical charge, no successor, replay stable");

  // Disabled workspace: suspension, no technical debit, no reset, no automatic reactivation.
  const suspended=ready(249);prepare(suspended.root);
  await holding(rowLock(suspended.contacts[1]!),()=>run(suspended.root));due(suspended.root);
  const unpreparedW=ready(250),inFlight=ready(251);prepare(inFlight.root);const inFlightToken=begin(inFlight.root).attempt_id;
  const failing=ready(252);prepare(failing.root);const failingToken=begin(failing.root).attempt_id;
  const orch=fixture(253);
  enable(false);
  const frozen=[state(suspended.root),state(inFlight.root),state(failing.root)],frozenEvents=[events(inFlight.root),events(failing.root)];
  assert.equal(beginPrep(unpreparedW.root).disposition,"SUSPENDED");assert.equal(retries(unpreparedW.root),null);
  assert.equal(begin(suspended.root).disposition,"SUSPENDED");
  const held=execute(inFlight.root,inFlightToken);assert.equal(held.disposition,"WORKSPACE_AUTONOMY_DISABLED");
  assert.deepEqual(execute(inFlight.root,inFlightToken),held);
  report(failing.root,failingToken);
  assert.deepEqual([state(suspended.root),state(inFlight.root),state(failing.root)],frozen);
  assert.deepEqual([events(inFlight.root),events(failing.root)],frozenEvents);
  assert.deepEqual(scan(100),[]);
  assert.equal(q(`select count(*) from public.list_backlink_auto_contact_continuation_candidates(${lit(ws)},100)`,writer),"0");
  assert.deepEqual(resumeBegin(orch.root).reason_codes,["WORKSPACE_AUTONOMY_DISABLED"],"ORCHESTRATOR-02 behaviour unchanged");
  enable(true);
  assert.deepEqual(state(suspended.root),frozen[0],"re-enabling resets no counter");
  assert.equal(run(suspended.root).result.disposition,"created");
  assert.deepEqual(notices(unpreparedW.root),[]);
  console.log("WORKSPACE_AUTONOMY_DISABLED suspends without D10 debit");

  // ORCHESTRATOR-02 stops and anomalies reach the inbox with the right nature.
  const natural=fixture(261);undeliverable(natural.root);
  const naturalResume=resumeBegin(natural.root);
  assert.equal(naturalResume.status,"ALTERNATIVE_REQUIRED");assert.ok(naturalResume.reason_codes.includes("MAILBOX_UNDELIVERABLE"));
  assert.deepEqual(notices(natural.root),[],"a continuable resume is not a stop");
  evidence(natural.task,natural.contacts[1]!,true);prepare(natural.root);
  const tie=fixture(262,3);reject(tie.root);evidence(tie.task,tie.contacts[1]!,true);prepare(tie.root);
  const tieChild=run(tie.root).result.successor_decision_id;assert.ok(tieChild);
  q(`update backlink_contacts set email_normalized='changed-262@fixture.test' where id=${lit(tie.contacts[0])}`);
  evidence(tie.task,tie.contacts[2]!,true);
  await contextualParity(tie.task,tie.root,ref(),"ORCH diagnostic tie");
  const tieResume=resumeBegin(tieChild);
  assert.equal(tieResume.status,"ALTERNATIVE_REQUIRED");assert.equal(tieResume.reason_codes[0],"SCORE_TIE","diagnostic reads use the lineage context");
  assert.deepEqual(notices(tieChild),[{reason:"SCORE_TIE",category:"definitive_stop"}]);
  const muted=fixture(263);suppress(muted.contacts[0]!);
  assert.equal(resumeBegin(muted.root).status,"ALTERNATIVE_REQUIRED");
  assert.deepEqual(notices(muted.root),[{reason:"EMAIL_SUPPRESSED",category:"definitive_stop"}]);
  const corrupt=ready(264);prepare(corrupt.root);const corruptChild=run(corrupt.root).result.successor_decision_id;
  const depth=(d:number)=>q(`alter table backlink_auto_contact_decisions disable trigger auto_contact_decision_immutable;
    update backlink_auto_contact_decisions set chain_depth=${d} where id=${lit(corruptChild)};
    alter table backlink_auto_contact_decisions enable trigger auto_contact_decision_immutable`);
  depth(4);
  assert.equal(resumeBegin(corruptChild).status,"REFUSED");
  for(let i=0;i<8;i++) scan(100);
  assert.deepEqual(notices(corruptChild).map(x=>`${x.reason}:${x.category}`).sort(),["CONTACT_SELECTION_CONTEXT_INVALID:definitive_stop","CONTACT_SELECTION_CONTEXT_INVALID:repairable"]);
  depth(2);
  const unreadable=fixture(265);q(`update backlink_contacts set email_normalized=null where id=${lit(unreadable.contacts[1])}`);
  for(let i=0;i<5;i++){ if(i) resumeDue(unreadable.root); assert.equal(resumeBegin(unreadable.root).status,"RETRY_SCHEDULED"); }
  assert.deepEqual(notices(unreadable.root),[{reason:"CANONICAL_INCONSISTENCY_PERSISTENT",category:"repairable"}]);
  console.log("ORCH stops (definitive) and persistent anomalies (repairable) are durable");

  // D3/D4/lineage. The human-guard trigger is disabled only to seed the otherwise unreachable coexistence.
  const humanLate=ready(234);prepare(humanLate.root);const humanEarly=ready(235);
  q("alter table backlink_contact_selection_decisions disable trigger guard_human_contact_decision_against_auto");
  for(const z of [humanLate,humanEarly]) assert.match(q(humanSql(z.task,z.contacts[1]!)),/created/);
  q("alter table backlink_contact_selection_decisions enable trigger guard_human_contact_decision_against_auto");
  assert.equal(run(humanLate.root).result.continuation_state,"blocked");assert.equal(successors(humanLate.root),0);
  refusedPrep(humanEarly.root,"HUMAN_DECISION_EXISTS");
  for(const z of [humanLate,humanEarly]) assert.ok(notices(z.root).some(x=>x.reason==="HUMAN_DECISION_EXISTS"&&x.category==="protected_stop"));
  fails(successorInsert(humanEarly.root,humanEarly.contacts[1]!,2),undefined,/LINEAGE_HUMAN_DECISION/);
  const sentLate=ready(236);prepare(sentLate.root);const sentEarly=ready(237);
  const outreach=insertOutreach(sentLate.contacts[1]!);
  assert.equal(run(sentLate.root).result.continuation_state,"blocked");assert.equal(successors(sentLate.root),0);
  refusedPrep(sentEarly.root,"OUTREACH_EXISTS");
  fails(successorInsert(sentEarly.root,sentEarly.contacts[1]!,2),undefined,/LINEAGE_OUTREACH_EXISTS/);
  q(`delete from backlink_outreach where id=${lit(outreach)}`);
  const lineage=fixture(238);
  fails(successorInsert(lineage.root,lineage.contacts[1]!,3),undefined,/LINEAGE_INVALID/);
  fails(successorInsert(lineage.root,lineage.contacts[0]!,2),undefined,/LINEAGE_CONTACT_REUSED/);
  fails(successorInsert(lineage.root,lineage.contacts[1]!,2),undefined,/LINEAGE_EXCLUSION_MISSING/);
  console.log("D3 existing human decision, D4 existing outreach, invalid lineage refused");

  // D-07: a held source lock no longer loses the historical report.
  const undecided=q("select public.__mk(260,'tie')");
  await holding(sourceLock(undecided),()=>{
    const startedAt=ref();
    const r=rpc("record_backlink_auto_contact_selection_attempt",[ws,undecided,"LOCK_TIMEOUT",null,'["LOCK_TIMEOUT"]']);
    assert.equal(r.state,"retry_scheduled");assert.ok(r.next_attempt_at);
    // N-3 (server clock): the report waited the full 5 s lock timeout, and the 60 s delay starts AFTER that wait.
    const fromStart=(Date.parse(r.next_attempt_at)-Date.parse(startedAt))/1000, fromEnd=(Date.parse(r.next_attempt_at)-Date.parse(ref()))/1000;
    assert.ok(fromStart>=64.9,`waiting must not shorten the delay: ${fromStart}`);assert.ok(fromEnd<=60,`delay bound: ${fromEnd}`);
  });

  // N-8 / D-07: reports while a successor is really in flight (inserted, not committed), then after its commit.
  const flight=ready(224);prepare(flight.root);
  q(`create function public.__alt01c_successor_gate() returns trigger language plpgsql as $gate$
     declare v text := current_setting('lock_timeout');
     begin
       if current_setting('application_name')='alt01c-successor-gate' then
         perform set_config('lock_timeout','0',true); perform pg_advisory_lock_shared(444444); perform pg_advisory_unlock_shared(444444);
         perform set_config('lock_timeout',v,true);
       end if;
       return new;
     end $gate$;
     create trigger __alt01c_successor_gate after insert on backlink_auto_contact_decisions for each row execute function public.__alt01c_successor_gate()`);
  const flightReport=(disposition:string,outcome:string|null)=>rpc("record_backlink_auto_contact_selection_attempt",[ws,flight.task,disposition,outcome,"[]"]);
  const flightToken=begin(flight.root).attempt_id, flightGate=new Session("alt01c-gate");
  await flightGate.send("select pg_advisory_lock(444444)");
  const inFlightWriter=concurrent(executeSql(flight.root,flightToken),writer,"alt01c-successor-gate");
  try {
    await waitBlocked("alt01c-successor-gate");
    for(const [disposition,outcome] of [["created","AUTO_SELECTED"],["LOCK_TIMEOUT",null]] as const) {
      const during=flightReport(disposition,outcome);
      assert.equal(during.state,"decided");assert.equal(during.next_attempt_at,null,"a stale report never reschedules a decided source");
      assert.equal(during.effective_decision_id,flight.root,"the uncommitted successor is not visible");
    }
    assert.equal(q("select count(*) from pg_stat_activity where application_name='alt01c-successor-gate' and wait_event_type='Lock'"),"1","the successor was still in flight");
  } finally { await flightGate.send("select pg_advisory_unlock(444444)"); await flightGate.close(); }
  const flown=JSON.parse(await inFlightWriter);assert.equal(flown.disposition,"created");
  assert.equal(flightReport("created","AUTO_SELECTED").effective_decision_id,flown.successor_decision_id);
  assert.equal(successors(flight.root),1);assert.equal(state(flight.root).state,"continued");assert.equal(state(flight.root).consecutive_temporary_count,0);
  q("drop trigger __alt01c_successor_gate on backlink_auto_contact_decisions;drop function public.__alt01c_successor_gate()");

  // Workspace isolation of every RPC.
  const iso=ready(254),isoPrep=prepToken(iso.root);
  assert.equal(rpc("begin_backlink_auto_contact_continuation_preparation",[ws2,iso.root]).disposition,"NOT_FOUND");
  const denied=(call:string,expected:RegExp)=>fails(`select * from public.${call}`,writer,expected);
  denied(`prepare_backlink_auto_contact_continuation(${lit(ws2)},${lit(iso.root)},${lit(isoPrep)})`,/PREPARATION_ATTEMPT_NOT_FOUND/);
  denied(`record_backlink_auto_contact_continuation_preparation_error(${lit(ws2)},${lit(iso.root)},${lit(isoPrep)})`,/PREPARATION_ATTEMPT_NOT_FOUND/);
  assert.equal(prepareWith(iso.root,isoPrep).disposition,"created");
  denied(`begin_backlink_auto_contact_continuation_attempt(${lit(ws2)},${lit(iso.root)})`,/NOT_PREPARED/);
  const isoToken=begin(iso.root).attempt_id;
  denied(`record_authoritative_backlink_auto_contact_continuation(${lit(ws2)},${lit(iso.root)},${lit(isoToken)})`,/ATTEMPT_NOT_FOUND/);
  denied(`record_backlink_auto_contact_continuation_error(${lit(ws2)},${lit(iso.root)},${lit(isoToken)})`,/ATTEMPT_NOT_FOUND/);
  for(const call of [`discover_backlink_auto_contact_continuations(${lit(ws2)},100)`,`list_backlink_auto_contact_continuation_candidates(${lit(ws2)},100)`,
    `list_backlink_auto_contact_continuation_supervision(${lit(ws2)},100)`,`list_backlink_auto_contact_continuation_stops(${lit(ws2)},100,0)`])
    assert.equal(q(`select count(*) from public.${call}`,writer),"0",call);
  const foreignNotice=q(`select min(id) from backlink_auto_contact_continuation_notices where workspace_id=${lit(ws)}`);
  denied(`list_backlink_auto_contact_continuation_notes(${lit(ws2)},${foreignNotice},0,10)`,/INVALID_INPUT/);
  denied(`record_backlink_auto_contact_continuation_note(${lit(ws2)},${foreignNotice},${lit(randomUUID())},'x')`,/INVALID_INPUT/);
  assert.deepEqual(rpc("prepare_backlink_auto_contact_decision_resume",[ws2,iso.root]).reason_codes,["DECISION_NOT_FOUND"]);
  assert.equal(rpc("begin_backlink_auto_contact_decision_resume",[ws2,iso.root]).status,"NOT_FOUND");
  denied(`record_backlink_auto_contact_selection_attempt(${lit(ws2)},${lit(iso.task)},'LOCK_TIMEOUT',null,'[]')`,/SCOPE_INVALID/);
  assert.equal(q(`select (select count(*) from backlink_auto_contact_continuations where workspace_id=${lit(ws2)})+(select count(*) from backlink_auto_contact_preparation_attempts where workspace_id=${lit(ws2)})+(select count(*) from backlink_auto_contact_continuation_notices where workspace_id=${lit(ws2)})`),"0");
  // Unsupported transaction isolation is refused before any write.
  for(const call of [`begin_backlink_auto_contact_continuation_preparation(${lit(ws)},${lit(iso.root)})`,`prepare_backlink_auto_contact_continuation(${lit(ws)},${lit(iso.root)},${lit(isoPrep)})`,
    `record_backlink_auto_contact_continuation_preparation_error(${lit(ws)},${lit(iso.root)},${lit(isoPrep)})`,`begin_backlink_auto_contact_continuation_attempt(${lit(ws)},${lit(iso.root)})`,
    `record_authoritative_backlink_auto_contact_continuation(${lit(ws)},${lit(iso.root)},${lit(isoToken)})`,`record_backlink_auto_contact_continuation_error(${lit(ws)},${lit(iso.root)},${lit(isoToken)})`,
    `discover_backlink_auto_contact_continuations(${lit(ws)},1)`,`begin_backlink_auto_contact_decision_resume(${lit(ws)},${lit(iso.root)})`])
    fails(`begin isolation level serializable;select * from public.${call};rollback`,writer,/ISOLATION_UNSUPPORTED/);
  execute(iso.root,isoToken);
  console.log("workspace isolation and transaction isolation refusals");

  // Exact effect set of one complete successful cycle: nothing downstream.
  const cycle=ready(270),untouched=tableDigests();
  prepare(cycle.root);const child=run(cycle.root).result.successor_decision_id;assert.equal(resumeBegin(child).status,"READY");
  assert.deepEqual(changedTables(untouched,tableDigests()),["backlink_auto_contact_continuation_attempts","backlink_auto_contact_continuation_events","backlink_auto_contact_continuations",
    "backlink_auto_contact_decision_events","backlink_auto_contact_decision_resume_events","backlink_auto_contact_decision_resumes","backlink_auto_contact_decisions",
    "backlink_auto_contact_preparation_attempts","backlink_contact_exclusions"]);

  await discoveryPlan(cycle.root);
}
const migrationPath="supabase/migrations/20261203200000_add_auto_contact_continuation.sql";
/** R5: a copy of the migration creating one object absent from the inventory must not install. Run before C; atomic. */
function uninventoriedInstall() {
  const migration=readFileSync(migrationPath,"utf8"), marker="-- F. ACL closure and verification (D-01).";
  assert.equal(migration.split(marker).length,2);
  // unrelated to every protected table: only the installation-time catalogue comparison can see it
  const mutated=migration.replace(marker,`create function public.__alt01c_uninventoried() returns integer language sql as 'select 1';\n${marker}`);
  assert.throws(()=>execFileSync(bin,[...args,"-f","-"],{input:mutated,encoding:"utf8",stdio:["pipe","pipe","pipe"]}),
    (error:any)=>/CONTINUATION_CREATED_OBJECT_UNLISTED: (public\.)?__alt01c_uninventoried\(\)/.test(String(error.stderr)));
  assert.equal(q("select to_regclass('public.backlink_auto_contact_continuations') is null and to_regprocedure('public.__alt01c_uninventoried()') is null"),"t");
  console.log("R5 installation refuses an object missing from the inventory, atomically");
}
/** R5: the internal continuation writer by exact identity, and the exhaustiveness of the protected inventory. */
function internalWriterClosure() {
  const name="_record_authoritative_auto_contact_continuation_internal", internal=`public.${name}(uuid,uuid)`;
  const oid=`to_regprocedure(${lit(internal)})`, check="select public._backlink_auto_contact_continuation_assert_acl()";
  assert.ok(Buffer.byteLength(name)<=63);
  const identifiers=readFileSync(migrationPath,"utf8").match(/[A-Za-z_][A-Za-z0-9_]*/g)!;
  assert.deepEqual([...new Set(identifiers.filter(w=>Buffer.byteLength(w)>63))],[],"no identifier of the migration is truncated");
  assert.equal(q(`select string_agg(proname||'|'||pg_get_function_identity_arguments(oid)||'|'||prosecdef,';') from pg_proc where strpos(proname,'_record_authoritative_')=1 and strpos(proname,'continuation_intern')>0`),
    `${name}|p_workspace uuid, p_predecessor uuid|true`);
  assert.equal(q(`select count(*) from public._backlink_auto_contact_continuation_protected_objects() where object_kind='function' and object_oid=${oid} and not writer_rpc`),"1");
  assert.equal(q(`select count(*) from pg_proc p cross join lateral aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a where p.oid=${oid} and a.grantee<>p.proowner`),"0","neither PUBLIC nor any grantee");
  assert.equal(q(`select (count(*)>=7)::text||'|'||count(*) filter (where has_function_privilege(r.oid,${oid},'EXECUTE')) from pg_roles r where r.rolname in ('anon','authenticated','service_role','authenticator') or starts_with(r.rolname,'norixo_')`),"true|0");
  // ACL refusal, not the session_user guard: the writer login would pass that guard, and the owner shows what it answers.
  const call=`select * from public.${name}(${lit(ws)},${lit(randomUUID())})`, denied=new RegExp(`permission denied for function ${name}`);
  fails(call,writer,denied);
  for(const role of ["anon","authenticated","service_role"]) fails(`set role ${role}; ${call}`,undefined,denied);
  fails(call,undefined,/AUTO_CONTACT_CONTINUATION_FORBIDDEN/);
  assert.equal(q(`select count(*)||'|'||count(*) filter (where has_function_privilege(${lit(writer)},object_oid,'EXECUTE')) from public._backlink_auto_contact_continuation_protected_objects() where writer_rpc`),"18|18");
  assert.equal(q("select (select count(*) from public._backlink_auto_contact_continuation_expected_objects())||'|'||(select count(distinct (object_kind,object_oid)) from public._backlink_auto_contact_continuation_protected_objects())"),"53|53");
  const normal=ready(271);prepare(normal.root);assert.equal(run(normal.root).result.disposition,"created","the token-bound path still works");

  // Each mutation is rolled back; the inventory function is rewritten in place from its own definition.
  const remap=(from:string,to:string)=>`do $m$ begin execute replace(pg_get_functiondef('public._backlink_auto_contact_continuation_expected_objects()'::regprocedure),${lit(`'${from}'`)},${lit(`'${to}'`)}); end $m$`;
  const refused=(mutation:string,expected:RegExp)=>fails(`begin;${mutation};${check};rollback`,undefined,expected);
  refused(remap(internal,"public.__alt01c_absent()"),/PROTECTED_OBJECT_MISSING: function public\.__alt01c_absent\(\)/);
  refused(remap(internal,"public._record_authoritative_backlink_auto_contact_continuation_internal(uuid,uuid)"),/PROTECTED_OBJECT_MISSING/);
  refused(remap("public.backlink_auto_contact_discovery_cursors","public.__alt01c_absent_table"),/PROTECTED_OBJECT_MISSING: table/);
  // the R5 defect itself: the internal writer silently absent from the inventory
  refused(remap(internal,"public._backlink_auto_contact_chain(uuid)"),new RegExp(`PROTECTED_OBJECT_UNLISTED: public\\.${name}`));
  refused("create function public.__alt01c_reader() returns bigint language sql security definer as 'select count(*) from public.backlink_auto_contact_continuations'",/PROTECTED_OBJECT_UNLISTED: public\.__alt01c_reader/);
  refused("create function public._backlink_auto_contact_chain(text) returns text language sql as 'select null::text'",/PROTECTED_OBJECT_UNLISTED: public\._backlink_auto_contact_chain\(text\)/);
  refused("create sequence public.__alt01c_seq owned by public.backlink_auto_contact_continuations.attempt_count",/PROTECTED_OBJECT_UNLISTED: public\.__alt01c_seq/);
  refused("create view public.__alt01c_view as select * from public.backlink_auto_contact_continuations",/PROTECTED_OBJECT_UNLISTED: public\.__alt01c_view/);
  refused("create function public.__alt01c_trg() returns trigger language plpgsql as 'begin return new; end';create trigger __alt01c_trg before insert on public.backlink_auto_contact_continuation_notes for each row execute function public.__alt01c_trg()",/PROTECTED_OBJECT_UNLISTED: public\.__alt01c_trg/);
  q(check);
  console.log("R5 internal writer closed by exact identity; inventory exhaustive in both directions");
}
/** D-08: seek plan on a synthetic volume, entirely rolled back. The generic-plan verdict is recorded, not assumed. */
async function discoveryPlan(seed: string) {
  const migration=readFileSync("supabase/migrations/20261203200000_add_auto_contact_continuation.sql","utf8");
  assert.ok(migration.includes("and (v_after is null or (x.created_at,x.id)>(v_after,v_id))"),"the explained predicate is the shipped one");
  const logs=process.env.ORCH_LOG_DIR;assert.ok(logs);
  const session=new Session("alt01c-explain"), plans: Record<string, any> = {};
  try {
    await session.send(`begin;
      drop index public.backlink_auto_contact_one_root_selected;
      alter table public.backlink_auto_contact_decisions disable trigger all;
      insert into public.backlink_auto_contact_decisions(workspace_id,promotion_application_id,opportunity_id,source_resolution_task_id,selected_contact_id,outcome,policy_version,score,reasons,observation_ids,facts_fingerprint,producer,idempotency_key,created_at)
        select workspace_id,promotion_application_id,opportunity_id,source_resolution_task_id,selected_contact_id,outcome,policy_version,score,reasons,observation_ids,facts_fingerprint,'explain-fixture','alt01c-explain-'||g,timestamptz '2020-01-01 00:00:00+00'+make_interval(secs=>g)
        from public.backlink_auto_contact_decisions,generate_series(1,20000) g where id=${lit(seed)};
      analyze public.backlink_auto_contact_decisions;
      prepare alt01c_seek(uuid,timestamptz,uuid,timestamptz,uuid,integer) as select x.* from public.backlink_auto_contact_decisions x
        where x.workspace_id=$1 and x.outcome='AUTO_SELECTED' and (x.created_at,x.id)<=($2,$3) and ($4 is null or (x.created_at,x.id)>($4,$5)) order by x.created_at,x.id limit $6`);
    for (const mode of ["force_custom_plan","force_generic_plan"]) {
      await session.send(`set local plan_cache_mode=${mode}`);
      plans[mode]=JSON.parse(await session.send(`explain (analyze, format json) execute alt01c_seek(${lit(ws)},'2030-01-01','ffffffff-ffff-ffff-ffff-ffffffffffff','2020-01-01 02:46:40+00','00000000-0000-0000-0000-000000000000',100)`));
    }
  } finally { await session.send("rollback"); await session.close(); }
  const nodes=(n:any):any[]=>[n,...(n.Plans??[]).flatMap(nodes)];
  const summary=Object.fromEntries(Object.entries(plans).map(([mode,p])=>{
    const scanNode=nodes(p[0].Plan).find(n=>n["Index Name"]!==undefined);
    return [mode,{index:scanNode?.["Index Name"]??null,rows:scanNode?.["Actual Rows"]??null,removed:scanNode?.["Rows Removed by Filter"]??0,condition:scanNode?.["Index Cond"]??null,ms:p[0]["Execution Time"]}];
  }));
  writeFileSync(`${logs}/alt01c-discovery-explain.json`,JSON.stringify({summary,plans},null,2),{flag:"wx"});
  assert.equal(summary.force_custom_plan!.index,"backlink_auto_contact_discovery_seek",JSON.stringify(summary));
  assert.ok(summary.force_custom_plan!.removed<=100,`custom plan must seek past the cursor: ${JSON.stringify(summary)}`);
  console.log(`D-08 discovery plans (generic verdict is evidence for review): ${JSON.stringify(summary)}`);
}
/** D-01/D-02 and final absence of downstream effects. */
async function accessAndSideEffects(f: { task: string; root: string }) {
  const internals=[`select public._backlink_contact_selection_context_internal(${lit(ws)},${lit(f.task)},${lit(f.root)})`,
    `select public._backlink_contact_selection_evaluate_internal(${lit(ws)},${lit(f.task)},now(),${lit(f.root)})`];
  for(const sql of internals) {
    for(const role of [writer,"norixo_contact_selection_evaluator","norixo_contact_snapshot_reader"]) fails(sql,role,/permission denied/);
    for(const role of ["anon","authenticated","service_role"]) fails(`set role ${role}; ${sql}`,undefined,/permission denied/);
  }
  for(const role of ["anon","authenticated","service_role"])
    fails(`set role ${role}; select * from public.begin_backlink_auto_contact_continuation_preparation(${lit(ws)},${lit(f.root)})`,undefined,/permission denied/);
  assert.equal(q(`select string_agg(object_kind||':'||n,',' order by object_kind) from (select object_kind,count(*) n from public._backlink_auto_contact_continuation_protected_objects() where object_kind<>'function' group by 1) x`),"sequence:3,table:8");
  assert.equal(q(`select count(*) from pg_proc p where p.pronamespace='public'::regnamespace and p.proname like '%continuation%' and p.oid not in (select object_oid from public._backlink_auto_contact_continuation_protected_objects())`),"0");
  assert.equal(q(`select count(*) from public._backlink_auto_contact_continuation_protected_objects() o cross join unnest(array['${writer}','norixo_contact_selection_evaluator','norixo_contact_snapshot_reader','anon','authenticated','service_role']) r(role) where o.object_kind='table' and has_table_privilege(r.role,o.object_oid,'SELECT,INSERT,UPDATE,DELETE')`),"0");
  const check="select public._backlink_auto_contact_continuation_assert_acl()";
  q(check);
  internalWriterClosure();
  const owner=q("select current_user");
  for(const [grant,expected] of [
    ["grant select on public.backlink_auto_contact_continuation_notices to anon",/UNEXPECTED_EXPLICIT_ACL/],
    ["grant select(reason) on public.backlink_auto_contact_continuation_notices to anon",/UNEXPECTED_COLUMN_ACL/],
    ["grant execute on function public.discover_backlink_auto_contact_continuations(uuid,integer) to authenticated",/UNEXPECTED_EXPLICIT_ACL/],
    ["grant pg_read_all_data to anon",/UNEXPECTED_EFFECTIVE_PRIVILEGE/],
    [`grant pg_read_all_data to ${writer}`,/UNEXPECTED_EFFECTIVE_PRIVILEGE/],
    [`grant ${writer} to authenticated`,/UNEXPECTED_EFFECTIVE_PRIVILEGE/],
    [`grant "${owner}" to service_role`,/CAN_ASSUME_ADMIN/],
    ["grant pg_execute_server_program to anon",/APPLICATION_ROLE_SERVER_ACCESS/],
    ["create role alt01c_bridge nologin;grant pg_write_server_files to alt01c_bridge;grant alt01c_bridge to authenticated",/APPLICATION_ROLE_SERVER_ACCESS/],
    [`grant pg_read_server_files to ${writer} with inherit false`,/APPLICATION_ROLE_SERVER_ACCESS/],
    ["alter role anon replication",/APPLICATION_ROLE_REPLICATION/],
  ] as const) fails(`begin;${grant};${check};rollback`,undefined,expected);
  q(`begin;create role alt01c_reporting nologin;grant pg_read_all_data,pg_read_server_files,pg_execute_server_program to alt01c_reporting;${check};rollback`);
  fails(`set role ${writer}; select * from public.list_backlink_auto_contact_continuation_stops(${lit(ws)},100,0)`,undefined,/FORBIDDEN/);
  q(`create role alt01c_inherited_probe login inherit;grant ${writer} to alt01c_inherited_probe`);
  fails(`select * from public.list_backlink_auto_contact_continuation_stops(${lit(ws)},100,0)`,"alt01c_inherited_probe",/FORBIDDEN/);
  fails(`select public._backlink_contact_selection_snapshot_internal(${lit(ws)},${lit(f.task)},now(),${lit(f.root)})`,"alt01c_inherited_probe",/permission denied/);
  fails(check,undefined,/UNEXPECTED_EFFECTIVE_PRIVILEGE/);
  q(`revoke ${writer} from alt01c_inherited_probe;drop role alt01c_inherited_probe`);
  assert.equal(q("select has_function_privilege('norixo_auto_contact_decision_producer','public.record_backlink_auto_contact_decision(uuid,uuid,uuid,uuid,uuid,text,text,integer,jsonb,uuid[],text,text)','EXECUTE')"),"f");
  assert.equal(q("select count(*) from backlink_campaigns"),"0");assert.equal(q("select count(*) from backlink_outreach"),"0");
  // Exactly the two owner-seeded prior-attempt fixtures; no function created an attempt or reservation.
  assert.equal(q("select string_agg(id::text,',' order by id::text) from backlink_outreach_attempts"),`${baselineAttempt},${solicitedAttempt}`);
  assert.equal(q("select count(*) from backlink_outreach_initial_attempt_snapshots"),"0");
  assert.equal(q("select count(*) from automation_tasks where task_kind<>'backlinks.contact_resolution'"),"0");
  assert.equal(q("select count(*) from automation_runs where idempotency_key not like 'fixture-source-%'"),"0");
  console.log("S11 ACL: explicit, inherited, escalation and predefined-role paths; old writer closed; no downstream creations; no D7 implementation");
}
async function main() {
  assert.equal(q("show listen_addresses"),"");
  assert.ok(q("show data_directory").startsWith(socket.slice(0,-"/socket".length)));
  if(process.argv[2]==="baseline") await baseline();
  else if(process.argv[2]==="verify") await verify();
  else throw new Error("BASELINE_OR_VERIFY_REQUIRED");
}
main().catch(error=>{ console.error(error);process.exitCode=1; });
