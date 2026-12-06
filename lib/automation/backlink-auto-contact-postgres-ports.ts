import { AutoContactPostgresError, type AutoContactPostgres, type AutoContactTransaction } from "./backlink-auto-contact-postgres";
import type {
  AutoContactAttemptRecord,
  AutoContactOutcome,
  AutoContactResumeBegin,
  AutoContactSelectionPorts,
  AutoContactWriterDisposition,
  AutoContactWriterResult,
} from "./backlink-auto-contact-selection-service";
import {
  AUTO_CONTACT_ATTEMPT_BEGIN_DISPOSITIONS,
  AUTO_CONTACT_CONTINUATION_STATES,
  AUTO_CONTACT_DISCOVERY_DISPOSITIONS,
  AUTO_CONTACT_EXECUTION_DISPOSITIONS,
  AUTO_CONTACT_NOTICE_CATEGORIES,
  AUTO_CONTACT_PREPARATION_BEGIN_DISPOSITIONS,
  AUTO_CONTACT_PREPARATION_DISPOSITIONS,
  type AutoContactContinuationPorts,
} from "./backlink-auto-contact-continuation-service";

/**
 * ORCHESTRATOR-01/02 database ports (AUTO-CONTACT-ALT-01-C-02-B-02): one function per existing RPC, one transaction
 * per call, snake_case to types. No eligibility, score or delay is computed here. Any answer outside the SQL contract
 * is a closed failure raised INSIDE the transaction, so nothing of that call is committed.
 *
 * The runs, tasks and workspace-control ports are not here: they keep using the existing automation repositories.
 */

export type AutoContactResumeSupervision = {
  decisionId: string;
  supervisionReason: string;
  supervisionSince: string;
  consecutiveTemporaryCount: number;
  nextAttemptAt: string | null;
  reasonCodes: readonly string[];
};

export type AutoContactPostgresPorts = Pick<AutoContactSelectionPorts,
  "listCandidates" | "evaluate" | "record" | "recordAttempt" | "listDecisionsForResume" | "beginResume" | "completeResume" | "recordResumeError"
> & { listResumeSupervision: (workspaceId: string, limit: number) => Promise<readonly AutoContactResumeSupervision[]> };

type Row = Record<string, unknown>;

const DISPOSITIONS: readonly AutoContactWriterDisposition[] = ["created", "replayed", "IDEMPOTENCY_CONFLICT", "SOURCE_ALREADY_DECIDED", "PRECONDITION_FAILED", "NOT_SELECTED", "LOCK_TIMEOUT", "RETRY_LATER"];
const OUTCOMES: readonly AutoContactOutcome[] = ["AUTO_SELECTED", "DEFERRED", "BLOCKED"];
const ATTEMPT_STATES: readonly AutoContactAttemptRecord["state"][] = ["decided", "retry_scheduled", "blocked"];
const DECISION_KINDS = ["human", "automatic"] as const;
const RESUME_STATES = ["pending", "retry_scheduled", "resumed", "refused", "alternative_required"] as const;
const RESUME_WAITING = ["IN_PROGRESS", "NOT_DUE", "RETRY_SCHEDULED", "REFUSED", "ALTERNATIVE_REQUIRED", "NOT_FOUND"] as const;
const RESUME_STATUSES = ["READY", "RESUMED", ...RESUME_WAITING] as const;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function violation(): never {
  throw new AutoContactPostgresError("AUTO_CONTACT_PG_CONTRACT_VIOLATION");
}
function object(value: unknown): Row {
  return value != null && typeof value === "object" && !Array.isArray(value) ? (value as Row) : violation();
}
function one<T extends string>(value: unknown, allowed: readonly T[]): T {
  return allowed.includes(value as T) ? (value as T) : violation();
}
function text(value: unknown): string {
  return typeof value === "string" && value !== "" ? value : violation();
}
function uuid(value: unknown): string {
  return typeof value === "string" && UUID.test(value) ? value : violation();
}
function count(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : violation();
}
function codes(value: unknown): readonly string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string") ? (value as string[]) : violation();
}
function optional<T>(value: unknown, read: (present: unknown) => T): T | null {
  return value === null || value === undefined ? null : read(value);
}
function single(rows: readonly Row[]): Row {
  return rows.length === 1 ? object(rows[0]) : violation();
}

/** Timestamps are read as the server's own ISO 8601 rendering: no client-side time zone or precision change. */
const iso = (column: string) => `pg_catalog.to_json(${column}) #>> '{}' as ${column}`;

