import { AUTO_CONTACT_POLICY } from "./autoContactSelection";
import { evaluatePersistedCandidates, type CompleteSelectionEvidence, type PersistedEditorialEvidence } from "./autoContactSelectionAdapter";

type RpcClient = { rpc(name: "read_backlink_contact_selection_snapshot", args: { p_workspace: string; p_task: string }): PromiseLike<{ data: unknown; error: unknown }> };
const uuid = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v);
const obj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v != null && !Array.isArray(v);
const stamp = (v: unknown): v is string => typeof v === "string" && Number.isFinite(Date.parse(v));
const nullableStamp = (v: unknown): boolean => v === null || stamp(v);
const reasons = new Set(["EMAIL_UNAVAILABLE_OR_INVALID", "ARCHIVED", "DO_NOT_CONTACT", "RECIPIENT_SUPPRESSED", "PRIOR_SOLICITATION", "PRIOR_ATTEMPT", "OUTREACH_DUPLICATE", "MAILBOX_UNDELIVERABLE", "EXCLUDED_IN_CHAIN"]);
const expectedSources = ["backlink_contacts", "backlink_opportunities", "backlink_domains", "backlink_email_suppressions", "backlink_outreach", "backlink_outreach_attempts", "backlink_contact_mailbox_verifications", "backlink_contact_exclusions"];

/** Internal server dependency: the client must authenticate as the dedicated snapshot login. */
export function createCanonicalContactSelectionReader(client: RpcClient) {
  return async (workspaceId: string, sourceTaskId: string) => {
    const defer = (reason: string) => ({ outcome: "DEFERRED" as const, selectedContactId: null, policyVersion: AUTO_CONTACT_POLICY, reasonCodes: [reason], fingerprint: null });
    if (!uuid(workspaceId) || !uuid(sourceTaskId)) return defer("INVALID_IDENTIFIERS");
    let raw: unknown;
    try { const r = await client.rpc("read_backlink_contact_selection_snapshot", { p_workspace: workspaceId, p_task: sourceTaskId }); if (r.error != null) return defer("CANONICAL_READ_FAILED"); raw = r.data; }
    catch { return defer("CANONICAL_READ_FAILED"); }
    if (!obj(raw) || raw.workspaceId !== workspaceId || raw.sourceTaskId !== sourceTaskId || !uuid(raw.sourceRunId) || !uuid(raw.domainId) || !uuid(raw.opportunityId) ||
      typeof raw.hostname !== "string" || !raw.hostname || typeof raw.targetUrl !== "string" || !raw.targetUrl || typeof raw.pageType !== "string" || !raw.pageType || typeof raw.opportunityType !== "string" || !raw.opportunityType || !stamp(raw.referenceTime) || !Array.isArray(raw.sourceCandidateIds) || !Array.isArray(raw.candidates) || raw.sourceCandidateIds.length === 0 || raw.sourceCandidateIds.length > 100 || !raw.sourceCandidateIds.every(uuid) || new Set(raw.sourceCandidateIds).size !== raw.sourceCandidateIds.length || raw.candidates.length !== raw.sourceCandidateIds.length) return defer("CANONICAL_SNAPSHOT_INVALID");
    const candidates: CompleteSelectionEvidence["candidates"][number][] = [];
    for (const c of raw.candidates) {
      if (!obj(c) || !uuid(c.id) || !raw.sourceCandidateIds.includes(c.id) || (c.email !== null && typeof c.email !== "string") || typeof c.status !== "string" || !["verified", "unverified", "archived", "do_not_contact"].includes(c.status) || !nullableStamp(c.archivedAt) || !nullableStamp(c.doNotContactAt) || !obj(c.eligibility) || !Array.isArray(c.eligibility.reasons) || !c.eligibility.reasons.every((r) => typeof r === "string" && reasons.has(r)) || new Set(c.eligibility.reasons).size !== c.eligibility.reasons.length || !Array.isArray(c.eligibility.sources) || c.eligibility.sources.length !== expectedSources.length || new Set(c.eligibility.sources).size !== expectedSources.length || !expectedSources.every((s) => (c.eligibility as Record<string, unknown>).sources instanceof Array && ((c.eligibility as Record<string, unknown>).sources as unknown[]).includes(s)) || !["ELIGIBLE", "INELIGIBLE"].includes(String(c.eligibility.status)) || (c.eligibility.status === "ELIGIBLE") !== (c.eligibility.reasons.length === 0) || !Array.isArray(c.observations)) return defer("CANONICAL_SNAPSHOT_INVALID");
      const obs: PersistedEditorialEvidence[] = [];
      for (const o of c.observations) {
        if (!obj(o) || !uuid(o.id) || o.workspaceId !== workspaceId || o.domainId !== raw.domainId || o.opportunityId !== raw.opportunityId || o.sourceTaskId !== sourceTaskId || o.contactId !== c.id || typeof o.sourceUrl !== "string" || !["mailto", "visible_email"].includes(String(o.kind)) || typeof o.email !== "string" || o.email !== c.email || !stamp(o.observedAt) || typeof o.roleTitle !== "string" || typeof o.context !== "string" || typeof o.extractorVersion !== "string" || typeof o.contentFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(o.contentFingerprint) || typeof o.fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(o.fingerprint)) return defer("CANONICAL_SNAPSHOT_INVALID");
        obs.push(o as PersistedEditorialEvidence);
      }
      if (new Set(obs.map((o) => o.id)).size !== obs.length) return defer("CANONICAL_SNAPSHOT_INVALID");
      const rs = c.eligibility.reasons as string[];
      if ((c.status === "archived" || c.archivedAt !== null) && !rs.includes("ARCHIVED")) return defer("CANONICAL_SNAPSHOT_INVALID");
      if ((c.status === "do_not_contact" || c.doNotContactAt !== null) && !rs.includes("DO_NOT_CONTACT")) return defer("CANONICAL_SNAPSHOT_INVALID");
      // like the SQL evaluator: a candidate with NO address is ineligible; the reason on any other candidate is incoherent
      const emailUnavailable = rs.includes("EMAIL_UNAVAILABLE_OR_INVALID");
      if (emailUnavailable !== (c.email === null)) return defer("CANONICAL_SNAPSHOT_INVALID");
      candidates.push({ id: c.id, email: c.email as string | null, status: rs.includes("ARCHIVED") ? "archived" : c.status, archivedAt: c.archivedAt as string | null, doNotContactAt: c.doNotContactAt as string | null,
        suppressed: rs.includes("RECIPIENT_SUPPRESSED") || emailUnavailable, priorSolicitation: rs.includes("PRIOR_SOLICITATION") || rs.includes("PRIOR_ATTEMPT"), duplicate: rs.includes("OUTREACH_DUPLICATE"),
        mailboxUndeliverable: rs.includes("MAILBOX_UNDELIVERABLE"), chainExcluded: rs.includes("EXCLUDED_IN_CHAIN"), observations: obs });
    }
    if (new Set(candidates.map((c) => c.id)).size !== candidates.length) return defer("CANONICAL_SNAPSHOT_INVALID");
    return evaluatePersistedCandidates({ workspaceId, sourceTaskId, domainId: raw.domainId, opportunityId: raw.opportunityId, hostname: raw.hostname, targetUrl: raw.targetUrl, now: raw.referenceTime, sourceCandidateIds: raw.sourceCandidateIds as string[], candidates });
  };
}
