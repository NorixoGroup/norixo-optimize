import {
  AutoContactPostgresError, createContactObservationPostgres, readContactObservationPostgresConfig,
  type AutoContactPostgresOptions, type AutoContactPostgresTarget,
} from "./backlink-auto-contact-postgres";
import type { ContactObservationRecordInput, ContactObservationRecordResult } from "./backlink-contact-resolution-task-handler";

/**
 * Production producer of contact observations. The only write is the existing context RPC, which records the
 * observation and its context atomically and re-checks task, lease, scope, URL, address and time on the server.
 * Its idempotency key makes a replayed call return the same observation. One transaction per observation.
 */
const RECORD_SQL = "select public.record_backlink_contact_observation_context($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::text,$7::text,$8::text,$9::timestamptz,$10::text,$11::text,$12::text,$13::text) as id";
const EXTRACTOR_VERSION = "contact-resolution-selection-v1";

export type ContactObservationRecorder = (input: ContactObservationRecordInput) => Promise<ContactObservationRecordResult>;

export function createContactObservationRecorder(target: AutoContactPostgresTarget, options: AutoContactPostgresOptions = {}): ContactObservationRecorder {
  return async (input) => {
    const database = createContactObservationPostgres(target, options);
    const result = { recorded: 0, failed: 0, errorCodes: {} as Record<string, number> };
    try {
      for (const o of input.observations) {
        try {
          await database.transaction((query) => query(RECORD_SQL, [input.workspaceId, input.domainId, input.opportunityId, o.contactId, input.taskId,
            o.sourceUrl, o.evidenceKind, o.email, o.observedAt, o.roleTitle, o.contextText, EXTRACTOR_VERSION, o.contentFingerprint]));
          result.recorded++;
        } catch (error) {
          const code = error instanceof AutoContactPostgresError ? error.databaseCode ?? error.code : "UNEXPECTED";
          result.failed++;
          result.errorCodes[code] = (result.errorCodes[code] ?? 0) + 1;
        }
      }
    } finally {
      try { await database.close(); } catch { /* the transactions already committed or failed */ }
    }
    return result;
  };
}

/** Undefined when no producer URL is set (resolution unchanged). A set but unusable URL is reported, never ignored. */
export function createContactObservationRecorderFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): ContactObservationRecorder | undefined {
  const config = readContactObservationPostgresConfig(env);
  if (config.status === "enabled") return createContactObservationRecorder(config.target);
  if (config.reason === "PRODUCER_URL_MISSING") return undefined;
  return async (input) => ({ recorded: 0, failed: input.observations.length, errorCodes: { [config.reason]: input.observations.length } });
}
