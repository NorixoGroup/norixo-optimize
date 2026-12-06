import { AutoContactPostgresError, type AutoContactPostgres, type AutoContactTransaction } from "./backlink-auto-contact-postgres";

/**
 * AUTO-CONTACT-ALT-01-C-02-B-05-B: ports of the durable fairness persistence (migration 20261204000000). One function per
 * writer RPC, one transaction per call, snake_case to types. Nothing here decides a budget, an order or a delay: the SQL
 * owns the cursor, the window, the backoff and the fencing; the engine integration (B-05-C) only calls these ports.
 * An answer outside the SQL contract is a closed failure raised inside the transaction, so nothing of that call is committed.
 *
 * Identifiers (workspace, decision, token) cross these ports because the SQL needs them; they must never reach a public
 * log or response. `fence` is a PostgreSQL bigint: it is carried as a decimal string and never as a JavaScript number.
 */

export const AUTO_CONTACT_STAGES = ["selection", "continuation"] as const;
export type AutoContactStage = (typeof AUTO_CONTACT_STAGES)[number];
export const AUTO_CONTACT_DEFERRAL_KINDS = ["workspace", "resume_decision", "discovery_page", "begin_preparation", "begin_attempt", "open_token", "selection_source"] as const;
export type AutoContactDeferralKind = (typeof AUTO_CONTACT_DEFERRAL_KINDS)[number];
/** FAILURE counts toward backoff and escalation; BUDGET, DEADLINE and PAGINATION never do. */
export const AUTO_CONTACT_DEFERRAL_CAUSES = ["FAILURE", "BUDGET", "DEADLINE", "PAGINATION"] as const;
export type AutoContactDeferralCause = (typeof AUTO_CONTACT_DEFERRAL_CAUSES)[number];
export type AutoContactResumeOrigin = "root" | "successor";

/** Local initial parameters (B-05-A/B): window of five with at most two retry places. */
export const AUTO_CONTACT_WINDOW_SIZE = 5;
export const AUTO_CONTACT_WINDOW_RETRY_SLOTS = 2;
export const AUTO_CONTACT_LEASE_TTL_SECONDS = 120;

export type AutoContactEngineLease = { token: string; fence: string };
export type AutoContactLeaseAcquisition =
  | ({ status: "ACQUIRED"; leaseUntil: string } & AutoContactEngineLease)
  | { status: "LEASED"; leaseUntil: string | null };
export type AutoContactWindowMember = { slot: number; workspaceId: string; origin: "retry" | "forward"; wrapped: boolean };
export type AutoContactWindow = { windowId: string; members: readonly AutoContactWindowMember[] };
export type AutoContactWindowCommit = { status: "ADVANCED" | "NOOP" | "ALREADY_APPLIED" | "STALE"; generation: string; advanced: number; swept: boolean };
export type AutoContactDeferralInput = {
  workspaceId: string; kind: AutoContactDeferralKind; subjectId: string | null; cause: AutoContactDeferralCause; reasonCode: string;
  /** Durable identity of this report: generate it ONCE and reuse it on every replay, or a replay after an uncertain COMMIT counts twice. */
  eventId: string;
};
export type AutoContactDeferralResult = { failureCount: number; nextAttemptAt: string; escalated: boolean; replayed: boolean };
export type AutoContactDiscoveryPage = {
  rows: readonly { decisionId: string; disposition: string }[];
  scanned: number;
  scanEndDecisionId: string | null;
  /** True when the scan reached the end of the sweep range: not a proof of absence while rows remain unsettled. */
  exhausted: boolean;
};
export type AutoContactDurablePorts = {
  acquireLease: (ttlSeconds?: number) => Promise<AutoContactLeaseAcquisition>;
  renewLease: (lease: AutoContactEngineLease, ttlSeconds?: number) => Promise<{ status: "RENEWED" | "LOST"; leaseUntil: string | null }>;
  releaseLease: (lease: AutoContactEngineLease) => Promise<"RELEASED" | "NOT_OWNER">;
  claimWindow: (lease: AutoContactEngineLease, stage: AutoContactStage, size?: number, retrySlots?: number) => Promise<AutoContactWindow>;
  commitWindow: (lease: AutoContactEngineLease, stage: AutoContactStage, windowId: string, settledWorkspaceIds: readonly string[]) => Promise<AutoContactWindowCommit>;
  recordDeferral: (lease: AutoContactEngineLease, stage: AutoContactStage, windowId: string, input: AutoContactDeferralInput) => Promise<AutoContactDeferralResult>;
  clearDeferral: (lease: AutoContactEngineLease, stage: AutoContactStage, windowId: string, input: { workspaceId: string; kind: AutoContactDeferralKind; subjectId: string | null }) => Promise<number>;
  listResumeCandidates: (workspaceId: string, limit: number, origin: AutoContactResumeOrigin) => Promise<readonly { decisionId: string; resumeState: string; origin: AutoContactResumeOrigin }[]>;
  listContinuationCandidates: (workspaceId: string, limit: number) => Promise<readonly { predecessorDecisionId: string; sourceResolutionTaskId: string; opportunityId: string; chainDepth: number; continuationState: string }[]>;
  discover: (lease: AutoContactEngineLease, workspaceId: string, limit: number) => Promise<AutoContactDiscoveryPage>;
  ackDiscovery: (lease: AutoContactEngineLease, workspaceId: string, throughDecisionId: string, settledDecisionIds: readonly string[]) => Promise<{ status: "ACKED" | "ALREADY_APPLIED" | "NO_SWEEP" | "BUSY"; swept: boolean }>;
  listOpenPreparations: (workspaceId: string, limit: number, after: string | null) => Promise<readonly { attemptId: string; predecessorDecisionId: string; lane: "preparation" | "execution"; ageSeconds: number; leaseExpired: boolean }[]>;
  listStoppedSources: (workspaceId: string, limit: number, after: string | null) => Promise<readonly { sourceResolutionTaskId: string; state: string; category: string; attemptCount: number; nextAttemptAt: string | null }[]>;
  countOriginUnproven: (workspaceId: string) => Promise<number>;
  summarizeDeferrals: (stage: AutoContactStage) => Promise<readonly { subjectKind: string; cause: string; escalated: boolean; total: number }[]>;
};

