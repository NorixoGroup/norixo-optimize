import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createCanonicalContactSelectionReader } from "../lib/backlinks/services/contactSelectionCanonicalSnapshot";
const socket = process.env.TEST_PG_SOCKET;
if (!socket?.startsWith("/private/tmp/norixo-eligibility.") || process.env.TEST_PG_PORT !== "55432") throw new Error("LOCAL_TEST_TARGET_REQUIRED");
const workspace = "00000000-0000-4000-8000-000000000001"; const task = "40000000-0000-4000-8000-000000000001";
const client = { rpc: async (_name: "read_backlink_contact_selection_snapshot", args: { p_workspace: string; p_task: string }) => {
  try { const out = execFileSync("/usr/local/opt/postgresql@16/bin/psql", ["-X", "-A", "-t", "-q", "-v", "ON_ERROR_STOP=1", "-h", socket, "-p", "55432", "-U", "norixo_contact_snapshot_reader", "-d", "postgres", "-c", `select public.read_backlink_contact_selection_snapshot('${args.p_workspace}'::uuid,'${args.p_task}'::uuid)`], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }); return { data: JSON.parse(out), error: null }; }
  catch { return { data: null, error: "database error" }; }
} };
async function main() {
  const select = createCanonicalContactSelectionReader(client);
  const a = await select(workspace, task); const b = await select(workspace, task);
  assert.equal(a.outcome, "AUTO_SELECTED"); assert.equal(a.selectedContactId, "30000000-0000-4000-8000-000000000001"); assert.equal(a.fingerprint, b.fingerprint);
  if (!("assessments" in a) || !a.assessments) throw new Error("ASSESSMENTS_MISSING");
  const scores = a.assessments.map((x) => x.score).sort((x, y) => (y ?? 0) - (x ?? 0));
  assert.deepEqual(scores, [100, 80]);
  assert.equal((await select("00000000-0000-4000-8000-000000000002", task)).outcome, "DEFERRED");
  assert.equal((await createCanonicalContactSelectionReader({ rpc: async () => ({ data: { candidates: [] }, error: null }) })(workspace, task)).outcome, "DEFERRED");
  assert.equal((await createCanonicalContactSelectionReader({ rpc: async () => ({ data: null, error: "failed" }) })(workspace, task)).outcome, "DEFERRED");
  console.log(`PASS PostgreSQL RPC → TypeScript → R1 AUTO_SELECTED score=${scores[0]} margin=${scores[0]! - scores[1]!}`);
  const admin = (statement: string) => execFileSync("/usr/local/opt/postgresql@16/bin/psql", ["-X", "-q", "-v", "ON_ERROR_STOP=1", "-h", socket!, "-p", "55432", "-d", "postgres", "-c", statement], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const first = "30000000-0000-4000-8000-000000000001"; const second = "30000000-0000-4000-8000-000000000002";
  async function check(id: string, setup: string, reset: string, expected: "DEFERRED" | "BLOCKED", excluded: string | null = null) {
    admin(setup);
    try {
      const result = await select(workspace, task);
      assert.equal(result.outcome, expected, `${id}: ${JSON.stringify(result)}`);
      if (excluded) assert.notEqual(result.selectedContactId, excluded);
      console.log(`${id} PASS outcome=${result.outcome} selected=${result.selectedContactId ?? "null"} reason=${result.reasonCodes.join(",")} scores=${"assessments" in result ? JSON.stringify(result.assessments) : "unavailable"}`);
    } finally { admin(reset); }
  }
  await check("N01", `insert into backlink_outreach values ('80000000-0000-4000-8000-000000000001','${workspace}','${first}','20000000-0000-4000-8000-000000000001',1,now(),now())`, "delete from backlink_outreach", "DEFERRED", first);
  await check("N02", `insert into backlink_email_suppressions values ('${workspace}','synthetic@fixture.test')`, "delete from backlink_email_suppressions where email_normalized='synthetic@fixture.test'", "DEFERRED", first);
  await check("N03", `update backlink_contacts set archived_at=now() where id='${first}'`, `update backlink_contacts set archived_at=null where id='${first}'`, "DEFERRED", first);
  await check("N04", `update backlink_contacts set contact_status='do_not_contact',do_not_contact_at=now() where id='${first}'`, `update backlink_contacts set contact_status='unverified',do_not_contact_at=null where id='${first}'`, "DEFERRED", first);
  await check("N09", `update automation_tasks set output=jsonb_set(output,'{createdContactIds}','["30000000-0000-4000-8000-000000000099"]') where id='${task}'`, `update automation_tasks set output='{"createdContactIds":["${first}","${second}"],"existingContactIds":[]}' where id='${task}'`, "DEFERRED");
  await check("N10", `update backlink_contacts set email_normalized=null where id='${first}'`, `update backlink_contacts set email_normalized='synthetic@fixture.test' where id='${first}'`, "DEFERRED");
  await check("N11", `insert into backlink_email_suppressions values ('${workspace}','synthetic@fixture.test'),('${workspace}','editor2@fixture.test')`, "delete from backlink_email_suppressions", "BLOCKED");
  admin(`insert into backlink_contact_observations(id,workspace_id,domain_id,opportunity_id,contact_id,source_task_id,producer,source_url,observation_type,facts,contract_version,collected_at,fingerprint) values('70000000-0000-4000-8000-000000000003','${workspace}','10000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000001','${second}','${task}','fixture','https://fixture.test/','mailto','{"value":"editor2@fixture.test"}','contact-observation-sql-v1',now(),repeat('9',64)); insert into backlink_contact_observation_context(observation_id,role_title,context_text,extractor_version,content_fingerprint,context_fingerprint) values('70000000-0000-4000-8000-000000000003','Editor','{"email":"editor2@fixture.test","jobTitle":"Editor","organizationUrl":"https://fixture.test","subjectUrl":"https://fixture.test/article"}','contact-resolution-selection-v1',repeat('8',64),repeat('7',64));`);
  const tie = await select(workspace, task); assert.equal(tie.outcome, "DEFERRED");
  assert.ok("assessments" in tie); assert.deepEqual(tie.assessments?.map((x) => x.score), [100, 100]);
  console.log(`N08 PASS outcome=${tie.outcome} selected=${tie.selectedContactId ?? "null"} reason=${tie.reasonCodes.join(",")} scores=${JSON.stringify(tie.assessments)}`);

  async function separateScenario(suffix: number, mode: "expired" | "contradiction" | "margin") {
    const newTask = `40000000-0000-4000-8000-00000000000${suffix}`;
    const one = `71000000-0000-4000-8000-0000000000${suffix}1`; const two = `71000000-0000-4000-8000-0000000000${suffix}2`;
    admin(`insert into automation_tasks select '${newTask}',workspace_id,run_id,system,task_kind,status,input,output,claimed_at,lease_expires_at from automation_tasks where id='${task}';
      insert into backlink_contact_observations select '${one}',workspace_id,domain_id,opportunity_id,contact_id,'${newTask}',producer,source_url,observation_type,facts,contract_version,${mode === "expired" ? "now()-interval '31 days'" : "now()"},repeat('${suffix}',64) from backlink_contact_observations where id='70000000-0000-4000-8000-000000000001';
      insert into backlink_contact_observation_context(observation_id,role_title,context_text,extractor_version,content_fingerprint,context_fingerprint,recorded_at) select '${one}',role_title,context_text,extractor_version,content_fingerprint,repeat('${suffix}',64),recorded_at from backlink_contact_observation_context where observation_id='70000000-0000-4000-8000-000000000001';`);
    // Context table's physical order is recorded_at, context_fingerprint; use explicit columns below for the second fixture.
    admin(`insert into backlink_contact_observations select '${two}',workspace_id,domain_id,opportunity_id,contact_id,'${newTask}',producer,source_url,observation_type,facts,contract_version,now(),repeat('a',64) from backlink_contact_observations where id='70000000-0000-4000-8000-000000000002';
      insert into backlink_contact_observation_context(observation_id,role_title,context_text,extractor_version,content_fingerprint,context_fingerprint)
      values('${two}','${mode === "margin" ? "Marketing Manager" : "Editor"}','${JSON.stringify({ email: "editor2@fixture.test", jobTitle: mode === "margin" ? "Marketing Manager" : "Editor", ...(mode === "margin" ? { organizationUrl: "https://fixture.test", subjectUrl: "https://fixture.test/article" } : {}) })}','contact-resolution-selection-v1',repeat('a',64),repeat('b',64));`);
    if (mode === "contradiction") {
      const third = `71000000-0000-4000-8000-0000000000${suffix}3`;
      admin(`insert into backlink_contact_observations select '${third}',workspace_id,domain_id,opportunity_id,contact_id,'${newTask}',producer,source_url,observation_type,facts,contract_version,now(),repeat('c',64) from backlink_contact_observations where id='70000000-0000-4000-8000-000000000001';
       insert into backlink_contact_observation_context(observation_id,role_title,context_text,extractor_version,content_fingerprint,context_fingerprint) values('${third}','Marketing Manager','{"email":"synthetic@fixture.test","jobTitle":"Marketing Manager"}','contact-resolution-selection-v1',repeat('c',64),repeat('d',64));`);
    }
    const result = await select(workspace, newTask); assert.equal(result.outcome, "DEFERRED", `${mode}: ${JSON.stringify(result)}`);
    if (mode === "margin") { assert.ok("assessments" in result); assert.deepEqual(result.assessments?.map((x) => x.score).sort((a,b) => (b ?? 0)-(a ?? 0)), [100,85]); }
    console.log(`N0${suffix} PASS fixture=${mode} outcome=${result.outcome} selected=${result.selectedContactId ?? "null"} reason=${result.reasonCodes.join(",")} scores=${"assessments" in result ? JSON.stringify(result.assessments) : "unavailable"}`);
  }
  await separateScenario(5,"expired"); await separateScenario(6,"contradiction"); await separateScenario(7,"margin");

}
void main();
