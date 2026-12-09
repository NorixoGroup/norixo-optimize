import { createHash } from "node:crypto";
import type { ContactResolutionEvidence } from "./contactResolutionService";

export const AUTO_CONTACT_POLICY = "auto-contact-selection-v1" as const;
export const CONTACT_OBSERVATION_CONTRACT = "contact-observation-v1" as const;
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/** An envelope only: caller-provided fields and the digest do not establish authority. */
export type ContactObservation = {
  version: typeof CONTACT_OBSERVATION_CONTRACT;
  workspaceId: string; domainId: string; opportunityId: string; contactId: string;
  sourceTaskId: string; producer: string; observedAt: string;
  evidence: ContactResolutionEvidence;
  fingerprint: string;
};
export type ObservationFacts = Omit<ContactObservation, "fingerprint">;

/** Fixed field order prevents object-key ordering from changing the digest. */
export function observationFingerprint(f: ObservationFacts): string {
  const e = f.evidence;
  return createHash("sha256").update(JSON.stringify([f.version, f.workspaceId, f.domainId,
    f.opportunityId, f.contactId, f.sourceTaskId, f.producer, f.observedAt,
    e.kind, e.value, e.sourceUrl, e.confidence])).digest("hex");
}
export function makeContactObservation(facts: ObservationFacts): ContactObservation {
  return { ...facts, evidence: { ...facts.evidence }, fingerprint: observationFingerprint(facts) };
}

export type SelectionCandidate = {
  id: string; workspaceId: string; domainId: string; opportunityId: string; sourceTaskId: string;
  exists: boolean; archived: boolean; doNotContact: boolean; suppressed: boolean;
  priorSolicitation: boolean; duplicate: boolean; email: string | null;
  genericMailbox: boolean;
  /** These facts must themselves be derived from verified observations by the future adapter. */
  relevanceProven: boolean; editorialRoleProven: boolean; companyDomainCoherent: boolean;
  observations: readonly ContactObservation[];
};
export type SelectionResult = {
  outcome: "AUTO_SELECTED" | "DEFERRED" | "BLOCKED";
  selectedContactId: string | null; policyVersion: typeof AUTO_CONTACT_POLICY;
  reasons: readonly string[];
  assessments: readonly { contactId: string; score: number | null; reasons: readonly string[] }[];
};
export type SelectionInput = {
  workspaceId: string; domainId: string; opportunityId: string; sourceTaskId: string;
  officialHostname: string; now: string; candidates: readonly SelectionCandidate[];
  /** This is an injected trust boundary, not established by the observation JSON or its hash. */
  isTrustedObservation: (observation: ContactObservation) => boolean;
};

function officialUrl(value: string, host: string): boolean {
  try {
    const u = new URL(value);
    return u.protocol === "https:" && !u.username && !u.password && !u.port &&
      u.hostname.toLowerCase() === host.toLowerCase();
  } catch { return false; }
}

export function evaluateAutoContactSelection(input: SelectionInput): SelectionResult {
  const now = Date.parse(input.now);
  const assessments: { contactId: string; score: number | null; reasons: string[] }[] = [];
  let uncertain = !Number.isFinite(now);
  const seen = new Set<string>();
  for (const c of input.candidates) {
    const reasons: string[] = [];
    if (seen.has(c.id)) { uncertain = true; reasons.push("DUPLICATE_CANDIDATE_ID"); }
    seen.add(c.id);
    if (c.workspaceId !== input.workspaceId || c.domainId !== input.domainId ||
      c.opportunityId !== input.opportunityId || c.sourceTaskId !== input.sourceTaskId) reasons.push("SCOPE_MISMATCH");
    if (!c.exists || c.archived || c.doNotContact || c.suppressed || c.priorSolicitation || c.duplicate) reasons.push("CONTACT_INELIGIBLE");
    if (reasons.length) { assessments.push({ contactId: c.id, score: null, reasons }); continue; }
    if (!Number.isFinite(now)) reasons.push("INVALID_CLOCK");
    if (!c.email || c.email !== c.email.trim().toLowerCase() || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(c.email)) reasons.push("EMAIL_MISSING_OR_INVALID");
    if (c.genericMailbox && !c.editorialRoleProven) reasons.push("GENERIC_ROLE_UNPROVEN");
    let valid = 0;
    let contradictory = false;
    for (const o of c.observations) {
      const { fingerprint, ...facts } = o;
      const when = Date.parse(o.observedAt);
      const scoped = o.version === CONTACT_OBSERVATION_CONTRACT && o.workspaceId === c.workspaceId &&
        o.domainId === c.domainId && o.opportunityId === c.opportunityId && o.contactId === c.id &&
        o.sourceTaskId === c.sourceTaskId && !!o.producer && fingerprint === observationFingerprint(facts);
      const matches = (o.evidence.kind === "mailto" || o.evidence.kind === "visible_email") && o.evidence.value === c.email;
      if (!scoped || !input.isTrustedObservation(o) || !officialUrl(o.evidence.sourceUrl, input.officialHostname) ||
          !Number.isFinite(when) || when > now || now - when > MAX_AGE_MS) { contradictory = true; continue; }
      if ((o.evidence.kind === "mailto" || o.evidence.kind === "visible_email") && !matches) { contradictory = true; continue; }
      if (matches) valid++;
    }
    if (contradictory) reasons.push("OBSERVATION_INVALID_OR_CONTRADICTORY");
    if (!valid) reasons.push("TRUSTED_CURRENT_EMAIL_EVIDENCE_MISSING");
    if (!c.companyDomainCoherent) reasons.push("COMPANY_DOMAIN_UNPROVEN");
    if (reasons.length) { uncertain = true; assessments.push({ contactId: c.id, score: null, reasons }); continue; }
    const score = (c.relevanceProven ? 20 : 0) + (c.editorialRoleProven ? 15 : 0) + 30 + 20 + 15;
    assessments.push({ contactId: c.id, score, reasons: ["SCORE_COMPUTED"] });
  }
  assessments.sort((a, b) => a.contactId.localeCompare(b.contactId));
  const ranked = assessments.filter((a): a is typeof a & { score: number } => a.score != null)
    .sort((a, b) => b.score - a.score);
  let outcome: SelectionResult["outcome"] = "DEFERRED";
  let selectedContactId: string | null = null;
  let reason = "INSUFFICIENT_EVIDENCE";
  if (input.candidates.length === 0 || (!ranked.length && !uncertain)) { outcome = "BLOCKED"; reason = "NO_ADMISSIBLE_CANDIDATE"; }
  else if (uncertain) reason = "UNCERTAIN_CANDIDATES";
  else if (ranked[0] && ranked[0].score < 85) reason = "SCORE_BELOW_THRESHOLD";
  else if (ranked.length > 1 && ranked[0]!.score - ranked[1]!.score < 20) reason = "GAP_BELOW_THRESHOLD";
  else if (ranked[0]) { outcome = "AUTO_SELECTED"; selectedContactId = ranked[0].contactId; reason = ranked.length === 1 ? "SINGLE_ADMISSIBLE_CANDIDATE" : "THRESHOLD_AND_GAP_MET"; }
  return { outcome, selectedContactId, policyVersion: AUTO_CONTACT_POLICY, reasons: [reason], assessments };
}