type Row = Record<string, unknown>;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const NIL = "00000000-0000-0000-0000-000000000000";
const iso = (column: string) => `pg_catalog.to_json(${column}) #>> '{}' as ${column}`;

function violation(): never { throw new AutoContactPostgresError("AUTO_CONTACT_PG_CONTRACT_VIOLATION"); }
function one<T extends string>(value: unknown, allowed: readonly T[]): T { return allowed.includes(value as T) ? (value as T) : violation(); }
function uuid(value: unknown): string { return typeof value === "string" && UUID.test(value) ? value : violation(); }
function int(value: unknown): number { return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : violation(); }
function bool(value: unknown): boolean { return typeof value === "boolean" ? value : violation(); }
function word(value: unknown): string { return typeof value === "string" && /^[A-Za-z0-9_]{1,64}$/.test(value) ? value : violation(); }
/** bigint columns arrive as strings from the driver; digits only. */
function big(value: unknown): string { const text = typeof value === "number" ? String(value) : value; return typeof text === "string" && /^[0-9]{1,19}$/.test(text) ? text : violation(); }
function optional<T>(value: unknown, read: (present: unknown) => T): T | null { return value === null || value === undefined ? null : read(value); }
function single(rows: readonly Row[]): Row { return rows.length === 1 && rows[0] != null && typeof rows[0] === "object" ? rows[0] : violation(); }
function input<T extends string>(value: T, allowed: readonly T[]): T { if (!allowed.includes(value)) throw new AutoContactPostgresError("AUTO_CONTACT_PG_INVALID_OPTIONS"); return value; }
function boundedInt(value: number, min: number, max: number): number {
  if (!Number.isInteger(value) || value < min || value > max) throw new AutoContactPostgresError("AUTO_CONTACT_PG_INVALID_OPTIONS");
  return value;
}
function id(value: string): string { if (!UUID.test(value)) throw new AutoContactPostgresError("AUTO_CONTACT_PG_INVALID_OPTIONS"); return value; }
function ids(values: readonly string[]): string[] { return values.map(id); }
function fence(value: string): string { if (!/^[0-9]{1,19}$/.test(value)) throw new AutoContactPostgresError("AUTO_CONTACT_PG_INVALID_OPTIONS"); return value; }

