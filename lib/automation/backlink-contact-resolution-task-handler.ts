import {
  createSafeContactResolutionFetcher,
  persistOrReuseEvidenceBackedResolvedContact,
  ResolvedContactPersistenceError,
  resolveBacklinkContacts,
  type ContactResolutionFetcher,
  type ContactResolutionResult,
  type ExistingResolvedContact,
} from "@/lib/backlinks/services/contactResolutionService";
import type { ContactInput } from "@/lib/backlinks/services/contactService";
import { buildContactSelectionObservationDrafts, type ContactSelectionObservationDraft, type ContactSelectionPage } from "@/lib/backlinks/services/contactSelectionEvidenceExtraction";

export type BacklinkContactResolutionTaskInput = {
  workspaceId: string;
  domainId: string;
  opportunityId: string;
  actorUserId: string;
  /** The running task: observations can only be recorded while it holds its lease. */
  taskId?: string;
};

export type ContactObservationRecordInput = {
  workspaceId: string; domainId: string; opportunityId: string; taskId: string;
  observations: readonly (ContactSelectionObservationDraft & { contactId: string })[];
};
export type ContactObservationRecordResult = { recorded: number; failed: number; errorCodes: Readonly<Record<string, number>> };
/** Counts and constant codes only. */
export type ContactObservationEvidenceSummary = ContactObservationRecordResult & { emailContacts: number; documentedContacts: number };

type ResolutionDomain = {
  id: string;
  workspace_id?: string;
  hostname: string;
  lifecycle_status?: string;
  archived_at?: string | null;
};

type ResolutionOpportunity = {
  id: string;
  workspace_id?: string;
  domain_id: string;
  lifecycle_status?: string;
  archived_at?: string | null;
};

export type BacklinkContactResolutionTaskDependencies = {
  getDomain: (workspaceId: string, domainId: string) => Promise<ResolutionDomain>;
  getOpportunity: (workspaceId: string, opportunityId: string) => Promise<ResolutionOpportunity>;
  listContactsByDomain: (workspaceId: string, domainId: string) => Promise<readonly ExistingResolvedContact[]>;
  createContact: (workspaceId: string, actorUserId: string, input: ContactInput) => Promise<{ id: string }>;
  fetchPage?: ContactResolutionFetcher;
  resolve?: (input: Parameters<typeof resolveBacklinkContacts>[0]) => Promise<ContactResolutionResult>;
  /** Absent when the dedicated producer login is not configured: the resolution is then unchanged. */
  recordObservations?: (input: ContactObservationRecordInput) => Promise<ContactObservationRecordResult>;
  now?: () => string;
};

export type BacklinkContactResolutionTaskResult = {
  status: ContactResolutionResult["status"];
  domainId: string;
  opportunityId: string;
  inspectedUrlCount: number;
  candidateCount: number;
  createdContactIds: readonly string[];
  existingContactIds: readonly string[];
  hasEmailCandidate: boolean;
  hasContactFormCandidate: boolean;
  hasLinkedInCandidate: boolean;
  manualReviewRequired: boolean;
  reasons: readonly string[];
  /** Present only when the observation producer is composed. */
  observationEvidence?: ContactObservationEvidenceSummary;
};

export class BacklinkContactResolutionTaskError extends Error {
  constructor(readonly code: "CONTACT_RESOLUTION_FETCH_FAILED" | "CONTACT_RESOLUTION_TASK_INVALID") {
    super(code);
  }
}

function terminalResult(
  input: BacklinkContactResolutionTaskInput,
  status: ContactResolutionResult["status"],
  reasons: readonly string[],
): BacklinkContactResolutionTaskResult {
  return {
    status,
    domainId: input.domainId,
    opportunityId: input.opportunityId,
    inspectedUrlCount: 0,
    candidateCount: 0,
    createdContactIds: [],
    existingContactIds: [],
    hasEmailCandidate: false,
    hasContactFormCandidate: false,
    hasLinkedInCandidate: false,
    manualReviewRequired: status === "ambiguous" || status === "blocked",
    reasons,
  };
}

/**
 * Executes no downstream workflow. A failed fetch is thrown so the existing
 * AutomationTask worker owns bounded retry/backoff/dead-letter transitions.
 */
