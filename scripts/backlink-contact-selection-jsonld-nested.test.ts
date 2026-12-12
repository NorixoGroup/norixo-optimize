/**
 * CONTACT-EVIDENCE-JSONLD-NESTED-01 (reserve y1). Synthetic fixtures only: no network, no database, no provider.
 * Chain under test: JSON-LD pages -> buildContactSelectionObservationDrafts -> persisted-evidence shape -> evaluatePersistedCandidates.
 * The safety assertions check the canonical OUTCOME (AUTO_SELECTED / DEFERRED), not merely that a node was parsed.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { evaluatePersistedCandidates, type PersistedEditorialEvidence } from "../lib/backlinks/services/autoContactSelectionAdapter";
import { buildContactSelectionObservationDrafts } from "../lib/backlinks/services/contactSelectionEvidenceExtraction";

const HOST = "site.test", AT = "2026-12-12T10:00:00.000Z", EMAIL = "jane@site.test", PAGE = "https://site.test/team", TARGET = "https://site.test/article";
const WS = "00000000-0000-4000-8000-000000000001", DOM = "10000000-0000-4000-8000-000000000001", OPP = "20000000-0000-4000-8000-000000000001", TASK = "30000000-0000-4000-8000-000000000001", CONTACT = "40000000-0000-4000-8000-000000000001";
type Json = Record<string, unknown>;

const person = (over: Json = {}): Json => ({ "@type": "Person", email: EMAIL, jobTitle: "Editor", worksFor: { url: "https://site.test/" }, knowsAbout: TARGET, ...over });
const foreignEmployer = (over: Json = {}): Json => person({ worksFor: { url: "https://other-company.test" }, ...over });
const script = (value: unknown) => `<script type="application/ld+json">${typeof value === "string" ? value : JSON.stringify(value)}</script>`;
const page = (scripts: readonly unknown[], url = PAGE) => ({ url, body: `<html>${scripts.map(script).join("")}<a href="mailto:${EMAIL}">m</a></html>`, observedAt: AT });

function drafts(pages: ReturnType<typeof page>[]) {
  return buildContactSelectionObservationDrafts({ domainHostname: HOST, pages, candidates: [{ email: EMAIL, contactFormUrl: null, linkedinUrl: null, fullName: "Jane", roleTitle: "Editor",
    evidence: pages.map((p) => ({ kind: "mailto" as const, value: EMAIL, sourceUrl: p.url, confidence: "strong" as const })) }] });
}
/** Canonical decision for the single candidate; "NO_DRAFT" when the extractor produced no observation at all. */
function decide(scripts: readonly unknown[], extraPages: ReturnType<typeof page>[] = []): "AUTO_SELECTED" | "DEFERRED" | "BLOCKED" | "NO_DRAFT" {
  const built = drafts([page(scripts), ...extraPages]);
  if (built.length === 0) return "NO_DRAFT";
  const observations: PersistedEditorialEvidence[] = built.map((d, i) => ({ id: `50000000-0000-4000-8000-00000000000${i + 1}`, workspaceId: WS, domainId: DOM, opportunityId: OPP, contactId: CONTACT, sourceTaskId: TASK,
    sourceUrl: d.sourceUrl, kind: d.evidenceKind, email: d.email, observedAt: d.observedAt, roleTitle: d.roleTitle, context: d.contextText, extractorVersion: "contact-resolution-selection-v1",
    contentFingerprint: d.contentFingerprint, fingerprint: createHash("sha256").update(`${i}:${d.contentFingerprint}`).digest("hex") }));
  return evaluatePersistedCandidates({ workspaceId: WS, domainId: DOM, opportunityId: OPP, sourceTaskId: TASK, hostname: HOST, targetUrl: TARGET, now: "2026-12-12T11:00:00.000Z", sourceCandidateIds: [CONTACT],
    candidates: [{ id: CONTACT, email: EMAIL, status: "unverified", archivedAt: null, doNotContactAt: null, suppressed: false, priorSolicitation: false, duplicate: false, mailboxUndeliverable: false, chainExcluded: false, observations }] }).outcome;
}
const nest = (depth: number, leaf: unknown): unknown => { let value = leaf; for (let i = 0; i < depth; i += 1) value = { "@type": "Thing", about: value }; return value; };