const SQL = {
  acquire: `select status, owner_token, fence::text as fence, ${iso("lease_until")} from public.acquire_backlink_auto_contact_engine_lease($1::integer)`,
  renew: `select status, ${iso("lease_until")} from public.renew_backlink_auto_contact_engine_lease($1::uuid, $2::bigint, $3::integer)`,
  release: "select public.release_backlink_auto_contact_engine_lease($1::uuid, $2::bigint) as status",
  claim: "select window_id, slot, workspace_id, origin, wrapped from public.claim_backlink_auto_contact_window($1::text, $2::uuid, $3::bigint, $4::integer, $5::integer) order by slot",
  commit: "select status, generation::text as generation, advanced, swept from public.commit_backlink_auto_contact_window($1::text, $2::uuid, $3::bigint, $4::uuid, $5::uuid[])",
  record: `select failure_count, ${iso("next_attempt_at")}, escalated, replayed from public.record_backlink_auto_contact_deferral($1::text, $2::uuid, $3::bigint, $4::uuid, $5::uuid, $6::text, $7::uuid, $8::text, $9::text, $10::uuid)`,
  clear: "select public.clear_backlink_auto_contact_deferral($1::text, $2::uuid, $3::bigint, $4::uuid, $5::uuid, $6::text, $7::uuid) as cleared",
  resume: "select decision_id, resume_state, origin from public.list_backlink_auto_contact_resume_candidates_v2($1::uuid, $2::integer, $3::text)",
  continuation: "select predecessor_decision_id, source_resolution_task_id, opportunity_id, chain_depth, continuation_state from public.list_backlink_auto_contact_continuation_candidates_v2($1::uuid, $2::integer)",
  discover: "select decision_id, disposition, scanned, scan_end_decision_id, exhausted from public.discover_backlink_auto_contact_continuations_v2($1::uuid, $2::uuid, $3::bigint, $4::integer)",
  ack: "select status, swept from public.ack_backlink_auto_contact_discovery($1::uuid, $2::uuid, $3::bigint, $4::uuid, $5::uuid[])",
  open: "select attempt_id, predecessor_decision_id, lane, age_seconds, lease_expired from public.list_backlink_auto_contact_open_preparations($1::uuid, $2::integer, $3::uuid)",
  stopped: `select source_resolution_task_id, state, category, attempt_count, ${iso("next_attempt_at")} from public.list_backlink_auto_contact_stopped_sources($1::uuid, $2::integer, $3::uuid)`,
  unproven: "select public.count_backlink_auto_contact_origin_unproven($1::uuid) as total",
  summary: "select subject_kind, cause, escalated, total from public.summarize_backlink_auto_contact_step_deferrals($1::text)",
} as const;

