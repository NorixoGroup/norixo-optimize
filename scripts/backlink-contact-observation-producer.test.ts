/* eslint-disable @typescript-eslint/no-explicit-any -- test doubles */
import assert from "node:assert/strict";
import { createBacklinkAutonomyCronHandler } from "../app/api/internal/cron/backlinks/autonomy/route";
import { readContactObservationPostgresConfig } from "../lib/automation/backlink-auto-contact-postgres";
import { emptyAutoContactSelectionCounters, runAutoContactSelectionStep } from "../lib/automation/backlink-auto-contact-selection-service";
import { runBacklinkAutonomyScheduler } from "../lib/automation/backlink-autonomy-scheduler";
import { readBacklinkContactEvidenceRefreshIds } from "../lib/automation/backlink-contact-evidence-refresh-config";
import { createContactObservationRecorderFromEnv } from "../lib/automation/backlink-contact-observation-producer";
import { buildContactSelectionObservationDrafts } from "../lib/backlinks/services/contactSelectionEvidenceExtraction";

const AT = "2026-12-11T10:00:00.000Z";
const URL_OK = "postgresql://norixo_contact_observation_producer.ref:fixture-only@db.example.test:5432/postgres?sslmode=verify-full";
const pass = (label: string) => console.log(`PASS ${label}`);

function drafts() {
  const email = "jane@site.test", page = "https://site.test/team";
  const person = { "@type": "Person", email, jobTitle: "Editor", worksFor: { url: "https://site.test/" }, knowsAbout: "https://site.test/article" };
  const build = (people: object[], over: { pageUrl?: string; role?: string | null } = {}) => buildContactSelectionObservationDrafts({
    domainHostname: "site.test",
    pages: [{ url: over.pageUrl ?? page, body: `<html>${people.map((p) => `<script type="application/ld+json">${JSON.stringify(p)}</script>`).join("")}<a href="mailto:${email}">m</a></html>`, observedAt: AT }],
    candidates: [{ email, contactFormUrl: null, linkedinUrl: null, fullName: "Jane", roleTitle: over.role === undefined ? "Editor" : over.role,
      evidence: [{ kind: "mailto", value: email, sourceUrl: over.pageUrl ?? page, confidence: "strong" }] }],
  });
  const [draft] = build([person]);
  assert.deepEqual(JSON.parse(draft!.contextText), { email, jobTitle: "Editor", organizationUrl: "https://site.test", subjectUrl: "https://site.test/article" });
  assert.equal(draft!.sourceUrl, page); assert.match(draft!.contentFingerprint, /^[0-9a-f]{64}$/);
  assert.equal(build([]).length, 0, "no structured person");
  assert.equal(build([person], { role: null }).length, 0, "pages disagreed on the role");
  assert.equal(build([{ ...person, email: "other@site.test" }]).length, 0, "role of another person");
  assert.equal(build([{ ...person, jobTitle: "Intern" }]).length, 0, "role not published with this address");
  assert.equal(build([person], { pageUrl: "https://elsewhere.test/team" }).length, 0, "foreign page");
  assert.equal(build([person], { pageUrl: "https://site.test.evil.test/team" }).length, 0, "look-alike host");
  for (const incomplete of [{ ...person, worksFor: undefined }, { ...person, knowsAbout: "https://elsewhere.test/a" }]) {
    assert.deepEqual(JSON.parse(build([incomplete])[0]!.contextText), { email, jobTitle: "Editor" }, "relevance is never completed");
  }
  for (const url of ["https://other-company.test", "https://site.test/clients/other"]) {
    assert.deepEqual(JSON.parse(build([person, { ...person, worksFor: { url } }])[0]!.contextText), { email, jobTitle: "Editor" }, "a contradictory employer withholds relevance");
  }
  const role = { email, jobTitle: "Editor" };
  for (const other of [{ ...person, worksFor: { name: "Other Company" } }, { ...person, worksFor: "Other Company" }, { ...person, jobTitle: "Intern" }, { ...person, knowsAbout: "https://site.test/other" }]) {
    assert.deepEqual(build([person, other]).map((d) => JSON.parse(d.contextText)), [role], JSON.stringify(other));
  }
  assert.deepEqual(JSON.parse(build([person, { ...person }])[0]!.contextText).subjectUrl, "https://site.test/article", "identical declarations stay accepted");
  pass("observations come only from the official page that publishes address and role together; nothing is completed");
}

async function configuration() {
  assert.equal(createContactObservationRecorderFromEnv({}), undefined);
  assert.equal(readContactObservationPostgresConfig({ BACKLINK_CONTACT_OBSERVATION_DATABASE_URL: URL_OK }).status, "enabled");
  const unusable = createContactObservationRecorderFromEnv({ BACKLINK_CONTACT_OBSERVATION_DATABASE_URL: "postgresql://postgres:x@h/postgres" })!;
  assert.deepEqual(await unusable({ workspaceId: "w", domainId: "d", opportunityId: "o", taskId: "t", observations: [{} as never] }),
    { recorded: 0, failed: 1, errorCodes: { PRODUCER_LOGIN_FORBIDDEN: 1 } });
  const id = "00000000-0000-4000-8000-000000000009";
  assert.deepEqual([...readBacklinkContactEvidenceRefreshIds({})], []);
  assert.deepEqual([...readBacklinkContactEvidenceRefreshIds({ BACKLINK_CONTACT_EVIDENCE_REFRESH_APPLICATION_IDS: ` ${id.toUpperCase()}, all, *` })], [id]);
  pass("no URL leaves resolution unchanged; an unusable URL is reported; the refresh list is empty by default");
}

