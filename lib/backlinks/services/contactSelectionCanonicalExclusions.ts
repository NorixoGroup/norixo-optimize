import { isBacklinkEmailSuppressed, type BacklinkEmailSuppressionReadClient } from "../repositories/emailSuppressionsRepository";
import { listBacklinkOutreachByOpportunity } from "../repositories/outreachRepository";
import { listBacklinkOutreachAttemptsForOutreach } from "../repositories/outreachAttemptsRepository";
import type { BacklinkRepositoryClient } from "../repositories/repositoryClient";

/** Preliminary same-opportunity lookup only; it does not establish absence of other history. */
export async function readContactSelectionExclusions(input: {
  client: BacklinkRepositoryClient;
  suppressionClient: BacklinkEmailSuppressionReadClient;
  workspaceId: string;
  opportunityId: string;
  contactId: string;
  email: string;
}): Promise<{ status: "partial"; suppressed: boolean; priorSolicitation: boolean; duplicate: boolean } | { status: "unknown"; reason: "CANONICAL_EXCLUSIONS_UNAVAILABLE" }> {
  if (!input.workspaceId || !input.opportunityId || !input.contactId || !input.email) return { status: "unknown", reason: "CANONICAL_EXCLUSIONS_UNAVAILABLE" };
  try {
    const [suppressed, outreach] = await Promise.all([
      isBacklinkEmailSuppressed(input.suppressionClient, input.workspaceId, input.email),
      listBacklinkOutreachByOpportunity(input.client, input.workspaceId, input.opportunityId),
    ]);
    const matching = outreach.filter((row) => row.contact_id === input.contactId);
    const attempts = await Promise.all(matching.map((row) => listBacklinkOutreachAttemptsForOutreach(input.client, input.workspaceId, row.id)));
    return { status: "partial", suppressed, priorSolicitation: matching.some((row) => row.current_attempt > 0) || attempts.some((rows) => rows.length > 0), duplicate: matching.length > 0 };
  } catch {
    return { status: "unknown", reason: "CANONICAL_EXCLUSIONS_UNAVAILABLE" };
  }
}

const CANONICAL_ELIGIBILITY_SOURCES = ["backlink_contacts", "backlink_opportunities", "backlink_domains", "backlink_email_suppressions", "backlink_outreach", "backlink_outreach_attempts", "backlink_contact_mailbox_verifications", "backlink_contact_exclusions"] as const;

export type CanonicalEligibility = {
  status: "ELIGIBLE" | "INELIGIBLE" | "UNKNOWN";
  reasons: string[];
  sources: string[];
};
export type CanonicalEligibilityClient = {
  rpc: (name: "read_backlink_contact_selection_eligibility", args: { p_workspace: string; p_contact: string; p_opportunity: string }) => PromiseLike<{ data: unknown; error: unknown }>;
};

/** Requires the dedicated database identity; never interprets failed reads as eligible. */
export async function readCanonicalContactEligibility(client: CanonicalEligibilityClient, ids: {
  workspaceId: string; contactId: string; opportunityId: string;
}): Promise<CanonicalEligibility> {
  const unknown = (): CanonicalEligibility => ({ status: "UNKNOWN", reasons: ["CANONICAL_READ_UNAVAILABLE"], sources: [] });
  if (!ids.workspaceId || !ids.contactId || !ids.opportunityId) return unknown();
  try {
    const result = await client.rpc("read_backlink_contact_selection_eligibility", { p_workspace: ids.workspaceId, p_contact: ids.contactId, p_opportunity: ids.opportunityId });
    if (result.error != null || typeof result.data !== "object" || result.data == null || Array.isArray(result.data)) return unknown();
    const row = result.data as Record<string, unknown>;
    if (!["ELIGIBLE", "INELIGIBLE", "UNKNOWN"].includes(String(row.status)) || !Array.isArray(row.reasons) || !row.reasons.every((value) => typeof value === "string") || !Array.isArray(row.sources) || !row.sources.every((value) => typeof value === "string") || row.sources.length !== CANONICAL_ELIGIBILITY_SOURCES.length || new Set(row.sources).size !== CANONICAL_ELIGIBILITY_SOURCES.length || !CANONICAL_ELIGIBILITY_SOURCES.every((source) => row.sources instanceof Array && row.sources.includes(source)) || (row.status === "ELIGIBLE" && row.reasons.length !== 0) || (row.status !== "ELIGIBLE" && row.reasons.length === 0)) return unknown();
    return { status: row.status as CanonicalEligibility["status"], reasons: row.reasons, sources: row.sources };
  } catch { return unknown(); }
}
