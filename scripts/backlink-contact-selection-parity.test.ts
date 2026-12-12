/**
 * R3-C1 differential bench: the authoritative PostgreSQL evaluator versus the TypeScript R1 evaluator on the SAME canonical data and
 * the SAME reference time. Local disposable PostgreSQL only (private socket, port 55432, no TCP). Nothing here writes a decision.
 *
 * TypeScript side : createCanonicalContactSelectionReader (R3-B) -> evaluatePersistedCandidates -> evaluateAutoContactSelection (R1)
 * PostgreSQL side : _backlink_contact_selection_evaluate_internal(workspace, task, reference time)
 * Divergence classes:
 *   PERMISSIVE   = SQL selects where TypeScript does not (or another contact): BLOCKING, always fails the bench.
 *   CONSERVATIVE = TypeScript selects where SQL does not: allowed ONLY for the explicitly declared scenarios (expect "conservative").
 *   DIFFERENT    = any other difference in outcome, selected contact, scores, reasons, margin: fails the bench.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createCanonicalContactSelectionReader } from "../lib/backlinks/services/contactSelectionCanonicalSnapshot";

const socket = process.env.TEST_PG_SOCKET;
if (!socket?.startsWith("/private/tmp/norixo-parity.") || process.env.TEST_PG_PORT !== "55432") throw new Error("LOCAL_TEST_TARGET_REQUIRED");
const PSQL = "/usr/local/opt/postgresql@16/bin/psql";
const WS = "00000000-0000-4000-8000-000000000001";
const DOM = "10000000-0000-4000-8000-000000000001";
const OPP = "20000000-0000-4000-8000-000000000001";
const OPP2 = "20000000-0000-4000-8000-000000000002";
const WS2 = "00000000-0000-4000-8000-000000000002";
const BASE_TASK = "40000000-0000-4000-8000-000000000001";
const REF = "2026-12-02T12:00:00.000Z";
const REF_MS = Date.parse(REF);
const DAY = 86_400_000;

function psql(sql: string, user?: string): string {
  const args = ["-X", "-A", "-t", "-q", "-v", "ON_ERROR_STOP=1", "-h", socket!, "-p", "55432", ...(user ? ["-U", user] : []), "-d", "postgres", "-c", sql];
  return execFileSync(PSQL, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}
const hex = (n: number) => n.toString(16).padStart(12, "0");

type ObsSpec = { role?: string; ctx?: "full" | "basic" | "other-subject" | "other-org" | "invalid-json" | "json-array" | "email-mismatch" | "jobtitle-mismatch" | "no-org"; ageMs?: number; url?: string; kind?: "mailto" | "visible_email"; extractor?: string; badFingerprint?: boolean };
type MailboxResult = "undeliverable" | "risky" | "unknown" | "provider_error" | "deliverable";
type CandSpec = { rank: number; email?: string | null; status?: string; archived?: boolean; dnc?: boolean; suppressed?: boolean; outreach?: "prior" | "dup"; obs?: ObsSpec[];
  // ALT-01-B canonical exclusions (all written as real canonical rows of the disposable database)
  mailbox?: MailboxResult[];                 // verification results of THIS contact's current address, oldest first
  sharedUndeliverable?: boolean;             // the same address is carried by ANOTHER contact of the workspace, proven undeliverable
  otherWorkspaceUndeliverable?: boolean;     // the same address proven undeliverable in ANOTHER workspace only
  oldAddressUndeliverable?: boolean;         // the contact's PREVIOUS address was proven undeliverable (verification on this contact, old fingerprint)
  chain?: "same-address" | "other-address" | "other-opportunity"; // registry REJECTED_IN_CHAIN row
  inconsistentEvidence?: boolean;            // an undeliverable verification of this address whose contact lives in another workspace (corruption)
};
type Scenario = { name: string; candidates: CandSpec[]; reverseOutput?: boolean; expect?: "conservative" };

let counter = 0;
let obsCounter = 0;
function build(sc: Scenario): { task: string; ids: string[] } {
  counter += 1;
  const n = counter;
  const task = `4f000000-0000-4000-8000-${hex(n)}`;
  const stmts: string[] = [];
  const ids: string[] = [];
  for (const c of sc.candidates) {
    const id = `3f000000-0000-4000-8000-${hex(n * 100 + c.rank)}`;
    ids.push(id);
    const email = c.email === undefined ? `s${n}c${c.rank}@fixture.test` : c.email;
    const e = email === null ? "null" : `'${email}'`;
    const st = c.status ?? (c.archived ? "archived" : c.dnc ? "do_not_contact" : "unverified");
    stmts.push(`insert into backlink_contacts values ('${id}','${WS}','${DOM}',${e},'${st}',${c.archived ? "'2026-11-01T00:00:00Z'" : "null"},${c.dnc ? "'2026-11-01T00:00:00Z'" : "null"});`);
    if (c.suppressed && email) stmts.push(`insert into backlink_email_suppressions values ('${WS}','${email}');`);
    const fpOf = (e: string) => `encode(sha256(convert_to('${e}','UTF8')),'hex')`;
    if (email) {
      (c.mailbox ?? []).forEach((res, k) => stmts.push(`insert into backlink_contact_mailbox_verifications(workspace_id,contact_id,verification_key,email_fingerprint,provider,result,checked_at) values ('${WS}','${id}','pv-${n}-${c.rank}-${k}',${fpOf(email)},'fixture','${res}','${new Date(REF_MS - (10 - k) * 3_600_000).toISOString()}');`));
      if (c.oldAddressUndeliverable) stmts.push(`insert into backlink_contact_mailbox_verifications(workspace_id,contact_id,verification_key,email_fingerprint,provider,result,checked_at) values ('${WS}','${id}','pv-old-${n}-${c.rank}',${fpOf(`old-${email}`)},'fixture','undeliverable','2026-11-01T00:00:00Z');`);
      if (c.sharedUndeliverable) {
        const other = `3d000000-0000-4000-8000-${hex(n * 100 + c.rank)}`;
        stmts.push(`insert into backlink_contacts values ('${other}','${WS}','${DOM}','${email}','unverified',null,null);`);
        stmts.push(`insert into backlink_contact_mailbox_verifications(workspace_id,contact_id,verification_key,email_fingerprint,provider,result,checked_at) values ('${WS}','${other}','pv-shared-${n}-${c.rank}',${fpOf(email)},'fixture','undeliverable','2026-11-01T00:00:00Z');`);
      }
      if (c.otherWorkspaceUndeliverable) {
        const other = `3c000000-0000-4000-8000-${hex(n * 100 + c.rank)}`;
        stmts.push(`insert into backlink_contacts values ('${other}','${WS2}','${DOM}','${email}','unverified',null,null);`);
        stmts.push(`insert into backlink_contact_mailbox_verifications(workspace_id,contact_id,verification_key,email_fingerprint,provider,result,checked_at) values ('${WS2}','${other}','pv-ws2-${n}-${c.rank}',${fpOf(email)},'fixture','undeliverable','2026-11-01T00:00:00Z');`);
      }
      if (c.inconsistentEvidence) {
        const other = `3b000000-0000-4000-8000-${hex(n * 100 + c.rank)}`;
        stmts.push(`insert into backlink_contacts values ('${other}','${WS2}','${DOM}','${email}','unverified',null,null);`);
        stmts.push(`alter table backlink_contact_mailbox_verifications disable trigger trg_backlink_contact_mailbox_verifications_workspace_integrity;`);
        stmts.push(`insert into backlink_contact_mailbox_verifications(workspace_id,contact_id,verification_key,email_fingerprint,provider,result,checked_at) values ('${WS}','${other}','pv-bad-${n}-${c.rank}',${fpOf(email)},'fixture','undeliverable','2026-11-01T00:00:00Z');`);
        stmts.push(`alter table backlink_contact_mailbox_verifications enable trigger trg_backlink_contact_mailbox_verifications_workspace_integrity;`);
      }
      if (c.chain) stmts.push(`insert into backlink_contact_exclusions(workspace_id,scope,opportunity_id,contact_id,email_fingerprint,reason,evidence_kind,evidence_id,provenance) values ('${WS}','opportunity','${c.chain === "other-opportunity" ? OPP2 : OPP}','${id}',${fpOf(c.chain === "other-address" ? `old-${email}` : email)},'REJECTED_IN_CHAIN','auto_decision_resume','9f000000-0000-4000-8000-${hex(n * 100 + c.rank)}','parity-fixture');`);
    }
    if (c.outreach) stmts.push(`insert into backlink_outreach values ('8f000000-0000-4000-8000-${hex(n * 100 + c.rank)}','${WS}','${id}','${OPP}',${c.outreach === "prior" ? 1 : 0},${c.outreach === "prior" ? "'2026-11-01T00:00:00Z'" : "null"},${c.outreach === "prior" ? "'2026-11-01T00:00:00Z'" : "null"});`);
  }
  const ordered = sc.reverseOutput ? [...ids].reverse() : ids;
  stmts.push(`insert into automation_tasks select '${task}',workspace_id,run_id,system,task_kind,status,input,jsonb_build_object('createdContactIds','${JSON.stringify(ordered)}'::jsonb,'existingContactIds','[]'::jsonb),claimed_at,lease_expires_at from automation_tasks where id='${BASE_TASK}';`);
  for (const c of sc.candidates) {
    const id = `3f000000-0000-4000-8000-${hex(n * 100 + c.rank)}`;
    const email = c.email === undefined ? `s${n}c${c.rank}@fixture.test` : c.email;
    for (const o of c.obs ?? []) {
      obsCounter += 1;
      const oid = `7f000000-0000-4000-8000-${hex(obsCounter)}`;
      const role = o.role ?? "Editor";
      const observed = new Date(REF_MS - (o.ageMs ?? 0)).toISOString();
      const fp = obsCounter.toString(16).padStart(64, "0");
      const full = { email, jobTitle: role, organizationUrl: "https://fixture.test", subjectUrl: "https://fixture.test/article" };
      const ctxKind = o.ctx ?? "full";
      let ctx: string;
      switch (ctxKind) {
        case "full": ctx = JSON.stringify(full); break;
        case "basic": ctx = JSON.stringify({ email, jobTitle: role }); break;
        case "no-org": ctx = JSON.stringify({ email, jobTitle: role, subjectUrl: "https://fixture.test/article" }); break;
        case "other-subject": ctx = JSON.stringify({ ...full, subjectUrl: "https://fixture.test/other" }); break;
        case "other-org": ctx = JSON.stringify({ ...full, organizationUrl: "https://other.test" }); break;
        case "email-mismatch": ctx = JSON.stringify({ ...full, email: "someone-else@fixture.test" }); break;
        case "jobtitle-mismatch": ctx = JSON.stringify({ ...full, jobTitle: "Intern" }); break;
        case "json-array": ctx = JSON.stringify([full]); break;
        default: ctx = "{not json";
      }
      const sql = (v: string) => `'${v.replace(/'/g, "''")}'`;
      stmts.push(`insert into backlink_contact_observations(id,workspace_id,domain_id,opportunity_id,contact_id,source_task_id,producer,source_url,observation_type,facts,contract_version,collected_at,fingerprint) values ('${oid}','${WS}','${DOM}','${OPP}','${id}','${task}','fixture',${sql(o.url ?? "https://fixture.test/team")},'${o.kind ?? "mailto"}',${sql(JSON.stringify({ value: email }))},'contact-observation-sql-v1','${observed}','${fp}');`);
      stmts.push(`insert into backlink_contact_observation_context(observation_id,role_title,context_text,extractor_version,content_fingerprint,context_fingerprint) values ('${oid}',${sql(role)},${sql(ctx)},${sql(o.extractor ?? "contact-resolution-selection-v1")},repeat('b',64),${o.badFingerprint ? "repeat('Z',64)" : `'${fp}'`});`);
    }
  }
  psql(stmts.join("\n"));
  return { task, ids };
}

type Result = { outcome: string; selectedContactId: string | null; reasonCodes: readonly string[]; assessments?: readonly { contactId: string; score: number | null; reasons: readonly string[] }[] };
const norm = (r: Result) => ({
  outcome: r.outcome, selected: r.selectedContactId, reasons: [...r.reasonCodes],
  assessments: r.assessments == null ? null : [...r.assessments].sort((a, b) => (a.contactId < b.contactId ? -1 : 1)).map((a) => ({ id: a.contactId, score: a.score, reasons: [...a.reasons] })),
});
function marginOf(a: ReturnType<typeof norm>["assessments"]): number | null {
  const ranked = (a ?? []).filter((x) => x.score != null).map((x) => x.score as number).sort((x, y) => y - x);
  return ranked.length > 1 ? ranked[0]! - ranked[1]! : null;
}

async function tsEvaluate(task: string): Promise<Result> {
  const client = { rpc: async (_n: "read_backlink_contact_selection_snapshot", args: { p_workspace: string; p_task: string }) => {
    try { return { data: JSON.parse(psql(`select public._backlink_contact_selection_snapshot_internal('${args.p_workspace}','${args.p_task}','${REF}'::timestamptz)`)), error: null }; }
    catch { return { data: null, error: "database error" }; }
  } };
  return createCanonicalContactSelectionReader(client)(WS, task) as unknown as Result;
}
function sqlEvaluate(task: string): ReturnType<typeof norm> & { margin: number | null; digest: string | null } {
  const raw = JSON.parse(psql(`select public._backlink_contact_selection_evaluate_internal('${WS}','${task}','${REF}'::timestamptz)`)) as Record<string, unknown>;
  const r = norm({ outcome: String(raw.outcome), selectedContactId: (raw.selectedContactId as string | null) ?? null, reasonCodes: raw.reasonCodes as string[],
    assessments: raw.assessments == null ? undefined : (raw.assessments as Array<{ contactId: string; score: number | null; reasons: string[] }>) });
  return { ...r, margin: (raw.margin as number | null | undefined) ?? null, digest: (raw.snapshotDigest as string | null | undefined) ?? null };
}

const failures: string[] = [];
const stats = { total: 0, identical: 0, conservative: 0, permissive: 0, different: 0, outcomes: {} as Record<string, number> };
async function compare(sc: Scenario): Promise<void> {
  const { task } = build(sc);
  const ts = norm(await tsEvaluate(task));
  const sql = sqlEvaluate(task);
  // drift guard: the internal snapshot builder must equal the privileged public reader (modulo the reference time)
  let internal: unknown = null; let publicSnap: unknown = null; let ie = false; let pe = false;
  try { internal = JSON.parse(psql(`select public._backlink_contact_selection_snapshot_internal('${WS}','${task}','${REF}'::timestamptz)`)); } catch { ie = true; }
  try { publicSnap = JSON.parse(psql(`select public.read_backlink_contact_selection_snapshot('${WS}','${task}')`, "norixo_contact_snapshot_reader")); } catch { pe = true; }
  if (ie !== pe) failures.push(`${sc.name}: SNAPSHOT DRIFT (internal ${ie ? "fails" : "ok"} / public ${pe ? "fails" : "ok"})`);
  else if (!ie) {
    const strip = (x: unknown) => { const { referenceTime: _r, ...rest } = x as Record<string, unknown>; return JSON.stringify(rest); };
    if (strip(internal) !== strip(publicSnap)) failures.push(`${sc.name}: SNAPSHOT DRIFT (contents differ)`);
  }
  stats.total += 1;
  stats.outcomes[`${ts.outcome}/${sql.outcome}`] = (stats.outcomes[`${ts.outcome}/${sql.outcome}`] ?? 0) + 1;
  const same = ts.outcome === sql.outcome && ts.selected === sql.selected && JSON.stringify(ts.reasons) === JSON.stringify(sql.reasons) &&
    JSON.stringify(ts.assessments) === JSON.stringify(sql.assessments) && marginOf(ts.assessments) === (sql.assessments == null ? null : sql.margin);
  if (same) { if (sc.expect === "conservative") failures.push(`${sc.name}: declared conservative but identical (update the declaration)`); stats.identical += 1; return; }
  const permissive = sql.outcome === "AUTO_SELECTED" && (ts.outcome !== "AUTO_SELECTED" || ts.selected !== sql.selected);
  const conservative = ts.outcome === "AUTO_SELECTED" && sql.outcome !== "AUTO_SELECTED";
  if (permissive) { stats.permissive += 1; failures.push(`${sc.name}: PERMISSIVE divergence (blocking) ts=${JSON.stringify(ts)} sql=${JSON.stringify(sql)}`); }
  else if (conservative && sc.expect === "conservative") { stats.conservative += 1; console.log(`DECLARED-CONSERVATIVE ${sc.name}: ts selects, sql ${sql.outcome} (${sql.reasons.join(",")})`); }
  else { stats.different += 1; failures.push(`${sc.name}: ${conservative ? "UNDECLARED CONSERVATIVE" : "DIFFERENT"} ts=${JSON.stringify(ts)} sql=${JSON.stringify(sql)}`); }
}

const ed = (extra: Partial<ObsSpec> = {}): ObsSpec[] => [{ role: "Editor", ctx: "full", ...extra }];
const mm = (extra: Partial<ObsSpec> = {}): ObsSpec[] => [{ role: "Marketing Manager", ctx: "full", ...extra }];
const edNoCtx = (): ObsSpec[] => [{ role: "Editor", ctx: "basic" }];       // editorial, relevance unproven -> 80
const plain = (): ObsSpec[] => [{ role: "Writer", ctx: "basic" }];          // neither -> 65
const fixed: Scenario[] = [
  { name: "single 100", candidates: [{ rank: 1, obs: ed() }] },
  { name: "100 vs 80 (margin 20) -> AUTO_SELECTED", candidates: [{ rank: 1, obs: ed() }, { rank: 2, obs: edNoCtx() }] },
  { name: "100 vs 85 (margin 15) -> DEFERRED", candidates: [{ rank: 1, obs: ed() }, { rank: 2, obs: mm() }] },
  { name: "100 vs 100 -> DEFERRED", candidates: [{ rank: 1, obs: ed() }, { rank: 2, obs: ed() }] },
  { name: "85 vs 65 (marketing manager relevant, margin 20) -> AUTO_SELECTED", candidates: [{ rank: 1, obs: mm() }, { rank: 2, obs: plain() }] },
  { name: "single 85 exactly (marketing manager) -> AUTO_SELECTED", candidates: [{ rank: 1, obs: mm() }] },
  { name: "single 80 (just below 85) -> DEFERRED", candidates: [{ rank: 1, obs: edNoCtx() }] },
  { name: "single 65 -> DEFERRED", candidates: [{ rank: 1, obs: plain() }] },
  { name: "marketing manager WITHOUT employer context: no editorial points, relevance unproven", candidates: [{ rank: 1, obs: [{ role: "Marketing Manager", ctx: "basic" }] }] },
  { name: "marketing manager, other subject", candidates: [{ rank: 1, obs: mm({ ctx: "other-subject" }) }] },
  { name: "marketing manager, other organisation", candidates: [{ rank: 1, obs: mm({ ctx: "other-org" }) }] },
  { name: "marketing manager without organisation url", candidates: [{ rank: 1, obs: mm({ ctx: "no-org" }) }] },
  { name: "evidence exactly 30 days old -> fresh", candidates: [{ rank: 1, obs: ed({ ageMs: 30 * DAY }) }] },
  { name: "evidence 30 days + 1 ms -> expired", candidates: [{ rank: 1, obs: ed({ ageMs: 30 * DAY + 1 }) }] },
  { name: "evidence 31 days -> expired", candidates: [{ rank: 1, obs: ed({ ageMs: 31 * DAY }) }] },
  { name: "evidence 1 ms in the future", candidates: [{ rank: 1, obs: ed({ ageMs: -1 }) }] },
  { name: "evidence exactly at the reference instant", candidates: [{ rank: 1, obs: ed({ ageMs: 0 }) }] },
  { name: "fresh + expired observation (contradictory)", candidates: [{ rank: 1, obs: [{ role: "Editor", ctx: "full", ageMs: 1000 }, { role: "Editor", ctx: "full", ageMs: 40 * DAY }] }] },
  { name: "two observations with contradictory roles", candidates: [{ rank: 1, obs: [{ role: "Editor", ctx: "full" }, { role: "Marketing Manager", ctx: "full" }] }] },
  { name: "same role different case/space (consistent)", candidates: [{ rank: 1, obs: [{ role: "Editor", ctx: "full" }, { role: " editor ", ctx: "full" }] }] },
  { name: "no observation at all", candidates: [{ rank: 1, obs: [] }] },
  { name: "observation: context is not JSON", candidates: [{ rank: 1, obs: ed({ ctx: "invalid-json" }) }] },
  { name: "observation: context is a JSON array", candidates: [{ rank: 1, obs: ed({ ctx: "json-array" }) }] },
  { name: "observation: context email mismatch", candidates: [{ rank: 1, obs: ed({ ctx: "email-mismatch" }) }] },
  { name: "observation: context jobTitle mismatch", candidates: [{ rank: 1, obs: ed({ ctx: "jobtitle-mismatch" }) }] },
  { name: "observation: foreign source host", candidates: [{ rank: 1, obs: ed({ url: "https://other.test/team" }) }] },
  { name: "observation: http source", candidates: [{ rank: 1, obs: ed({ url: "http://fixture.test/team" }) }] },
  { name: "observation: explicit non-default port", candidates: [{ rank: 1, obs: ed({ url: "https://fixture.test:8443/team" }) }] },
  { name: "observation: userinfo", candidates: [{ rank: 1, obs: ed({ url: "https://user@fixture.test/team" }) }] },
  { name: "observation: uppercase host (normalised by the URL parser)", candidates: [{ rank: 1, obs: ed({ url: "https://FIXTURE.TEST/team" }) }] },
  { name: "observation: default port 443 spelled out", candidates: [{ rank: 1, obs: ed({ url: "https://fixture.test:443/team" }) }] },
  // (a wrong extractor version cannot be stored: the context table's CHECK constraint refuses it; the evaluator still re-checks it)
  { name: "observation: visible_email kind", candidates: [{ rank: 1, obs: ed({ kind: "visible_email" }) }] },
  { name: "role: editorial director", candidates: [{ rank: 1, obs: ed({ role: "Editorial Director" }) }] },
  { name: "role: editor in chief", candidates: [{ rank: 1, obs: ed({ role: "Editor in Chief" }) }] },
  { name: "role: content editor (not an editorial role)", candidates: [{ rank: 1, obs: ed({ role: "Content Editor" }) }] },
  { name: "role: double space", candidates: [{ rank: 1, obs: ed({ role: "Editorial  Director" }) }] },
  { name: "role: upper case EDITOR", candidates: [{ rank: 1, obs: ed({ role: "EDITOR" }) }] },
  { name: "exclusion: suppressed", candidates: [{ rank: 1, suppressed: true, obs: ed() }] },
  { name: "exclusion: archived", candidates: [{ rank: 1, archived: true, obs: ed() }] },
  { name: "exclusion: do-not-contact", candidates: [{ rank: 1, dnc: true, obs: ed() }] },
  { name: "exclusion: prior solicitation", candidates: [{ rank: 1, outreach: "prior", obs: ed() }] },
  { name: "exclusion: duplicate outreach", candidates: [{ rank: 1, outreach: "dup", obs: ed() }] },
  { name: "exclusion removes the winner: 100 excluded, 85 alone", candidates: [{ rank: 1, suppressed: true, obs: ed() }, { rank: 2, obs: mm() }] },
  { name: "all candidates excluded -> BLOCKED", candidates: [{ rank: 1, suppressed: true, obs: ed() }, { rank: 2, archived: true, obs: ed() }] },
  { name: "excluded winner + uncertain loser -> DEFERRED", candidates: [{ rank: 1, suppressed: true, obs: ed() }, { rank: 2, obs: [] }] },
  { name: "contact without email: ineligible on both sides", candidates: [{ rank: 1, email: null, obs: [] }] },
  { name: "UNKNOWN: unknown contact status (canonical read refuses)", candidates: [{ rank: 1, status: "mystery", obs: ed() }] },
  { name: "generic mailbox without editorial role", candidates: [{ rank: 1, email: "info@fixture.test", obs: [{ role: "Writer", ctx: "basic" }] }] },
  { name: "email at another domain (company coherence)", candidates: [{ rank: 1, email: "x.other@elsewhere.test", obs: ed({ url: "https://fixture.test/team" }) }] },
  { name: "permutation A: ids ascending, output ascending", candidates: [{ rank: 1, obs: ed() }, { rank: 2, obs: edNoCtx() }, { rank: 3, obs: plain() }] },
  { name: "permutation B: winner has the HIGHEST id", candidates: [{ rank: 3, obs: ed() }, { rank: 2, obs: edNoCtx() }, { rank: 1, obs: plain() }] },
  { name: "permutation C: output array reversed", reverseOutput: true, candidates: [{ rank: 1, obs: ed() }, { rank: 2, obs: edNoCtx() }, { rank: 3, obs: plain() }] },
  { name: "permutation D: tie 100/100 the other way round", reverseOutput: true, candidates: [{ rank: 2, obs: ed() }, { rank: 1, obs: ed() }] },
  { name: "three-way: 100, 85, 80", candidates: [{ rank: 1, obs: ed() }, { rank: 2, obs: mm() }, { rank: 3, obs: edNoCtx() }] },
  // inputs the WHATWG URL parser / String.prototype.trim normalise: the SQL evaluator reproduces exactly that pre-processing
  { name: "URL with a tab inside the host (WHATWG removes it)", candidates: [{ rank: 1, obs: ed({ url: "https://fixture\t.test/team" }) }] },
  { name: "URL with a newline in the path", candidates: [{ rank: 1, obs: ed({ url: "https://fixture.test/te\nam" }) }] },
  { name: "URL with leading/trailing blanks", candidates: [{ rank: 1, obs: ed({ url: "  https://fixture.test/team " }) }] },
  { name: "URL with a backslash separator", candidates: [{ rank: 1, obs: ed({ url: "https://fixture.test\\team" }) }] },
  { name: "URL with an empty port", candidates: [{ rank: 1, obs: ed({ url: "https://fixture.test:/team" }) }] },
  { name: "role with a trailing non-breaking space (JS trim removes it)", candidates: [{ rank: 1, obs: ed({ role: "Editor\u00a0" }) }] },
  { name: "role with an ideographic space", candidates: [{ rank: 1, obs: ed({ role: "\u3000Editor" }) }] },
  { name: "role with a zero-width space (NOT trimmed by JS)", candidates: [{ rank: 1, obs: ed({ role: "Editor\u200b" }) }] },
];

// seeded random scenarios (mulberry32): same seed, same bench
function rng(seed: number) { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const rand = rng(20261202);
const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
const ROLES = ["Editor", "editor", "Editorial Director", "Editor in Chief", "Marketing Manager", "marketing manager", " Editor ", "Reporter", "Intern", "Editorial  Director", "Content Editor", "Writer", "EDITOR"];
const CTXS: ObsSpec["ctx"][] = ["full", "full", "full", "basic", "other-subject", "other-org", "no-org", "invalid-json", "json-array", "email-mismatch", "jobtitle-mismatch"];
const AGES = [0, 1000, DAY, 29 * DAY, 30 * DAY, 30 * DAY + 1, 31 * DAY, -1, -DAY];
const URLS = ["https://fixture.test/team", "https://fixture.test/team", "https://fixture.test/team", "https://fixture.test:443/x", "https://FIXTURE.TEST/x", "http://fixture.test/x", "https://other.test/x", "https://fixture.test:8443/x", "https://user@fixture.test/x"];
function randomScenario(i: number): Scenario {
  const n = 1 + Math.floor(rand() * 4);
  const candidates: CandSpec[] = [];
  const ranks = [1, 2, 3, 4].sort(() => rand() - 0.5).slice(0, n);
  for (const rank of ranks) {
    const obsN = Math.floor(rand() * 3) + (rand() < 0.85 ? 1 : 0);
    const obs: ObsSpec[] = [];
    const role = pick(ROLES);
    for (let k = 0; k < obsN; k += 1) obs.push({ role: rand() < 0.8 ? role : pick(ROLES), ctx: pick(CTXS), ageMs: pick(AGES), url: pick(URLS), kind: rand() < 0.7 ? "mailto" : "visible_email" });
    candidates.push({ rank, obs, suppressed: rand() < 0.06, archived: rand() < 0.05, dnc: rand() < 0.04, outreach: rand() < 0.06 ? (rand() < 0.5 ? "prior" : "dup") : undefined });
  }
  return { name: `random #${i}`, candidates, reverseOutput: rand() < 0.5 };
}

// ---- ALT-01-B: canonical exclusions. A SEPARATE seed keeps the 220 historical random scenarios byte-identical. ----
const fixedB: (Scenario & { sql: [string, number | null] })[] = [
  { name: "B: undeliverable winner excluded, runner-up alone selected", candidates: [{ rank: 1, obs: ed(), mailbox: ["undeliverable"] }, { rank: 2, obs: mm() }], sql: ["AUTO_SELECTED", 2] },
  { name: "B: undeliverable single candidate -> BLOCKED", candidates: [{ rank: 1, obs: ed(), mailbox: ["undeliverable"] }], sql: ["BLOCKED", null] },
  { name: "B: undeliverable then risky/unknown/provider_error stays excluded", candidates: [{ rank: 1, obs: ed(), mailbox: ["undeliverable", "risky", "unknown", "provider_error"] }, { rank: 2, obs: mm() }], sql: ["AUTO_SELECTED", 2] },
  { name: "B: undeliverable then deliverable stays excluded (no automatic lifting)", candidates: [{ rank: 1, obs: ed(), mailbox: ["undeliverable", "deliverable"] }], sql: ["BLOCKED", null] },
  { name: "B: risky only is not an exclusion", candidates: [{ rank: 1, obs: ed(), mailbox: ["risky"] }], sql: ["AUTO_SELECTED", 1] },
  { name: "B: unknown only is not an exclusion", candidates: [{ rank: 1, obs: ed(), mailbox: ["unknown"] }], sql: ["AUTO_SELECTED", 1] },
  { name: "B: provider_error only is not an exclusion", candidates: [{ rank: 1, obs: ed(), mailbox: ["provider_error", "provider_error"] }], sql: ["AUTO_SELECTED", 1] },
  { name: "B: deliverable is not an exclusion", candidates: [{ rank: 1, obs: ed(), mailbox: ["deliverable"] }], sql: ["AUTO_SELECTED", 1] },
  { name: "B: same address on another contact of the workspace is excluded", candidates: [{ rank: 1, obs: ed(), sharedUndeliverable: true }, { rank: 2, obs: mm() }], sql: ["AUTO_SELECTED", 2] },
  { name: "B: same address proven undeliverable only in another workspace is NOT excluded", candidates: [{ rank: 1, obs: ed(), otherWorkspaceUndeliverable: true }], sql: ["AUTO_SELECTED", 1] },
  { name: "B: the contact's OLD address was undeliverable, its new one is evaluated independently", candidates: [{ rank: 1, obs: ed(), oldAddressUndeliverable: true }], sql: ["AUTO_SELECTED", 1] },
  { name: "B: chain exclusion of this contact with this address", candidates: [{ rank: 1, obs: ed(), chain: "same-address" }, { rank: 2, obs: mm() }], sql: ["AUTO_SELECTED", 2] },
  { name: "B: chain exclusion of an OLD address does not cover the new one", candidates: [{ rank: 1, obs: ed(), chain: "other-address" }], sql: ["AUTO_SELECTED", 1] },
  { name: "B: chain exclusion for ANOTHER opportunity does not apply", candidates: [{ rank: 1, obs: ed(), chain: "other-opportunity" }], sql: ["AUTO_SELECTED", 1] },
  { name: "B: every candidate excluded (undeliverable + chain) -> BLOCKED", candidates: [{ rank: 1, obs: ed(), mailbox: ["undeliverable"] }, { rank: 2, obs: mm(), chain: "same-address" }], sql: ["BLOCKED", null] },
  { name: "B: excluded winner + uncertain loser -> DEFERRED", candidates: [{ rank: 1, obs: ed(), sharedUndeliverable: true }, { rank: 2, obs: [] }], sql: ["DEFERRED", null] },
  { name: "B: undeliverable + historical exclusions combined", candidates: [{ rank: 1, obs: ed(), mailbox: ["undeliverable"], suppressed: true }, { rank: 2, obs: mm(), dnc: true }, { rank: 3, obs: ed(), outreach: "prior" }], sql: ["BLOCKED", null] },
  { name: "B: inconsistent cross-workspace mailbox evidence fails closed", candidates: [{ rank: 1, obs: ed(), inconsistentEvidence: true }, { rank: 2, obs: mm() }], sql: ["DEFERRED", null] },
  // 20261211090000: no address = ineligible; a malformed address still fails closed
  { name: "email-less: only candidate -> BLOCKED", candidates: [{ rank: 1, email: null, obs: [] }], sql: ["BLOCKED", null] },
  { name: "email-less: beside a proven editor, the editor is selected", candidates: [{ rank: 1, email: null, obs: [] }, { rank: 2, obs: ed() }], sql: ["AUTO_SELECTED", 2] },
  { name: "email-less: beside an unproven candidate -> DEFERRED", candidates: [{ rank: 1, email: null, obs: [] }, { rank: 2, obs: [] }], sql: ["DEFERRED", null] },
  { name: "malformed address beside a proven editor fails closed", candidates: [{ rank: 1, email: "Not An Address", obs: [] }, { rank: 2, obs: ed() }], sql: ["DEFERRED", null] },
];
const randB = rng(20261203);
const pickB = <T,>(xs: readonly T[]): T => xs[Math.floor(randB() * xs.length)]!;
const MAILBOX: MailboxResult[] = ["undeliverable", "undeliverable", "risky", "unknown", "provider_error", "deliverable"];
const CHAINS: NonNullable<CandSpec["chain"]>[] = ["same-address", "other-address", "other-opportunity"];
function randomScenarioB(i: number): Scenario {
  const n = 1 + Math.floor(randB() * 4);
  const candidates: CandSpec[] = [];
  const ranks = [1, 2, 3, 4].sort(() => randB() - 0.5).slice(0, n);
  for (const rank of ranks) {
    const obsN = Math.floor(randB() * 3) + (randB() < 0.85 ? 1 : 0);
    const obs: ObsSpec[] = [];
    const role = pickB(ROLES);
    for (let k = 0; k < obsN; k += 1) obs.push({ role: randB() < 0.8 ? role : pickB(ROLES), ctx: pickB(CTXS), ageMs: pickB(AGES), url: pickB(URLS), kind: randB() < 0.7 ? "mailto" : "visible_email" });
    const mailbox = randB() < 0.35 ? Array.from({ length: 1 + Math.floor(randB() * 2) }, () => pickB(MAILBOX)) : undefined;
    candidates.push({ rank, obs, mailbox, suppressed: randB() < 0.05, dnc: randB() < 0.03, outreach: randB() < 0.04 ? "prior" : undefined,
      sharedUndeliverable: randB() < 0.08, otherWorkspaceUndeliverable: randB() < 0.08, oldAddressUndeliverable: randB() < 0.08, chain: randB() < 0.15 ? pickB(CHAINS) : undefined });
  }
  return { name: `randomB #${i}`, candidates, reverseOutput: randB() < 0.5 };
}

async function main() {
  const RANDOM = Number(process.env.PARITY_RANDOM ?? "220");
  for (const sc of fixed) await compare(sc);
  for (let i = 1; i <= RANDOM; i += 1) await compare(randomScenario(i));
  const historical = { ...stats };
  console.log(`BENCH-HISTORICAL total=${historical.total} identical=${historical.identical} declaredConservative=${historical.conservative} permissive=${historical.permissive} different=${historical.different}`);
  psql(`insert into backlink_opportunities values ('${OPP2}','${WS}','${DOM}',null,'https://fixture.test/other-article','Blog Article','editorial') on conflict do nothing;`);
  for (const sc of fixedB) {
    await compare(sc);
    const r = sqlEvaluate(`4f000000-0000-4000-8000-${hex(counter)}`);
    const expected = sc.sql[1] == null ? null : `3f000000-0000-4000-8000-${hex(counter * 100 + sc.sql[1])}`;
    if (r.outcome !== sc.sql[0] || r.selected !== expected) failures.push(`${sc.name}: SQL ${r.outcome}/${r.selected} expected ${sc.sql[0]}/${expected}`);
    else console.log(`NAMED-OK ${sc.name}: ${r.outcome} ${r.reasons.join(",")}`);
  }
  const RANDOM_B = Number(process.env.PARITY_RANDOM_B ?? "60");
  for (let i = 1; i <= RANDOM_B; i += 1) await compare(randomScenarioB(i));
  console.log(`BENCH total=${stats.total} identical=${stats.identical} declaredConservative=${stats.conservative} permissive=${stats.permissive} different=${stats.different}`);
  console.log(`OUTCOME-PAIRS ${JSON.stringify(stats.outcomes)}`);
  // the corpus must really exercise every outcome on BOTH sides (a bench that never selects proves nothing)
  for (const pair of ["AUTO_SELECTED/AUTO_SELECTED", "DEFERRED/DEFERRED", "BLOCKED/BLOCKED"]) assert.ok((stats.outcomes[pair] ?? 0) >= 5, `corpus too thin for ${pair}`);
  assert.ok(stats.total >= 250, "corpus must hold at least 250 scenarios");
  if (failures.length) { for (const f of failures.slice(0, 40)) console.error(`FAIL ${f}`); throw new Error(`${failures.length} divergence(s)`); }

  // ---- named acceptance matrix, asserted on the SQL side (and equal to TS by the bench above) ----
  const outcome = async (sc: Scenario) => { const { task } = build(sc); return sqlEvaluate(task); };
  const a = await outcome({ name: "m1", candidates: [{ rank: 1, obs: ed() }, { rank: 2, obs: edNoCtx() }] });
  assert.equal(a.outcome, "AUTO_SELECTED"); assert.equal(a.margin, 20);
  const b = await outcome({ name: "m2", candidates: [{ rank: 1, obs: ed() }, { rank: 2, obs: mm() }] });
  assert.deepEqual([b.outcome, b.reasons, b.margin], ["DEFERRED", ["GAP_BELOW_THRESHOLD"], 15]);
  const c = await outcome({ name: "m3", candidates: [{ rank: 1, obs: ed() }, { rank: 2, obs: ed() }] });
  assert.deepEqual([c.outcome, c.margin], ["DEFERRED", 0]);
  const d = await outcome({ name: "m4", candidates: [{ rank: 1, obs: mm() }] });
  assert.deepEqual([d.outcome, d.assessments?.[0]?.score], ["AUTO_SELECTED", 85]);
  const e = await outcome({ name: "m5", candidates: [{ rank: 1, obs: edNoCtx() }] });
  assert.deepEqual([e.outcome, e.reasons, e.assessments?.[0]?.score], ["DEFERRED", ["SCORE_BELOW_THRESHOLD"], 80]);
  console.log("PASS acceptance matrix asserted on PostgreSQL: 100/80 AUTO_SELECTED (margin 20), 100/85 DEFERRED (15), 100/100 DEFERRED (0), 85 exact AUTO_SELECTED, 80 DEFERRED");
  console.log(`PASS PostgreSQL/TypeScript parity on ${stats.total} scenarios (${fixed.length} named + ${RANDOM} seeded random), 0 permissive, 0 undeclared difference`);
}
main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
