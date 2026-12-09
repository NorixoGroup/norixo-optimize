import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { extractContactSelectionEvidence } from "../lib/backlinks/services/contactSelectionEvidenceExtraction";
import { evaluatePersistedCandidates, type PersistedEditorialEvidence } from "../lib/backlinks/services/autoContactSelectionAdapter";

const socket = process.env.TEST_PG_SOCKET;
if (!socket?.startsWith("/private/tmp/norixo-observation-test.") || process.env.TEST_PG_PORT !== "55432") throw new Error("DISPOSABLE_DATABASE_REQUIRED");
const psql = "/usr/local/opt/postgresql@16/bin/psql";
const query = (sql: string, user = "norixo_contact_observation_producer") => execFileSync(psql, ["-X", "-A", "-t", "-q", "-v", "ON_ERROR_STOP=1", "-h", socket, "-p", "55432", "-U", user, "-d", "postgres", "-c", sql], { encoding: "utf8" }).trim();
const literal = (s: string) => `'${s.replaceAll("'", "''")}'`;
async function main() {
  const origin = "https://example.test/";
  const html = `<html><body><a href="mailto:editor@example.test">Editorial contact</a><script type="application/ld+json">{"@type":"Person","name":"Editorial Person","email":"editor@example.test","jobTitle":"Editor","worksFor":{"@type":"Organization","url":"https://example.test/"},"knowsAbout":"https://example.test/article"}</script></body></html>`;
  const observedAt = query("select clock_timestamp()", process.env.USER);
  const extracted = await extractContactSelectionEvidence({ homepageUrl: origin, domainHostname: "example.test", observedAt, fetchPage: async (url) => ({ url, status: 200, contentType: "text/html", body: html }) });
  assert.equal(extracted.length, 1);
  const e = extracted[0]!;
  assert.equal(e.roleTitle, "Editor"); assert.ok(e.contextText);
  const sql = `select public.record_backlink_contact_observation_context('00000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000001','30000000-0000-4000-8000-000000000001','40000000-0000-4000-8000-000000000001',${literal(e.sourceUrl)},${literal(e.evidenceKind)},${literal(e.email)},${literal(e.observedAt)},${literal(e.roleTitle!)},${literal(e.contextText!)},${literal(e.extractorVersion)},${literal(e.contentFingerprint)});`;
  const id = query(sql); assert.equal(query(sql), id);
  const row = JSON.parse(query(`select public.read_backlink_contact_observation_context('00000000-0000-4000-8000-000000000001',${literal(id)});`)) as PersistedEditorialEvidence;
  const input = { workspaceId: row.workspaceId, domainId: row.domainId, opportunityId: row.opportunityId, sourceTaskId: row.sourceTaskId, hostname: "example.test", targetUrl: origin, now: query("select clock_timestamp()", process.env.USER), sourceCandidateIds: [row.contactId], candidates: [{ id: row.contactId, email: e.email, status: "unverified", archivedAt: null, doNotContactAt: null, suppressed: null, priorSolicitation: null, duplicate: null, mailboxUndeliverable: null, chainExcluded: null, observations: [row] }] };
  const result = evaluatePersistedCandidates(input);
  assert.equal(result.outcome, "DEFERRED"); assert.equal(result.reasonCodes[0], "CANONICAL_EXCLUSIONS_UNAVAILABLE");
  assert.equal(evaluatePersistedCandidates({ ...input, sourceCandidateIds: [row.contactId, "missing"] }).reasonCodes[0], "CANDIDATE_SET_INCOMPLETE");
  assert.throws(() => query(sql, "authenticated"));
  assert.throws(() => query(sql.replace("30000000-0000-4000-8000-000000000001", "30000000-0000-4000-8000-000000000002")));
  console.log(`PASS extraction → PostgreSQL persist/replay/read → DEFERRED evidence=${id} reason=${result.reasonCodes[0]}`);
  console.log("PASS unauthorized and mismatched scope fixtures; missing canonical evidence fails closed");
}
void main();
