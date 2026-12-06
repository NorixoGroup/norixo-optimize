import { AutoContactPostgresError, type AutoContactPostgres } from "./backlink-auto-contact-postgres";
import type { AutoContactResumeOrigin } from "./backlink-auto-contact-durable-ports";

/**
 * AUTO-CONTACT-ALT-01-C-02-C: port of the durable recovery read (migration 20261204100000). It only LISTS the non-terminal,
 * dry-run, unattributed runs built by the automatic resume; the hand-over to the worker, the terminal re-check and every protection
 * stay in the callers. Nothing is created, charged or changed here.
 */
export type AutoContactRecoverableRun = {
  decisionId: string; origin: AutoContactResumeOrigin; runId: string; runStatus: "queued" | "running";
  totalTasks: number; openTasks: number;
  /** True when a completed task stopped with AUTONOMY_ACTOR_MISSING (F7: fail-closed, supervised, never worked around). */
  actorMissing: boolean;
};
export type AutoContactRecoveryPorts = {
  listRecoverableRuns: (workspaceId: string, limit: number, origin: AutoContactResumeOrigin) => Promise<readonly AutoContactRecoverableRun[]>;
};

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
function violation(): never { throw new AutoContactPostgresError("AUTO_CONTACT_PG_CONTRACT_VIOLATION"); }
const uuid = (v: unknown): string => (typeof v === "string" && UUID.test(v) ? v : violation());
const int = (v: unknown): number => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : violation());
const bool = (v: unknown): boolean => (typeof v === "boolean" ? v : violation());

export function createAutoContactRecoveryPorts(database: Pick<AutoContactPostgres, "writer">): AutoContactRecoveryPorts {
  return {
    listRecoverableRuns: (workspaceId, limit, origin) => {
      if (!UUID.test(workspaceId) || !Number.isInteger(limit) || limit < 1 || limit > 100 || (origin !== "root" && origin !== "successor")) throw new AutoContactPostgresError("AUTO_CONTACT_PG_INVALID_OPTIONS");
      return database.writer(async (query) => (await query(
        "select decision_id, origin, run_id, run_status, total_tasks, open_tasks, actor_missing from public.list_backlink_auto_contact_recoverable_runs($1::uuid, $2::integer, $3::text)",
        [workspaceId, limit, origin],
      )).map((row): AutoContactRecoverableRun => {
        if (row.origin !== origin || (row.run_status !== "queued" && row.run_status !== "running")) violation();
        return { decisionId: uuid(row.decision_id), origin, runId: uuid(row.run_id), runStatus: row.run_status, totalTasks: int(row.total_tasks), openTasks: int(row.open_tasks), actorMissing: bool(row.actor_missing) };
      }));
    },
  };
}
