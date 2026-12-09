/**
 * AUTO-CONTACT-ORCHESTRATOR-01 test driver, run ONLY by scripts/backlink-auto-contact-orchestrator-postgres-harness.sh against its
 * disposable PostgreSQL 16 instance (private socket, port 55432, no TCP). Real ports, each bound to its dedicated login:
 *   evaluator -> norixo_contact_selection_evaluator, writer/orchestration -> norixo_auto_contact_selection_writer,
 *   runs/tasks/controls -> the REAL automation repositories through a psql transport under the service_role (as the human resume).
 * No network, no provider, no credentials. Prints one JSON line.
 */
import { execFileSync } from "node:child_process";
import { writeSync } from "node:fs";
import { createOrGetAutomationRun } from "../lib/automation/repositories/automationRunsRepository";
import { createOrGetAutomationTask } from "../lib/automation/repositories/automationTasksRepository";
import { listAutomationWorkspaceControlsForBacklinkAutonomy } from "../lib/automation/repositories/automationWorkspaceControlsRepository";
import {
  resumeAutoContactDecision, runBacklinkAutoContactSelectionTick, selectContactAutomatically,
  type AutoContactSelectionPorts, type AutoContactWriterResult, type AutoContactResumeBegin,
} from "../lib/automation/backlink-auto-contact-selection-service";
import type { BacklinkRepositoryClient } from "../lib/backlinks/repositories/repositoryClient";

