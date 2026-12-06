import { createHash } from "node:crypto";
import { AUTO_CONTACT_POLICY, CONTACT_OBSERVATION_CONTRACT, evaluateAutoContactSelection, makeContactObservation } from "./autoContactSelection";

/** Repository data is untrusted until a database-backed adapter enforces its own authority. */
export type CanonicalSelectionSnapshot = {
  workspaceId: string;
  domainId: string;
  opportunityId: string;
  sourceTaskId: string;
  candidates: readonly {
    id: string;
    workspaceId: string;
    domainId: string;
    email: string | null;
    contactStatus: string;
    archivedAt: string | null;
    doNotContactAt: string | null;
    observations: readonly { id: string; fingerprint: string; collectedAt: string }[];
  }[];
};
export type SnapshotReader = {
  /** Must eventually read candidate membership and all facts in one consistent DB snapshot. */
  load: (workspaceId: string, sourceTaskId: string) => Promise<CanonicalSelectionSnapshot | null>;
};

/** This snapshot hash is diagnostic only: SQL must independently rederive it under locks. */
export function fingerprintSelectionSnapshot(snapshot: CanonicalSelectionSnapshot): string {
  const candidates = snapshot.candidates.map((candidate) => ({
    ...candidate,
    observations: [...candidate.observations].sort((a, b) => a.id.localeCompare(b.id)),
  })).sort((a, b) => a.id.localeCompare(b.id));
  const payload = ["contact-selection-snapshot-v1", snapshot.workspaceId, snapshot.domainId,
    snapshot.opportunityId, snapshot.sourceTaskId, candidates.map((candidate) => [
      candidate.id, candidate.workspaceId, candidate.domainId, candidate.email,
      candidate.contactStatus, candidate.archivedAt, candidate.doNotContactAt,
      candidate.observations.map((observation) => [observation.id, observation.fingerprint, observation.collectedAt]),
    ])];
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

/**
 * R2.3 staging boundary: the current observation schema only proves an asserted
 * email observation, not editorial role or professional relevance. No score is
 * computed and no selection is returned until a trusted reader and those facts
 * are implemented. This function performs no writes and is not wired to a worker.
 */
export async function inspectSelectionReadiness(reader: SnapshotReader, input: {
  workspaceId: string; sourceTaskId: string;
}): Promise<{ outcome: "DEFERRED"; policyVersion: typeof AUTO_CONTACT_POLICY; reason: string; snapshotFingerprint: string | null }> {
  let snapshot: CanonicalSelectionSnapshot | null;
  try { snapshot = await reader.load(input.workspaceId, input.sourceTaskId); }
  catch { return { outcome: "DEFERRED", policyVersion: AUTO_CONTACT_POLICY, reason: "CANONICAL_READ_FAILED", snapshotFingerprint: null }; }
  if (snapshot == null || snapshot.workspaceId !== input.workspaceId || snapshot.sourceTaskId !== input.sourceTaskId ||
      snapshot.candidates.some((c) => c.workspaceId !== input.workspaceId || c.domainId !== snapshot.domainId) ||
      new Set(snapshot.candidates.map((c) => c.id)).size !== snapshot.candidates.length) {
    return { outcome: "DEFERRED", policyVersion: AUTO_CONTACT_POLICY, reason: "SNAPSHOT_SCOPE_INVALID", snapshotFingerprint: null };
  }
  return { outcome: "DEFERRED", policyVersion: AUTO_CONTACT_POLICY, reason: "EDITORIAL_AND_CANONICAL_EVIDENCE_UNAVAILABLE", snapshotFingerprint: fingerprintSelectionSnapshot(snapshot) };
}

/** Persisted data presented by a future privileged reader, not by an API caller. */
export type PersistedEditorialEvidence = {
  id: string; workspaceId: string; domainId: string; opportunityId: string; contactId: string;
  sourceTaskId: string; sourceUrl: string; kind: string; email: string; observedAt: string;
  roleTitle: string; context: string; extractorVersion: string; contentFingerprint: string; fingerprint: string;
};

/** A snapshot supplied by a reader; its authority and transactional consistency are not established here. */
export type CompleteSelectionEvidence = {
  workspaceId: string; domainId: string; opportunityId: string; sourceTaskId: string;
  hostname: string; targetUrl: string; now: string; sourceCandidateIds: readonly string[];
  candidates: readonly {
    id: string; email: string | null; status: string; archivedAt: string | null; doNotContactAt: string | null;
    suppressed: boolean | null; priorSolicitation: boolean | null; duplicate: boolean | null;
    /** ALT-01-B canonical exclusions: an address proven undeliverable in the workspace; this contact+address rejected in the chain. */
    mailboxUndeliverable: boolean | null; chainExcluded: boolean | null;
    observations: readonly PersistedEditorialEvidence[];
  }[];
};

/** Uses the R1 selector. The caller must supply an independently authenticated, complete snapshot. */
export function evaluatePersistedCandidates(input: CompleteSelectionEvidence) {
  const deferred = (reason: string) => ({ outcome: "DEFERRED" as const, selectedContactId: null, policyVersion: AUTO_CONTACT_POLICY, reasonCodes: [reason], fingerprint: null as string | null });
  const ids = [...input.sourceCandidateIds].sort();
  const candidates = [...input.candidates].sort((a, b) => a.id.localeCompare(b.id));
  if (new Set(ids).size !== ids.length || ids.length !== candidates.length || candidates.some((c, i) => c.id !== ids[i])) return deferred("CANDIDATE_SET_INCOMPLETE");
  if (candidates.some((c) => c.suppressed == null || c.priorSolicitation == null || c.duplicate == null || c.mailboxUndeliverable == null || c.chainExcluded == null)) return deferred("CANONICAL_EXCLUSIONS_UNAVAILABLE");
  const selectorCandidates = candidates.map((c) => {
    let relevance = false;
    let editorial = false;
    const valid = c.observations.every((o) => {
      try {
        const url = new URL(o.sourceUrl); const context: unknown = JSON.parse(o.context);
        if (typeof context !== "object" || context == null || Array.isArray(context)) return false;
        const fact = context as Record<string, unknown>;
        const scope = o.workspaceId === input.workspaceId && o.domainId === input.domainId && o.opportunityId === input.opportunityId && o.sourceTaskId === input.sourceTaskId && o.contactId === c.id && o.email === c.email;
        const proven = scope && url.protocol === "https:" && url.hostname === input.hostname && !url.port && !url.username && !url.password && o.extractorVersion === "contact-resolution-selection-v1" && (o.kind === "mailto" || o.kind === "visible_email") && /^[a-f0-9]{64}$/.test(o.contentFingerprint) && /^[a-f0-9]{64}$/.test(o.fingerprint) && fact.email === o.email && fact.jobTitle === o.roleTitle;
        if (!proven) return false;
        const role = /^(editor|editorial director|editor in chief)$/i.test(o.roleTitle.trim());
        editorial ||= role;
        // Require explicit employer and subject relationships in the observed person context.
        relevance ||= (role || /^marketing manager$/i.test(o.roleTitle.trim())) && fact.organizationUrl === `https://${input.hostname}` && fact.subjectUrl === input.targetUrl;
        return true;
      } catch { return false; }
    });
    const consistent = new Set(c.observations.map((o) => o.roleTitle.trim().toLowerCase())).size <= 1;
    if (!consistent) { relevance = false; editorial = false; }
    const observations = valid && consistent ? c.observations.map((o) => makeContactObservation({ version: CONTACT_OBSERVATION_CONTRACT, workspaceId: o.workspaceId, domainId: o.domainId, opportunityId: o.opportunityId, contactId: o.contactId, sourceTaskId: o.sourceTaskId, producer: "persisted-snapshot", observedAt: o.observedAt, evidence: { kind: o.kind === "mailto" ? "mailto" : "visible_email", value: o.email, sourceUrl: o.sourceUrl, confidence: "strong" } })) : [];
    return { id: c.id, workspaceId: input.workspaceId, domainId: input.domainId, opportunityId: input.opportunityId, sourceTaskId: input.sourceTaskId, exists: true,
      archived: c.archivedAt != null || c.status === "archived", doNotContact: c.doNotContactAt != null || c.status === "do_not_contact", suppressed: c.suppressed! || c.mailboxUndeliverable! || c.chainExcluded!, priorSolicitation: c.priorSolicitation!, duplicate: c.duplicate!, email: c.email,
      genericMailbox: c.email == null || /^(info|contact|hello|support)@/i.test(c.email), relevanceProven: relevance, editorialRoleProven: editorial,
      companyDomainCoherent: c.email?.split("@")[1] === input.hostname, observations };
  });
  const trustedFingerprints = new Set(selectorCandidates.flatMap((c) => c.observations.map((o) => o.fingerprint)));
  const result = evaluateAutoContactSelection({ workspaceId: input.workspaceId, domainId: input.domainId, opportunityId: input.opportunityId, sourceTaskId: input.sourceTaskId,
    officialHostname: input.hostname, now: input.now, candidates: selectorCandidates, isTrustedObservation: (observation) => trustedFingerprints.has(observation.fingerprint) });
  // Do not let R1's 85-point threshold select an editor without demonstrated relevance.
  if (result.outcome === "AUTO_SELECTED" && !selectorCandidates.find((c) => c.id === result.selectedContactId)?.relevanceProven) return deferred("OPPORTUNITY_RELEVANCE_UNPROVEN");
  const fingerprint = createHash("sha256").update(JSON.stringify([AUTO_CONTACT_POLICY,input.workspaceId,input.domainId,input.opportunityId,input.sourceTaskId,input.hostname,input.targetUrl,
    candidates.map((c) => [c.id,c.email,c.status,c.archivedAt,c.doNotContactAt,c.suppressed,c.priorSolicitation,c.duplicate,c.mailboxUndeliverable,c.chainExcluded,[...c.observations].sort((a,b) => a.id.localeCompare(b.id)).map((o) => [o.id,o.fingerprint,o.contentFingerprint,o.observedAt,o.roleTitle,o.context,o.sourceUrl])])])).digest("hex");
  return { outcome: result.outcome, selectedContactId: result.selectedContactId, policyVersion: AUTO_CONTACT_POLICY, reasonCodes: [...result.reasons], fingerprint, assessments: result.assessments };
}
