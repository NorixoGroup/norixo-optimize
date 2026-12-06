import assert from "node:assert/strict";
import { extractContactSelectionEvidence } from "../lib/backlinks/services/contactSelectionEvidenceExtraction";

async function main() {
  const url = "https://example.com/";
  const body = `<html><body><a href="mailto:editor@example.com">Contact the editor</a>
  <a href="mailto:info@example.com">General contact</a>
  <script type="application/ld+json">[{"@type":"Person","email":"editor@example.com","name":"Example Editor","jobTitle":"Editor"},{"@type":"Person","email":"other@example.com","name":"Other Person","jobTitle":"Marketing Manager"}]</script></body></html>`;
  const result = await extractContactSelectionEvidence({ homepageUrl: url, domainHostname: "example.com", observedAt: "2026-11-29T12:00:00Z", fetchPage: async (requested) => ({ url: requested, status: 200, contentType: "text/html", body }) });
  assert.equal(result.find((item) => item.email === "editor@example.com")?.roleTitle, "Editor");
  assert.equal(result.find((item) => item.email === "info@example.com")?.roleTitle, null);
  assert.equal(result.some((item) => item.email === "other@example.com"), false);
  assert.match(result[0]!.contentFingerprint, /^[0-9a-f]{64}$/);
  const absent = await extractContactSelectionEvidence({ homepageUrl: url, domainHostname: "example.com", observedAt: "2026-11-29T12:00:00Z", fetchPage: async (requested) => ({ url: requested, status: 200, contentType: "text/html", body: "<html><body>No contacts</body></html>" }) });
  assert.deepEqual(absent, []);
  console.log("contact selection evidence extraction: PASS");
}
void main();