export async function executeBacklinkContactResolutionTask(
  dependencies: BacklinkContactResolutionTaskDependencies,
  input: BacklinkContactResolutionTaskInput,
): Promise<BacklinkContactResolutionTaskResult> {
  if (!input.workspaceId || !input.domainId || !input.opportunityId || !input.actorUserId) {
    throw new BacklinkContactResolutionTaskError("CONTACT_RESOLUTION_TASK_INVALID");
  }
  const [domain, opportunity] = await Promise.all([
    dependencies.getDomain(input.workspaceId, input.domainId),
    dependencies.getOpportunity(input.workspaceId, input.opportunityId),
  ]);
  if (
    domain.id !== input.domainId ||
    opportunity.id !== input.opportunityId ||
    opportunity.domain_id !== domain.id ||
    (domain.workspace_id != null && domain.workspace_id !== input.workspaceId) ||
    (opportunity.workspace_id != null && opportunity.workspace_id !== input.workspaceId) ||
    domain.lifecycle_status === "archived" || domain.archived_at != null ||
    opportunity.lifecycle_status === "archived" || opportunity.archived_at != null
  ) {
    return terminalResult(input, "blocked", ["WORKSPACE_OR_DOMAIN_OPPORTUNITY_MISMATCH"]);
  }

  const resolve = dependencies.resolve ?? resolveBacklinkContacts;
  const officialFetch = dependencies.fetchPage ?? createSafeContactResolutionFetcher({
    maxBytes: 500_000,
    timeoutMs: 6_000,
    officialOrigin: `https://${domain.hostname}`,
  });
  const record = input.taskId == null ? undefined : dependencies.recordObservations;
  const now = dependencies.now ?? (() => new Date().toISOString());
  const pages: ContactSelectionPage[] = [];
  const resolution = await resolve({
    homepageUrl: `https://${domain.hostname}`,
    domainHostname: domain.hostname,
    fetchPage: record == null ? officialFetch : async (url) => {
      const page = await officialFetch(url);
      // the observation instant is the instant the page was read, inside this task's lease
      if (page.status === 200 && page.contentType?.toLowerCase().includes("text/html")) pages.push({ url: page.url, body: page.body, observedAt: now() });
      return page;
    },
    maxPages: 6,
    maxBytes: 500_000,
    requestTimeoutMs: 6_000,
  });
  if (resolution.status === "failed") {
    throw new BacklinkContactResolutionTaskError("CONTACT_RESOLUTION_FETCH_FAILED");
  }
  if (resolution.status === "blocked" || resolution.status === "ambiguous" || resolution.status === "no_contact_found") {
    return {
      ...terminalResult(input, resolution.status, resolution.reasons),
      inspectedUrlCount: resolution.inspectedUrls.length,
    };
  }

  const createdContactIds: string[] = [];
  const existingContactIds: string[] = [];
  const contactByEmail = new Map<string, string>();
  for (const candidate of resolution.candidates) {
    try {
      const persisted = await persistOrReuseEvidenceBackedResolvedContact({
        workspaceId: input.workspaceId,
        domainId: input.domainId,
        actorUserId: input.actorUserId,
        candidate,
        listContactsByDomain: dependencies.listContactsByDomain,
        createContact: dependencies.createContact,
      });
      if (persisted.disposition === "created") createdContactIds.push(persisted.id);
      else existingContactIds.push(persisted.id);
      if (candidate.email != null) contactByEmail.set(candidate.email.trim().toLowerCase(), persisted.id);
    } catch (error) {
      if (error instanceof ResolvedContactPersistenceError) {
        return terminalResult(input, "blocked", [error.code]);
      }
      throw error;
    }
  }
  let observationEvidence: ContactObservationEvidenceSummary | undefined;
  if (record != null) {
    const emailContacts = new Set(contactByEmail.values()).size;
    try {
      const observations = buildContactSelectionObservationDrafts({ domainHostname: domain.hostname, pages, candidates: resolution.candidates })
        .flatMap((draft) => { const contactId = contactByEmail.get(draft.email); return contactId == null ? [] : [{ ...draft, contactId }]; });
      const result = observations.length === 0
        ? { recorded: 0, failed: 0, errorCodes: {} }
        : await record({ workspaceId: input.workspaceId, domainId: input.domainId, opportunityId: input.opportunityId, taskId: input.taskId!, observations });
      observationEvidence = { ...result, emailContacts, documentedContacts: new Set(observations.map((o) => o.contactId)).size };
    } catch {
      // contacts are already persisted: a producer failure never undoes or replays the resolution, it is reported
      observationEvidence = { recorded: 0, failed: 1, errorCodes: { CONTACT_OBSERVATION_PRODUCER_ERROR: 1 }, emailContacts, documentedContacts: 0 };
    }
  }
  return {
    ...(observationEvidence == null ? {} : { observationEvidence }),
    status: resolution.status,
    domainId: input.domainId,
    opportunityId: input.opportunityId,
    inspectedUrlCount: resolution.inspectedUrls.length,
    candidateCount: resolution.candidates.length,
    createdContactIds: [...new Set(createdContactIds)],
    existingContactIds: [...new Set(existingContactIds)],
    hasEmailCandidate: resolution.candidates.some((candidate) => candidate.email != null),
    hasContactFormCandidate: resolution.candidates.some((candidate) => candidate.contactFormUrl != null),
    hasLinkedInCandidate: resolution.candidates.some((candidate) => candidate.linkedinUrl != null),
    manualReviewRequired: resolution.status === "partial",
    reasons: resolution.reasons,
  };
}