const SQL = {
  listCandidates: "select source_resolution_task_id, source_autonomy_run_id from public.list_backlink_auto_contact_selection_candidates($1::uuid, $2::integer)",
  evaluate: "select public.evaluate_backlink_contact_selection($1::uuid, $2::uuid) as result",
  record: "select decision_id, disposition, outcome, snapshot_digest, reason_codes from public.record_authoritative_backlink_auto_contact_decision($1::uuid, $2::uuid, $3::text, $4::text)",
  recordAttempt: `select state, ${iso("next_attempt_at")}, attempt_count, effective_decision_kind, effective_decision_id from public.record_backlink_auto_contact_selection_attempt($1::uuid, $2::uuid, $3::text, $4::text, $5::jsonb)`,
  listDecisionsForResume: "select decision_id from public.list_backlink_auto_contact_resume_candidates($1::uuid, $2::integer)",
  beginResume: `select status, reason_codes, ${iso("next_attempt_at")}, source_autonomy_run_id, source_resolution_task_id, promotion_application_id, domain_id, opportunity_id, selected_contact_id, resume_run_id, resume_task_id from public.begin_backlink_auto_contact_decision_resume($1::uuid, $2::uuid)`,
  completeResume: "select status, resume_run_id, resume_task_id from public.complete_backlink_auto_contact_decision_resume($1::uuid, $2::uuid, $3::uuid, $4::uuid)",
  recordResumeError: `select resume_state, ${iso("next_attempt_at")} from public.record_backlink_auto_contact_decision_resume_error($1::uuid, $2::uuid)`,
  listResumeSupervision: `select decision_id, supervision_reason, ${iso("supervision_since")}, consecutive_temporary_count, ${iso("next_attempt_at")}, last_reason_codes from public.list_backlink_auto_contact_resume_supervision($1::uuid, $2::integer)`,
} as const;

