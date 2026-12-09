import { createHash } from "node:crypto";
import { load } from "cheerio";
import { resolveBacklinkContacts, type ContactResolutionFetcher } from "./contactResolutionService";

/** Extracted data only. This is not a persisted or authenticated observation. */
export type ExtractedContactSelectionEvidence = {
  email: string;
  roleTitle: string | null;
  fullName: string | null;
  sourceUrl: string;
  evidenceKind: "mailto" | "visible_email";
  observedAt: string;
  extractorVersion: "contact-resolution-selection-v1";
  contentFingerprint: string;
  contextText: string | null;
};

/** Extract only a unique explicit Person relationship, never infer from page co-presence. */
function explicitProfessionalContext(html: string, email: string, role: string, origin: string): string | null {
  const $ = load(html);
  const matches: Array<{ email: string; jobTitle: string; organizationUrl: string; subjectUrl: string }> = [];
  for (const script of $("script[type=\"application/ld+json\"]").toArray().slice(0, 10)) {
    const raw = $(script).text(); if (raw.length > 50_000) continue;
    let parsed: unknown; try { parsed = JSON.parse(raw); } catch { continue; }
    const values = Array.isArray(parsed) ? parsed : [parsed];
    for (const item of values.slice(0, 50)) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const person = item as Record<string, unknown>;
      if (person["@type"] !== "Person" || person.email !== email || person.jobTitle !== role) continue;
      const org = person.worksFor;
      if (!org || typeof org !== "object" || Array.isArray(org)) continue;
      const organizationUrl = (org as Record<string, unknown>).url;
      const subjectUrl = person.knowsAbout;
      if (typeof organizationUrl !== "string" || typeof subjectUrl !== "string") continue;
      try {
        const orgUrl = new URL(organizationUrl); const subject = new URL(subjectUrl);
        if (orgUrl.origin !== origin || subject.protocol !== "https:" || subject.origin !== origin || subject.username || subject.password) continue;
        matches.push({ email, jobTitle: role, organizationUrl: orgUrl.origin, subjectUrl: subject.href });
      } catch { continue; }
    }
  }
  return matches.length === 1 ? JSON.stringify(matches[0]) : null;
}

export async function extractContactSelectionEvidence(input: {
  homepageUrl: string; domainHostname: string; fetchPage: ContactResolutionFetcher; observedAt: string;
}): Promise<ExtractedContactSelectionEvidence[]> {
  const pages = new Map<string, string>();
  const result = await resolveBacklinkContacts({
    homepageUrl: input.homepageUrl, domainHostname: input.domainHostname,
    fetchPage: async (url) => {
      const page = await input.fetchPage(url);
      try {
        const parsed = new URL(page.url);
        if (parsed.protocol === "https:" && parsed.hostname === input.domainHostname && !parsed.port && !parsed.username && !parsed.password && page.status === 200 && page.contentType?.toLowerCase().includes("text/html")) pages.set(page.url, page.body);
      } catch { /* No evidence can be attributed to a malformed URL. */ }
      return page;
    },
  });
  if (result.status !== "resolved") return [];
  const observations: ExtractedContactSelectionEvidence[] = [];
  for (const candidate of result.candidates) {
    if (!candidate.email) continue;
    for (const evidence of candidate.evidence) {
      if ((evidence.kind !== "mailto" && evidence.kind !== "visible_email") || evidence.value !== candidate.email) continue;
      const html = pages.get(evidence.sourceUrl);
      if (html == null) continue;
      // Cross-page resolver enrichment does not expose which page carried the role.
      // Attribute role only when exactly one page was inspected.
      const singlePage = result.inspectedUrls.length === 1 && result.inspectedUrls[0] === evidence.sourceUrl;
      observations.push({ email: candidate.email, roleTitle: singlePage ? candidate.roleTitle ?? null : null, fullName: singlePage ? candidate.fullName ?? null : null,
        sourceUrl: evidence.sourceUrl, evidenceKind: evidence.kind, observedAt: input.observedAt,
        extractorVersion: "contact-resolution-selection-v1", contextText: singlePage && candidate.roleTitle ? explicitProfessionalContext(html, candidate.email, candidate.roleTitle, new URL(input.homepageUrl).origin) : null, contentFingerprint: createHash("sha256").update(html).digest("hex") });
    }
  }
  return observations.sort((a, b) => a.email.localeCompare(b.email) || a.sourceUrl.localeCompare(b.sourceUrl) || a.evidenceKind.localeCompare(b.evidenceKind));
}