async function refresh() {
  const promotion = { workspaceId: "w", applicationId: "app", runId: "r", promotionTaskId: "p", promotionTaskKind: "backlinks.promotion.preview", promotionTaskStatus: "completed", domainId: "d", opportunityId: "o", actorUserId: "a", applied: true };
  const runs = new Map<string, { id: string; status: string }>([["backlinks-autonomy:promotion:app:paid-mailbox:blocked", { id: "run-1", status: "completed" }]]);
  const tasks: string[] = [];
  let requested = false, paid = false;
  const deps: any = {
    runtimeConfig: () => ({ autonomyEnabled: true, paidMailboxVerificationAuthorized: paid }),
    listWorkspaceControls: async () => [{ workspaceId: "w", backlinksEnabled: true, backlinkAutonomyEnabled: true, disabledReason: null, paidMailboxVerificationAuthorized: false }],
    listAppliedPromotions: async () => [promotion],
    getDomain: async () => ({ id: "d", workspaceId: "w", hostname: "site.example.org" }), getOpportunity: async () => ({ id: "o", workspaceId: "w", domainId: "d" }),
    createOrGetRun: async (input: any) => {
      const found = runs.get(input.idempotencyKey); if (found) return { kind: "existing", run: found };
      const run = { id: `run-${runs.size + 1}`, status: "queued" }; runs.set(input.idempotencyKey, run); return { kind: "created", run };
    },
    createOrGetTask: async (input: any) => { tasks.push(input.runId); return { kind: "created", task: { id: "task" } }; },
    isEvidenceRefreshRequested: () => requested,
  };
  const tick = () => runBacklinkAutonomyScheduler(deps, { mode: "apply", scheduledAt: AT });
  assert.deepEqual((await tick()).skipped, ["AUTONOMY_RUN_ALREADY_TERMINAL:app"]); assert.deepEqual([tasks.length, runs.size], [0, 1], "a finished resolution stays finished");
  requested = true;
  await tick(); assert.deepEqual([tasks, runs.size], [["run-2"], 2]);
  assert.ok(runs.has("backlinks-autonomy:promotion:app:evidence-refresh:v1"));
  runs.get("backlinks-autonomy:promotion:app:evidence-refresh:v1")!.status = "completed";
  await tick(); assert.deepEqual([tasks.length, runs.size], [1, 2], "the refresh happens exactly once");
  paid = true; await tick(); runs.get("backlinks-autonomy:promotion:app:paid-mailbox:authorized")!.status = "completed";
  await tick(); assert.equal([...runs.keys()].filter((key) => key.includes("evidence-refresh")).length, 1, "an authorization change never opens a second refresh");
  pass("a finished resolution runs once more only when the owner names its promotion, whatever the mailbox authorization");
}

async function supervision() {
  const warnings: unknown[] = [];
  const original = console.warn;
  const warned = async (reasonCodes: string[]) => {
    const counters = emptyAutoContactSelectionCounters();
    await runAutoContactSelectionStep({
      listCandidates: async () => [{ sourceResolutionTaskId: "00000000-0000-4000-8000-000000000001", sourceAutonomyRunId: "r" }],
      evaluate: async () => ({ outcome: "DEFERRED", snapshotDigest: null }),
      record: async () => ({ decisionId: null, disposition: "NOT_SELECTED", outcome: "DEFERRED", snapshotDigest: null, reasonCodes }),
      recordAttempt: async () => ({ state: "retry_scheduled", nextAttemptAt: AT, attemptCount: 1, effectiveDecisionKind: null, effectiveDecisionId: null }),
    }, { control: { workspaceId: "w", backlinksEnabled: true, disabledReason: null, backlinkAutonomyEnabled: true } as never, counters });
    const zero = { workspaces: { truncated: false, failed: 0 }, resume: { errors: 0 }, continuation: { workspacesFailed: 0, preTokenErrors: 0, reportErrors: 0, tokenAnomalies: 0, circuitBreakerTrips: 0 } };
    warnings.length = 0;
    const handler = createBacklinkAutonomyCronHandler({
      cronSecret: () => "s", runtimeConfig: () => ({ autonomyEnabled: true }) as never, now: () => AT, createProductionDependencies: () => ({}) as never,
      runTick: (async () => ({ disposition: "completed", runsFailed: 0, runFailures: [], autoContact: { ...zero, selection: counters } })) as never,
    });
    const body = await (await handler(new Request("http://x", { headers: { authorization: "Bearer s" } }) as never)).json();
    return { technical: body.autoContact.selection.technicalDeferrals, warned: warnings.length };
  };
  console.warn = (...args: unknown[]) => { warnings.push(args); };
  try {
    assert.deepEqual(await warned(["UNCERTAIN_CANDIDATES"]), { technical: { total: 0, CANONICAL_READ_FAILED: 0, CANONICAL_SNAPSHOT_INVALID: 0 }, warned: 0 });
    assert.deepEqual(await warned(["CANONICAL_READ_FAILED"]), { technical: { total: 1, CANONICAL_READ_FAILED: 1, CANONICAL_SNAPSHOT_INVALID: 0 }, warned: 1 });
    assert.deepEqual(await warned(["CANONICAL_SNAPSHOT_INVALID"]), { technical: { total: 1, CANONICAL_READ_FAILED: 0, CANONICAL_SNAPSHOT_INVALID: 1 }, warned: 1 });
  } finally { console.warn = original; }
  pass("the cron JSON counts and warns technical deferrals only");
}

async function main() { drafts(); await configuration(); await refresh(); await supervision(); }
main().catch((error) => { console.error(error); process.exit(1); });