const socket = process.env.AUTO_ORCH_SOCKET ?? "";
if (!socket.startsWith("/private/tmp/norixo-auto-orch.") || process.env.AUTO_ORCH_PORT !== "55432") throw new Error("TEST_INSTANCE_REQUIRED");
const PSQL = "/usr/local/opt/postgresql@16/bin/psql";
const calls: Record<string, number> = {};
const lit = (v: unknown): string => v == null ? "null" : typeof v === "number" ? String(v) : `'${(typeof v === "object" ? JSON.stringify(v) : String(v)).replaceAll("'", "''")}'`;
function psql(login: string | null, command: string): string {
  calls[login ?? "service_role"] = (calls[login ?? "service_role"] ?? 0) + 1;
  const args = ["-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-v", "VERBOSITY=verbose", "-h", socket, "-p", "55432", "-d", "postgres"];
  if (login != null) args.push("-U", login);
  return execFileSync(PSQL, [...args, "-c", login == null ? `set role service_role; ${command}` : command], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}
const json = <T>(login: string | null, command: string): T => JSON.parse(psql(login, command)) as T;
const WRITER = "norixo_auto_contact_selection_writer";
const EVALUATOR = "norixo_contact_selection_evaluator";

// psql transport for the REAL supabase-style repositories (same technique as backlink-contact-selection-resume-postgres-integration.test.ts)
class Query {
  private predicates: string[] = []; private payload: Record<string, unknown> | null = null; private orderings: string[] = []; private max: number | null = null;
  constructor(private table: string) { if (!["automation_runs", "automation_tasks", "automation_workspace_controls"].includes(table)) throw new Error("TABLE_NOT_ALLOWED"); }
  select(_fields: string) { void _fields; return this; }
  insert(payload: Record<string, unknown>) { this.payload = payload; return this; }
  eq(k: string, v: unknown) { if (!/^[a-z_]+$/.test(k)) throw new Error("INVALID_COLUMN"); this.predicates.push(`${k}=${lit(v)}`); return this; }
  is(k: string, v: null) { if (!/^[a-z_]+$/.test(k) || v !== null) throw new Error("INVALID_FILTER"); this.predicates.push(`${k} is null`); return this; }
  order(k: string, options: { ascending: boolean }) { if (!/^[a-z_]+$/.test(k)) throw new Error("INVALID_ORDER"); this.orderings.push(`${k} ${options.ascending ? "asc" : "desc"}`); return this; }
  limit(v: number) { this.max = v; return this; }
  private execute(single: boolean): { data: unknown; error: unknown } {
    try {
      let command: string;
      if (this.payload) {
        const keys = Object.keys(this.payload); if (!keys.every((key) => /^[a-z_]+$/.test(key))) throw new Error("INVALID_COLUMNS");
        command = `with x as (insert into public.${this.table} (${keys.join(",")}) values (${keys.map((key) => lit(this.payload![key])).join(",")}) returning *) select coalesce(json_agg(x),'[]'::json) from x`;
      } else {
        command = `select coalesce(json_agg(x),'[]'::json) from (select * from public.${this.table}${this.predicates.length ? ` where ${this.predicates.join(" and ")}` : ""}${this.orderings.length ? ` order by ${this.orderings.join(",")}` : ""}${this.max != null ? ` limit ${this.max}` : ""}) x`;
      }
      const rows = json<unknown[]>(null, command);
      return { data: single ? rows[0] ?? null : rows, error: null };
    } catch (error) {
      const stderr = (error as { stderr?: Buffer | string }).stderr?.toString() ?? "";
      return { data: null, error: { code: stderr.includes("23505") ? "23505" : "DATABASE", message: "test transport database error" } };
    }
  }
  single() { return Promise.resolve(this.execute(true)); }
  maybeSingle() { return Promise.resolve(this.execute(true)); }
  then(resolve: (result: { data: unknown; error: unknown }) => unknown) { return Promise.resolve(this.execute(false)).then(resolve); }
}
const client = { from: (table: string) => new Query(table) } as unknown as BacklinkRepositoryClient;

const ports: AutoContactSelectionPorts = {
  listWorkspaceControls: (limit) => listAutomationWorkspaceControlsForBacklinkAutonomy(client, limit),
  listCandidates: async (ws, limit) => json<{ source_resolution_task_id: string; source_autonomy_run_id: string }[]>(WRITER,
    `select coalesce(json_agg(x),'[]'::json) from public.list_backlink_auto_contact_selection_candidates(${lit(ws)},${limit}) x`)
    .map((r) => ({ sourceResolutionTaskId: r.source_resolution_task_id, sourceAutonomyRunId: r.source_autonomy_run_id })),
  evaluate: async (ws, task) => {
    const r = json<{ outcome: string; snapshotDigest?: string | null }>(EVALUATOR, `select public.evaluate_backlink_contact_selection(${lit(ws)},${lit(task)})`);
    return { outcome: r.outcome, snapshotDigest: r.snapshotDigest ?? null };
  },
  record: async (ws, task, key, digest) => {
    const r = json<{ decision_id: string | null; disposition: AutoContactWriterResult["disposition"]; outcome: AutoContactWriterResult["outcome"]; snapshot_digest: string | null; reason_codes: string[] }>(WRITER,
      `select row_to_json(x) from public.record_authoritative_backlink_auto_contact_decision(${lit(ws)},${lit(task)},${lit(key)},${lit(digest)}) x`);
    return { decisionId: r.decision_id, disposition: r.disposition, outcome: r.outcome, snapshotDigest: r.snapshot_digest, reasonCodes: r.reason_codes ?? [] };
  },
  recordAttempt: async (ws, task, w) => {
    const r = json<{ state: "decided"; next_attempt_at: string | null; attempt_count: number; effective_decision_kind: "human" | "automatic" | null; effective_decision_id: string | null }>(WRITER,
      `select row_to_json(x) from public.record_backlink_auto_contact_selection_attempt(${lit(ws)},${lit(task)},${lit(w.disposition)},${lit(w.outcome)},${lit(w.reasonCodes)}::jsonb) x`);
    return { state: r.state, nextAttemptAt: r.next_attempt_at, attemptCount: r.attempt_count, effectiveDecisionKind: r.effective_decision_kind, effectiveDecisionId: r.effective_decision_id };
  },
  listDecisionsForResume: async (ws, limit) => json<{ decision_id: string }[]>(WRITER,
    `select coalesce(json_agg(x),'[]'::json) from public.list_backlink_auto_contact_resume_candidates(${lit(ws)},${limit}) x`).map((r) => r.decision_id),
  beginResume: async (ws, decision) => {
    const r = json<Record<string, string | string[] | null>>(WRITER, `select row_to_json(x) from public.begin_backlink_auto_contact_decision_resume(${lit(ws)},${lit(decision)}) x`);
    if (r.status === "READY") return { status: "READY", sourceAutonomyRunId: r.source_autonomy_run_id, sourceResolutionTaskId: r.source_resolution_task_id,
      promotionApplicationId: r.promotion_application_id, domainId: r.domain_id, opportunityId: r.opportunity_id, selectedContactId: r.selected_contact_id } as AutoContactResumeBegin;
    if (r.status === "RESUMED") return { status: "RESUMED", resumeRunId: r.resume_run_id, resumeTaskId: r.resume_task_id } as AutoContactResumeBegin;
    return { status: r.status, reasonCodes: r.reason_codes ?? [], nextAttemptAt: r.next_attempt_at } as AutoContactResumeBegin;
  },
  completeResume: async (ws, decision, run, task) => {
    const r = json<{ status: "RESUMED"; resume_run_id: string; resume_task_id: string }>(WRITER,
      `select row_to_json(x) from public.complete_backlink_auto_contact_decision_resume(${lit(ws)},${lit(decision)},${lit(run)},${lit(task)}) x`);
    return { status: r.status, runId: r.resume_run_id, taskId: r.resume_task_id };
  },
  recordResumeError: async (ws, decision) => {
    const r = json<{ resume_state: string; next_attempt_at: string | null }>(WRITER, `select row_to_json(x) from public.record_backlink_auto_contact_decision_resume_error(${lit(ws)},${lit(decision)}) x`);
    return { state: r.resume_state, nextAttemptAt: r.next_attempt_at };
  },
  createOrGetRun: (input) => createOrGetAutomationRun(client, input),
  createOrGetTask: (input) => createOrGetAutomationTask(client, input),
};

// AUTO_ORCH_FAULT: crash-after-begin | crash-after-run | crash-after-task | crash-after-complete (process dies right after the step
// succeeded, like a killed worker) or throw-task (the task creation fails once, like a transient read/write error)
const fault = process.env.AUTO_ORCH_FAULT ?? "";
function crashAfter<A extends unknown[], R>(name: string, fn: (...a: A) => Promise<R>): (...a: A) => Promise<R> {
  return async (...a: A) => {
    const r = await fn(...a);
    if (fault === `crash-after-${name}` && !(name === "begin" && (r as { status?: string }).status !== "READY")) {
      writeSync(1, `${JSON.stringify({ crashed: name, calls })}\n`); process.exit(70);
    }
    return r;
  };
}
ports.beginResume = crashAfter("begin", ports.beginResume);
ports.createOrGetRun = crashAfter("run", ports.createOrGetRun);
ports.createOrGetTask = crashAfter("task", ports.createOrGetTask);
ports.completeResume = crashAfter("complete", ports.completeResume);
if (fault === "throw-task") ports.createOrGetTask = async () => { throw new Error("SIMULATED_TRANSIENT_ERROR"); };

async function main() {
  const [command, a1, a2] = process.argv.slice(2);
  const at = "2026-12-02T12:00:00.000Z";
  let out: unknown;
  if (command === "tick") {
    const env: Record<string, string | undefined> = a1 === "UNSET" ? {} : { BACKLINK_AUTO_CONTACT_SELECTION_ENABLED: a1 };
    out = await runBacklinkAutoContactSelectionTick(ports, { scheduledAt: at, env });
  } else if (command === "select") {
    out = await selectContactAutomatically(ports, { workspaceId: a1!, sourceResolutionTaskId: a2! });
  } else if (command === "resume") {
    out = await resumeAutoContactDecision(ports, { workspaceId: a1!, decisionId: a2!, control: { backlinksEnabled: true, disabledReason: null, backlinkAutonomyEnabled: true }, scheduledAt: at });
  } else if (command === "production") {
    // the REAL production tick with the automatic selection composed as its optional dependency; every other stage is inert
    process.env.BACKLINK_AUTO_CONTACT_SELECTION_ENABLED = a1 === "UNSET" ? undefined : a1;
    if (a1 === "UNSET") delete process.env.BACKLINK_AUTO_CONTACT_SELECTION_ENABLED;
    const { runBacklinkAutonomyProductionTick } = await import("../lib/automation/backlink-autonomy-production-composition");
    const workerRuns: string[] = [];
    const deps = {
      runtimeConfig: () => ({ autonomyEnabled: true }),
      scheduler: async () => ({ outcome: "applied", workspacesScanned: 0, promotionsScanned: 0, proposed: [], autonomyRuns: [], autonomyRunIds: [], created: 0, existing: 0, skipped: [] }),
      schedulerDependencies: {},
      runWorker: async (_d: unknown, i: { runId: string }) => { workerRuns.push(i.runId); return { kind: "empty", reasonCodes: [] }; },
      workerDependencies: {},
      reclaimAutonomyTasks: async () => [],
      lifecycle: { getRun: async () => null, listTasks: async () => [], startRun: async () => null, completeRun: async () => null, failRun: async () => null },
      autoSelectContacts: (input: { scheduledAt: string }) => runBacklinkAutoContactSelectionTick(ports, input),
    } as unknown as Parameters<typeof runBacklinkAutonomyProductionTick>[0];
    const result = await runBacklinkAutonomyProductionTick(deps, { at, workerId: "auto-orch-test" });
    out = { autoContactSelectionResumedRuns: result.autoContactSelectionResumedRuns ?? null, workerRuns };
  } else throw new Error("UNKNOWN_COMMAND");
  console.log(JSON.stringify({ out, calls }));
}
main().catch((error: unknown) => { console.log(JSON.stringify({ error: error instanceof Error ? error.message : String(error), calls })); process.exitCode = 1; });