export function createAutoContactPostgresPorts(database: Pick<AutoContactPostgres, "writer" | "evaluator">): AutoContactPostgresPorts {
  /** Mapping happens before COMMIT: an unreadable answer rolls the call back. */
  const call = <T>(login: AutoContactTransaction, sql: string, values: readonly unknown[], map: (rows: readonly Row[]) => T) =>
    login(async (query) => map(await query(sql, values)));

  return {
    listCandidates: (workspaceId, limit) => call(database.writer, SQL.listCandidates, [workspaceId, limit], (rows) =>
      rows.map((row) => ({ sourceResolutionTaskId: uuid(row.source_resolution_task_id), sourceAutonomyRunId: uuid(row.source_autonomy_run_id) }))),

    evaluate: (workspaceId, sourceResolutionTaskId) => call(database.evaluator, SQL.evaluate, [workspaceId, sourceResolutionTaskId], (rows) => {
      const result = object(single(rows).result);
      return { outcome: one(result.outcome, OUTCOMES), snapshotDigest: optional(result.snapshotDigest, text) };
    }),

    record: (workspaceId, sourceResolutionTaskId, idempotencyKey, expectedSnapshotDigest) =>
      call(database.writer, SQL.record, [workspaceId, sourceResolutionTaskId, idempotencyKey, expectedSnapshotDigest], (rows): AutoContactWriterResult => {
        const row = single(rows);
        const disposition = one(row.disposition, DISPOSITIONS);
        const decisionId = optional(row.decision_id, uuid);
        if ((disposition === "created" || disposition === "replayed") && decisionId == null) violation();
        return {
          decisionId, disposition,
          outcome: optional(row.outcome, (value) => one(value, OUTCOMES)),
          snapshotDigest: optional(row.snapshot_digest, text),
          reasonCodes: codes(row.reason_codes),
        };
      }),

    recordAttempt: (workspaceId, sourceResolutionTaskId, result) =>
      call(database.writer, SQL.recordAttempt, [workspaceId, sourceResolutionTaskId, result.disposition, result.outcome, JSON.stringify(result.reasonCodes)], (rows): AutoContactAttemptRecord => {
        const row = single(rows);
        return {
          state: one(row.state, ATTEMPT_STATES),
          nextAttemptAt: optional(row.next_attempt_at, text),
          attemptCount: count(row.attempt_count),
          effectiveDecisionKind: optional(row.effective_decision_kind, (value) => one(value, DECISION_KINDS)),
          effectiveDecisionId: optional(row.effective_decision_id, uuid),
        };
      }),

    listDecisionsForResume: (workspaceId, limit) => call(database.writer, SQL.listDecisionsForResume, [workspaceId, limit], (rows) =>
      rows.map((row) => uuid(row.decision_id))),

    // The COMMIT of this call precedes any run or task creation: begin holds SHARE locks on those tables until then.
    beginResume: (workspaceId, decisionId) => call(database.writer, SQL.beginResume, [workspaceId, decisionId], (rows): AutoContactResumeBegin => {
      const row = single(rows);
      const status = one(row.status, RESUME_STATUSES);
      if (status === "READY") {
        return {
          status,
          sourceAutonomyRunId: uuid(row.source_autonomy_run_id), sourceResolutionTaskId: uuid(row.source_resolution_task_id),
          promotionApplicationId: uuid(row.promotion_application_id), domainId: uuid(row.domain_id),
          opportunityId: uuid(row.opportunity_id), selectedContactId: uuid(row.selected_contact_id),
        };
      }
      if (status === "RESUMED") return { status, resumeRunId: uuid(row.resume_run_id), resumeTaskId: uuid(row.resume_task_id) };
      return { status, reasonCodes: codes(row.reason_codes), nextAttemptAt: optional(row.next_attempt_at, text) };
    }),

    completeResume: (workspaceId, decisionId, runId, taskId) => call(database.writer, SQL.completeResume, [workspaceId, decisionId, runId, taskId], (rows) => {
      const row = single(rows);
      const proven = { status: one(row.status, ["RESUMED"] as const), runId: uuid(row.resume_run_id), taskId: uuid(row.resume_task_id) };
      if (proven.runId !== runId.toLowerCase() || proven.taskId !== taskId.toLowerCase()) violation();
      return proven;
    }),

    recordResumeError: (workspaceId, decisionId) => call(database.writer, SQL.recordResumeError, [workspaceId, decisionId], (rows) => {
      const row = single(rows);
      return { state: one(row.resume_state, RESUME_STATES), nextAttemptAt: optional(row.next_attempt_at, text) };
    }),

    listResumeSupervision: (workspaceId, limit) => call(database.writer, SQL.listResumeSupervision, [workspaceId, limit], (rows) =>
      rows.map((row): AutoContactResumeSupervision => ({
        decisionId: uuid(row.decision_id),
        supervisionReason: text(row.supervision_reason),
        supervisionSince: text(row.supervision_since),
        consecutiveTemporaryCount: count(row.consecutive_temporary_count),
        nextAttemptAt: optional(row.next_attempt_at, text),
        reasonCodes: codes(row.last_reason_codes),
      }))),
  };
}

/* ------------------------------------------------------------------------------------------------------------------
 * Continuation ports (AUTO-CONTACT-ALT-01-C-02-B-03), RPC_CONTRACT_MATRIX §1-11. Same rules: one transaction per call,
 * closed mapping before COMMIT. Writer login only. The two-argument fail-closed overloads are never called.
 * ---------------------------------------------------------------------------------------------------------------- */

export type AutoContactSupervisionNotice = {
  predecessorDecisionId: string;
  sourceResolutionTaskId: string;
  opportunityId: string;
  chainDepth: number;
  supervisionReason: string;
  supervisionSince: string;
};
export type AutoContactOperatorNote = { noteId: string; note: string; producer: string; createdAt: string };

export type AutoContactContinuationPostgresPorts = Omit<AutoContactContinuationPorts, "listWorkspaceControls"> & {
  /** Compatibility first page (§10): not exhaustive, never used for monitoring. */
  listSupervisionFirstPage: (workspaceId: string, limit: number) => Promise<readonly AutoContactSupervisionNotice[]>;
  /** Operator use only (§11): the orchestration service has no access to these two ports. */
  recordNote: (workspaceId: string, noticeId: string, requestKey: string, note: string) => Promise<string>;
  listNotes: (workspaceId: string, noticeId: string, afterNoteId: string, limit: number) => Promise<readonly AutoContactOperatorNote[]>;
};