export function createAutoContactDurablePorts(database: Pick<AutoContactPostgres, "writer">): AutoContactDurablePorts {
  const call = <T>(login: AutoContactTransaction, sql: string, values: readonly unknown[], map: (rows: readonly Row[]) => T) =>
    login(async (query) => map(await query(sql, values)));
  const write = <T>(sql: string, values: readonly unknown[], map: (rows: readonly Row[]) => T) => call(database.writer, sql, values, map);

  return {
    acquireLease: (ttlSeconds = AUTO_CONTACT_LEASE_TTL_SECONDS) => write(SQL.acquire, [boundedInt(ttlSeconds, 30, 300)], (rows): AutoContactLeaseAcquisition => {
      const row = single(rows);
      const status = one(row.status, ["ACQUIRED", "LEASED"] as const);
      if (status === "LEASED") return { status, leaseUntil: optional(row.lease_until, String) };
      return { status, token: uuid(row.owner_token), fence: big(row.fence), leaseUntil: String(row.lease_until) };
    }),
    renewLease: (lease, ttlSeconds = AUTO_CONTACT_LEASE_TTL_SECONDS) => write(SQL.renew, [id(lease.token), fence(lease.fence), boundedInt(ttlSeconds, 30, 300)], (rows) => {
      const row = single(rows);
      return { status: one(row.status, ["RENEWED", "LOST"] as const), leaseUntil: optional(row.lease_until, String) };
    }),
    releaseLease: (lease) => write(SQL.release, [id(lease.token), fence(lease.fence)], (rows) => one(single(rows).status, ["RELEASED", "NOT_OWNER"] as const)),

    claimWindow: (lease, stage, size = AUTO_CONTACT_WINDOW_SIZE, retrySlots = AUTO_CONTACT_WINDOW_RETRY_SLOTS) =>
      write(SQL.claim, [input(stage, AUTO_CONTACT_STAGES), id(lease.token), fence(lease.fence), boundedInt(size, 1, 25), boundedInt(retrySlots, 0, 12)], (rows): AutoContactWindow => {
        if (rows.length === 0) violation();
        const windowId = uuid(rows[0]!.window_id);
        const members = rows.filter((row) => row.workspace_id != null).map((row) => {
          if (uuid(row.window_id) !== windowId) violation();
          return { slot: int(row.slot), workspaceId: uuid(row.workspace_id), origin: one(row.origin, ["retry", "forward"] as const), wrapped: bool(row.wrapped) };
        });
        if (rows.length !== members.length && !(rows.length === 1 && members.length === 0 && int(rows[0]!.slot) === 0)) violation();
        return { windowId, members };
      }),
    commitWindow: (lease, stage, windowId, settled) =>
      write(SQL.commit, [input(stage, AUTO_CONTACT_STAGES), id(lease.token), fence(lease.fence), id(windowId), ids(settled)], (rows): AutoContactWindowCommit => {
        const row = single(rows);
        return { status: one(row.status, ["ADVANCED", "NOOP", "ALREADY_APPLIED", "STALE"] as const), generation: big(row.generation), advanced: int(row.advanced), swept: bool(row.swept) };
      }),
    recordDeferral: (lease, stage, windowId, report) =>
      write(SQL.record, [
        input(stage, AUTO_CONTACT_STAGES), id(lease.token), fence(lease.fence), id(windowId), id(report.workspaceId), input(report.kind, AUTO_CONTACT_DEFERRAL_KINDS),
        report.subjectId == null ? NIL : id(report.subjectId), input(report.cause, AUTO_CONTACT_DEFERRAL_CAUSES), report.reasonCode, id(report.eventId),
      ], (rows): AutoContactDeferralResult => {
        const row = single(rows);
        return { failureCount: int(row.failure_count), nextAttemptAt: String(row.next_attempt_at), escalated: bool(row.escalated), replayed: bool(row.replayed) };
      }),
    clearDeferral: (lease, stage, windowId, target) =>
      write(SQL.clear, [input(stage, AUTO_CONTACT_STAGES), id(lease.token), fence(lease.fence), id(windowId), id(target.workspaceId), input(target.kind, AUTO_CONTACT_DEFERRAL_KINDS), target.subjectId == null ? NIL : id(target.subjectId)], (rows) => int(single(rows).cleared)),

    listResumeCandidates: (workspaceId, limit, origin) =>
      write(SQL.resume, [id(workspaceId), boundedInt(limit, 1, 100), input(origin, ["root", "successor"] as const)], (rows) =>
        rows.map((row) => ({ decisionId: uuid(row.decision_id), resumeState: word(row.resume_state), origin: one(row.origin, ["root", "successor"] as const) }))),
    listContinuationCandidates: (workspaceId, limit) =>
      write(SQL.continuation, [id(workspaceId), boundedInt(limit, 1, 100)], (rows) => rows.map((row) => ({
        predecessorDecisionId: uuid(row.predecessor_decision_id), sourceResolutionTaskId: uuid(row.source_resolution_task_id), opportunityId: uuid(row.opportunity_id),
        chainDepth: int(row.chain_depth), continuationState: word(row.continuation_state),
      }))),

    discover: (lease, workspaceId, limit) =>
      write(SQL.discover, [id(workspaceId), id(lease.token), fence(lease.fence), boundedInt(limit, 1, 100)], (rows): AutoContactDiscoveryPage => {
        if (rows.length === 0) return { rows: [], scanned: 0, scanEndDecisionId: null, exhausted: false };
        const first = rows[0]!;
        const page = { scanned: int(first.scanned), scanEndDecisionId: optional(first.scan_end_decision_id, uuid), exhausted: bool(first.exhausted) };
        const actionable = rows.filter((row) => row.decision_id != null).map((row) => {
          if (int(row.scanned) !== page.scanned || bool(row.exhausted) !== page.exhausted) violation();
          return { decisionId: uuid(row.decision_id), disposition: word(row.disposition) };
        });
        return { rows: actionable, ...page };
      }),
    ackDiscovery: (lease, workspaceId, through, settled) =>
      write(SQL.ack, [id(workspaceId), id(lease.token), fence(lease.fence), id(through), ids(settled)], (rows) => {
        const row = single(rows);
        return { status: one(row.status, ["ACKED", "ALREADY_APPLIED", "NO_SWEEP", "BUSY"] as const), swept: bool(row.swept) };
      }),

    listOpenPreparations: (workspaceId, limit, after) =>
      write(SQL.open, [id(workspaceId), boundedInt(limit, 1, 100), after == null ? null : id(after)], (rows) => rows.map((row) => ({
        attemptId: uuid(row.attempt_id), predecessorDecisionId: uuid(row.predecessor_decision_id), lane: one(row.lane, ["preparation", "execution"] as const),
        ageSeconds: int(row.age_seconds), leaseExpired: bool(row.lease_expired),
      }))),
    listStoppedSources: (workspaceId, limit, after) =>
      write(SQL.stopped, [id(workspaceId), boundedInt(limit, 1, 100), after == null ? null : id(after)], (rows) => rows.map((row) => ({
        sourceResolutionTaskId: uuid(row.source_resolution_task_id), state: word(row.state), category: word(row.category), attemptCount: int(row.attempt_count), nextAttemptAt: optional(row.next_attempt_at, String),
      }))),
    countOriginUnproven: (workspaceId) => write(SQL.unproven, [id(workspaceId)], (rows) => int(single(rows).total)),
    summarizeDeferrals: (stage) => write(SQL.summary, [input(stage, AUTO_CONTACT_STAGES)], (rows) =>
      rows.map((row) => ({ subjectKind: word(row.subject_kind), cause: word(row.cause), escalated: bool(row.escalated), total: int(row.total) }))),
  };
}
