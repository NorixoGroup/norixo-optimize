import { createHash } from "node:crypto";
import { load } from "cheerio";
import { resolveBacklinkContacts, type ContactResolutionCandidate, type ContactResolutionFetcher } from "./contactResolutionService";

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

/* ------------------------------------------------------------------------------------------------------------------
 * Production drafts. One draft = one candidate address seen on one official page AND a schema.org Person published ON
 * THAT SAME PAGE carrying that exact address and the role the resolver retained (null when pages disagree).
 * Organisation and subject URLs are copied only when the page publishes them: nothing is inferred or completed.
 * ---------------------------------------------------------------------------------------------------------------- */

export type ContactSelectionPage = { url: string; body: string; observedAt: string };
export type ContactSelectionObservationDraft = {
  email: string; roleTitle: string; contextText: string; sourceUrl: string; evidenceKind: "mailto" | "visible_email";
  observedAt: string; contentFingerprint: string;
};

const text = (value: unknown): string | null => (typeof value === "string" ? value.replace(/\s+/g, " ").trim() : null);

function personRecords(html: string): Record<string, unknown>[] {
  const $ = load(html);
  const people: Record<string, unknown>[] = [];
  for (const script of $("script[type=\"application/ld+json\"]").toArray().slice(0, 10)) {
    const raw = $(script).text(); if (raw.length === 0 || raw.length > 50_000) continue;
    let parsed: unknown; try { parsed = JSON.parse(raw); } catch { continue; }
    const graph = parsed != null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>)["@graph"] : null;
    for (const item of (Array.isArray(parsed) ? parsed : Array.isArray(graph) ? graph : [parsed]).slice(0, 50)) {
      if (item == null || typeof item !== "object" || Array.isArray(item)) continue;
      const type = (item as Record<string, unknown>)["@type"];
      if (type === "Person" || (Array.isArray(type) && type.includes("Person"))) people.push(item as Record<string, unknown>);
    }
  }
  return people;
}

/** A declared employer that cannot be verified as the official site root (other URL, name only, reference) contradicts the relationship. */
function statesAnotherEmployer(person: Record<string, unknown>, origin: string): boolean {
  return [person.worksFor].flat().some((organization) => {
    if (organization == null) return false;
    const url = typeof organization === "object" ? (organization as Record<string, unknown>).url : null;
    if (typeof url !== "string") return true;
    try { const org = new URL(url); return org.origin !== origin || org.pathname !== "/" || org.search !== ""; } catch { return true; }
  });
}

/** The published relevance relationship, only if every matching Person that states one states the same one. */
function relevanceRelationship(matches: readonly Record<string, unknown>[], origin: string): { organizationUrl: string; subjectUrl: string } | null {
  const found = new Map<string, { organizationUrl: string; subjectUrl: string }>();
  for (const person of matches) {
    const organization = person.worksFor, subject = person.knowsAbout;
    if (organization == null || typeof organization !== "object" || Array.isArray(organization) || typeof subject !== "string") continue;
    const organizationUrl = (organization as Record<string, unknown>).url;
    if (typeof organizationUrl !== "string") continue;
    try {
      const org = new URL(organizationUrl), page = new URL(subject);
      if (org.origin !== origin || page.origin !== origin || page.username || page.password) continue;
      const value = { organizationUrl: org.origin, subjectUrl: page.href };
      found.set(JSON.stringify(value), value);
    } catch { continue; }
  }
  return found.size === 1 ? [...found.values()][0]! : null;
}

export function buildContactSelectionObservationDrafts(input: {
  domainHostname: string; pages: readonly ContactSelectionPage[]; candidates: readonly ContactResolutionCandidate[];
}): ContactSelectionObservationDraft[] {
  const origin = `https://${input.domainHostname}`;
  const pages = new Map(input.pages.map((page) => [page.url, page]));
  const drafts = new Map<string, ContactSelectionObservationDraft>();
  const published = input.pages.flatMap((page) => personRecords(page.body));
  for (const candidate of input.candidates) {
    const email = candidate.email?.trim().toLowerCase();
    const roleTitle = text(candidate.roleTitle);
    if (!email || !roleTitle || roleTitle.length > 200) continue;
    // a contradiction published on ANY inspected page withholds the relationship from every page
    const declared = published.filter((person) => text(person.email)?.toLowerCase() === email);
    const contradicted = declared.some((person) => statesAnotherEmployer(person, origin) || (person.jobTitle != null && text(person.jobTitle) !== roleTitle))
      // two different subjects anywhere are as ambiguous as two on one page
      || relevanceRelationship(declared, origin) == null;
    // "mailto" sorts first: one observation per address and page, whatever the number of occurrences
    for (const evidence of [...candidate.evidence].sort((a, b) => a.kind.localeCompare(b.kind))) {
      if (evidence.kind !== "mailto" && evidence.kind !== "visible_email") continue;
      const key = `${email}\n${evidence.sourceUrl}`;
      const page = pages.get(evidence.sourceUrl);
      if (drafts.has(key) || page == null || evidence.value !== email) continue;
      if (!(page.url === origin || ["/", "?", "#"].some((mark) => page.url.startsWith(origin + mark)))) continue;
      const matches = personRecords(page.body).filter((person) => text(person.email)?.toLowerCase() === email && text(person.jobTitle) === roleTitle);
      if (matches.length === 0) continue;
      const contextText = JSON.stringify({ email, jobTitle: roleTitle, ...((contradicted ? null : relevanceRelationship(matches, origin)) ?? {}) });
      if (contextText.length > 2000) continue;
      drafts.set(key, { email, roleTitle, contextText, sourceUrl: page.url, evidenceKind: evidence.kind, observedAt: page.observedAt, contentFingerprint: createHash("sha256").update(page.body).digest("hex") });
    }
  }
  return [...drafts.values()];
}