const CONTINUATION_SQL = {
  discover: "select decision_id, disposition from public.discover_backlink_auto_contact_continuations($1::uuid, $2::integer)",
  listCandidates: "select predecessor_decision_id, source_resolution_task_id, opportunity_id, chain_depth, continuation_state from public.list_backlink_auto_contact_continuation_candidates($1::uuid, $2::integer)",
  beginPreparation: `select disposition, attempt_id, ${iso("next_attempt_at")}, reason_codes from public.begin_backlink_auto_contact_continuation_preparation($1::uuid, $2::uuid)`,
  prepare: `select disposition, continuation_state, reason_codes, exclusion_id, ${iso("next_attempt_at")} from public.prepare_backlink_auto_contact_continuation($1::uuid, $2::uuid, $3::uuid)`,
  reportPreparationError: `select continuation_state, reason_codes, ${iso("next_attempt_at")} from public.record_backlink_auto_contact_continuation_preparation_error($1::uuid, $2::uuid, $3::uuid)`,
  beginAttempt: `select disposition, attempt_id, ${iso("next_attempt_at")} from public.begin_backlink_auto_contact_continuation_attempt($1::uuid, $2::uuid)`,
  execute: `select disposition, continuation_state, successor_decision_id, outcome, reason_codes, ${iso("next_attempt_at")}, deferred_retry_count, predecessor_chain_depth from public.record_authoritative_backlink_auto_contact_continuation($1::uuid, $2::uuid, $3::uuid)`,
  reportExecutionError: `select continuation_state, ${iso("next_attempt_at")} from public.record_backlink_auto_contact_continuation_error($1::uuid, $2::uuid, $3::uuid)`,
  listStops: `select notice_id::text as notice_id, decision_id, category, reason, ${iso("first_detected_at")}, continuation_state from public.list_backlink_auto_contact_continuation_stops($1::uuid, $2::integer, $3::bigint)`,
  listSupervisionFirstPage: `select predecessor_decision_id, source_resolution_task_id, opportunity_id, chain_depth, supervision_reason, ${iso("supervision_since")} from public.list_backlink_auto_contact_continuation_supervision($1::uuid, $2::integer)`,
  recordNote: "select public.record_backlink_auto_contact_continuation_note($1::uuid, $2::bigint, $3::uuid, $4::text)::text as note_id",
  listNotes: `select note_id::text as note_id, note, producer, ${iso("created_at")} from public.list_backlink_auto_contact_continuation_notes($1::uuid, $2::bigint, $3::bigint, $4::integer)`,
} as const;

/** bigint identifiers stay decimal strings: no precision is lost on the way back to the cursor parameter. */
function identity(value: unknown): string {
  return typeof value === "string" && /^[1-9][0-9]{0,18}$/.test(value) ? value : violation();
}
const continuationState = (value: unknown) => optional(value, (present) => one(present, AUTO_CONTACT_CONTINUATION_STATES));
/** Only READY carries a token; a token on any other answer is outside the contract. */
function token(disposition: string, value: unknown): string | null {
  if (disposition === "READY") return uuid(value);
  return value === null || value === undefined ? null : violation();
}