const cases: Array<[string, () => void]> = [
  // L / baseline: legitimate evidence keeps its behaviour
  ["L1 complete declaration selects", () => assert.equal(decide([person()]), "AUTO_SELECTED")],
  ["L2 repeated identical declaration selects", () => assert.equal(decide([person(), person()]), "AUTO_SELECTED")],
  ["L3 root @graph declaration selects", () => assert.equal(decide([{ "@graph": [{ "@type": "WebSite" }, person()] }]), "AUTO_SELECTED")],
  // y1 core
  ["A ProfilePage.mainEntity Person with another employer", () => assert.equal(decide([person(), { "@type": "ProfilePage", mainEntity: foreignEmployer() }]), "DEFERRED")],
  ["A2 same, in the same script", () => assert.equal(decide([{ "@graph": [person(), { "@type": "ProfilePage", mainEntity: foreignEmployer() }] }]), "DEFERRED")],
  ["B Person several object levels deep", () => assert.equal(decide([person(), nest(6, foreignEmployer())]), "DEFERRED")],
  ["C Person inside a nested array", () => assert.equal(decide([person(), { "@type": "CollectionPage", hasPart: [{ n: 1 }, [[foreignEmployer()]]] }]), "DEFERRED")],
  ["D Person nested under an @graph member", () => assert.equal(decide([{ "@graph": [person(), { "@type": "WebPage", about: { author: foreignEmployer() } }] }]), "DEFERRED")],
  ["E positive proof plus nested contradiction, either order", () => {
    assert.equal(decide([person(), { "@type": "ProfilePage", mainEntity: foreignEmployer() }]), "DEFERRED");
    assert.equal(decide([{ "@type": "ProfilePage", mainEntity: foreignEmployer() }, person()]), "DEFERRED");
  }],
  ["H nested Person whose employer is a nested foreign Organization", () => assert.equal(decide([person(), { "@type": "ProfilePage", mainEntity: person({ worksFor: { "@type": "Organization", name: "Other", url: "https://other-company.test/" } }) }]), "DEFERRED")],
  ["I nested @id-only / name-only / string employer references", () => {
    for (const worksFor of [{ "@id": "https://site.test/#org" }, { name: "Other Company" }, "Other Company"])
      assert.equal(decide([person(), { "@type": "ProfilePage", mainEntity: person({ worksFor }) }]), "DEFERRED", JSON.stringify(worksFor));
  }],
  ["I2 nested Person with another role or another subject", () => {
    assert.equal(decide([person(), { "@type": "ProfilePage", mainEntity: person({ jobTitle: "Intern" }) }]), "DEFERRED");
    assert.equal(decide([person(), { "@type": "ProfilePage", mainEntity: person({ knowsAbout: "https://site.test/other" }) }]), "DEFERRED");
  }],
  ["A3 contradiction on another inspected page", () => assert.equal(decide([person()], [page([{ "@type": "ProfilePage", mainEntity: foreignEmployer() }], "https://site.test/about")]), "DEFERRED")],
  // F / G: other people must never be blamed on the evaluated contact
  ["F distinct nested people with other addresses and employers", () => assert.equal(decide([person(), { "@type": "ProfilePage", mainEntity: { ...foreignEmployer(), email: "bob@site.test", name: "Bob" } }, nest(3, { ...foreignEmployer(), email: "eve@other.test" })]), "AUTO_SELECTED")],
  ["G same name, different identity (other address)", () => assert.equal(decide([{ ...person(), name: "Jane Doe" }, { "@type": "ProfilePage", mainEntity: { ...foreignEmployer(), email: "jane.doe@elsewhere.test", name: "Jane Doe" } }]), "AUTO_SELECTED")],
  ["G2 same name, nested person without any address", () => assert.equal(decide([{ ...person(), name: "Jane Doe" }, { "@type": "ProfilePage", mainEntity: { "@type": "Person", name: "Jane Doe", worksFor: { url: "https://other-company.test" } } }]), "AUTO_SELECTED")],
  // consistency is not a contradiction
  ["N1 nested duplicate with the same relationship stays accepted", () => assert.equal(decide([person(), { "@type": "ProfilePage", mainEntity: person() }]), "AUTO_SELECTED")],
  ["N2 nested Person alone is NOT positive evidence", () => assert.equal(decide([{ "@type": "ProfilePage", mainEntity: person() }]), "NO_DRAFT")],
  ["N3 nested Person without any employer claim does not block (decision x1)", () => assert.equal(decide([person(), { "@type": "ProfilePage", mainEntity: { "@type": "Person", email: EMAIL } }]), "AUTO_SELECTED")],
  ["N4 type given as an array", () => assert.equal(decide([person(), { "@type": "ProfilePage", mainEntity: foreignEmployer({ "@type": ["Person", "Thing"] }) }]), "DEFERRED")],
  ["N5 address casing", () => assert.equal(decide([person(), { "@type": "ProfilePage", mainEntity: foreignEmployer({ email: "JANE@Site.Test" }) }]), "DEFERRED")],
  // M: no sufficient proof stays unselected
  ["M no structured person", () => assert.equal(decide([{ "@type": "WebSite" }]), "NO_DRAFT")],
  ["M2 relevance not published stays deferred", () => assert.equal(decide([person({ worksFor: undefined })]), "DEFERRED")],
  // J: invalid or incomplete structures
  ["J invalid JSON and scalar nodes are ignored, legitimate proof kept", () => assert.equal(decide([person(), "{not json", { a: null, b: 1, c: "x", d: [null, 2, [[]]] }]), "AUTO_SELECTED")],
  ["J2 nested contradiction survives a broken sibling script", () => assert.equal(decide(["{broken", person(), { "@type": "ProfilePage", mainEntity: foreignEmployer() }]), "DEFERRED")],
  // K: limits fail closed
  ["K1 depth limit: contradiction beyond the limit still blocks", () => assert.equal(decide([person(), nest(40, foreignEmployer())]), "DEFERRED")],
  ["K2 node limit: contradiction after a very wide object still blocks", () => assert.equal(decide([person(), { filler: Array.from({ length: 3000 }, (_, i) => ({ i })), late: foreignEmployer() }]), "DEFERRED")],
  ["K3 oversized script (>50 000 chars) cannot hide a contradiction", () => assert.equal(decide([person(), JSON.stringify({ pad: "x".repeat(60_000), late: foreignEmployer() })]), "DEFERRED")],
  ["K4 more than 10 JSON-LD scripts cannot hide a contradiction", () => assert.equal(decide([...Array.from({ length: 10 }, () => person()), { "@type": "ProfilePage", mainEntity: foreignEmployer() }]), "DEFERRED")],
  ["K5 within the limits a harmless deep structure still selects", () => assert.equal(decide([person(), nest(8, { "@type": "Thing", name: "ok" })]), "AUTO_SELECTED")],
  // N: order and repetition are irrelevant, results are deterministic
  ["O ordering and repetition are irrelevant", () => {
    const bad = { "@type": "ProfilePage", mainEntity: foreignEmployer() };
    for (const scripts of [[person(), bad], [bad, person()], [bad, bad, person(), person()], [person(), person(), bad]]) assert.equal(decide(scripts), "DEFERRED");
    for (const scripts of [[person(), person()], [person()]]) assert.equal(decide(scripts), "AUTO_SELECTED");
    assert.deepEqual(drafts([page([person(), bad])]), drafts([page([person(), bad])]));
  }],
];

let failed = 0;
for (const [name, run] of cases) {
  try { run(); console.log(`PASS ${name}`); } catch (error) { failed += 1; console.log(`FAIL ${name}: ${(error as Error).message.split("\n")[0]}`); }
}
console.log(`${cases.length - failed}/${cases.length} passed`);
if (failed > 0) process.exit(1);