export function createAutoContactContinuationPostgresPorts(database: Pick<AutoContactPostgres, "writer">): AutoContactContinuationPostgresPorts {
  const call = <T>(sql: string, values: readonly unknown[], map: (rows: readonly Row[]) => T) =>
    database.writer(async (query) => map(await query(sql, values)));

  return {
    discover: (workspaceId, limit) => call(CONTINUATION_SQL.discover, [workspaceId, limit], (rows) =>
      rows.map((row) => ({ decisionId: uuid(row.decision_id), disposition: one(row.disposition, AUTO_CONTACT_DISCOVERY_DISPOSITIONS) }))),

    listContinuationCandidates: (workspaceId, limit) => call(CONTINUATION_SQL.listCandidates, [workspaceId, limit], (rows) =>
      rows.map((row) => ({
        predecessorDecisionId: uuid(row.predecessor_decision_id), sourceResolutionTaskId: uuid(row.source_resolution_task_id),
        opportunityId: uuid(row.opportunity_id), chainDepth: count(row.chain_depth),
        state: one(row.continuation_state, AUTO_CONTACT_CONTINUATION_STATES),
      }))),

    beginPreparation: (workspaceId, decisionId) => call(CONTINUATION_SQL.beginPreparation, [workspaceId, decisionId], (rows) => {
      const row = single(rows);
      const disposition = one(row.disposition, AUTO_CONTACT_PREPARATION_BEGIN_DISPOSITIONS);
      return { disposition, attemptId: token(disposition, row.attempt_id), nextAttemptAt: optional(row.next_attempt_at, text), reasonCodes: codes(row.reason_codes) };
    }),

    prepare: (workspaceId, decisionId, attemptId) => call(CONTINUATION_SQL.prepare, [workspaceId, decisionId, attemptId], (rows) => {
      const row = single(rows);
      const disposition = one(row.disposition, AUTO_CONTACT_PREPARATION_DISPOSITIONS);
      const state = continuationState(row.continuation_state);
      const exclusionId = optional(row.exclusion_id, uuid);
      if ((disposition === "created" || disposition === "replayed") && (state == null || exclusionId == null)) violation();
      return { disposition, state, exclusionId, reasonCodes: codes(row.reason_codes), nextAttemptAt: optional(row.next_attempt_at, text) };
    }),

    reportPreparationError: (workspaceId, decisionId, attemptId) => call(CONTINUATION_SQL.reportPreparationError, [workspaceId, decisionId, attemptId], (rows) => {
      const row = single(rows);
      return { state: continuationState(row.continuation_state), reasonCodes: codes(row.reason_codes), nextAttemptAt: optional(row.next_attempt_at, text) };
    }),

    beginAttempt: (workspaceId, decisionId) => call(CONTINUATION_SQL.beginAttempt, [workspaceId, decisionId], (rows) => {
      const row = single(rows);
      const disposition = one(row.disposition, AUTO_CONTACT_ATTEMPT_BEGIN_DISPOSITIONS);
      return { disposition, attemptId: token(disposition, row.attempt_id), nextAttemptAt: optional(row.next_attempt_at, text) };
    }),

    execute: (workspaceId, decisionId, attemptId) => call(CONTINUATION_SQL.execute, [workspaceId, decisionId, attemptId], (rows) => {
      const row = single(rows);
      const disposition = one(row.disposition, AUTO_CONTACT_EXECUTION_DISPOSITIONS);
      const successorDecisionId = optional(row.successor_decision_id, uuid);
      if ((disposition === "created" || disposition === "replayed") && successorDecisionId == null) violation();
      return {
        disposition, successorDecisionId,
        state: continuationState(row.continuation_state),
        outcome: optional(row.outcome, (value) => one(value, OUTCOMES)),
        reasonCodes: codes(row.reason_codes),
        nextAttemptAt: optional(row.next_attempt_at, text),
        deferredRetryCount: optional(row.deferred_retry_count, count),
        predecessorChainDepth: optional(row.predecessor_chain_depth, count),
      };
    }),

    reportExecutionError: (workspaceId, decisionId, attemptId) => call(CONTINUATION_SQL.reportExecutionError, [workspaceId, decisionId, attemptId], (rows) => {
      const row = single(rows);
      return { state: continuationState(row.continuation_state), nextAttemptAt: optional(row.next_attempt_at, text) };
    }),

    listStops: (workspaceId, limit, afterNoticeId) => call(CONTINUATION_SQL.listStops, [workspaceId, limit, afterNoticeId], (rows) =>
      rows.map((row) => ({
        noticeId: identity(row.notice_id), decisionId: uuid(row.decision_id), category: one(row.category, AUTO_CONTACT_NOTICE_CATEGORIES),
        reason: text(row.reason), firstDetectedAt: text(row.first_detected_at), state: continuationState(row.continuation_state),
      }))),

    listSupervisionFirstPage: (workspaceId, limit) => call(CONTINUATION_SQL.listSupervisionFirstPage, [workspaceId, limit], (rows) =>
      rows.map((row): AutoContactSupervisionNotice => ({
        predecessorDecisionId: uuid(row.predecessor_decision_id), sourceResolutionTaskId: uuid(row.source_resolution_task_id),
        opportunityId: uuid(row.opportunity_id), chainDepth: count(row.chain_depth),
        supervisionReason: text(row.supervision_reason), supervisionSince: text(row.supervision_since),
      }))),

    recordNote: (workspaceId, noticeId, requestKey, note) => call(CONTINUATION_SQL.recordNote, [workspaceId, noticeId, requestKey, note], (rows) =>
      identity(single(rows).note_id)),

    listNotes: (workspaceId, noticeId, afterNoteId, limit) => call(CONTINUATION_SQL.listNotes, [workspaceId, noticeId, afterNoteId, limit], (rows) =>
      rows.map((row): AutoContactOperatorNote => ({ noteId: identity(row.note_id), note: text(row.note), producer: text(row.producer), createdAt: text(row.created_at) }))),
  };
}
