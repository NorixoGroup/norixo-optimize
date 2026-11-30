import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { listContactSelectedDecisionsForResume } from "../lib/backlinks/repositories/contactSelectionRepository";
import { listAutomationWorkspaceControlsForBacklinkAutonomy } from "../lib/automation/repositories/automationWorkspaceControlsRepository";
import { getAutomationTaskByIdInRun, createOrGetAutomationTask } from "../lib/automation/repositories/automationTasksRepository";
import { createOrGetAutomationRun } from "../lib/automation/repositories/automationRunsRepository";
import { runBacklinkContactSelectionResumeTick } from "../lib/automation/backlink-contact-selection-resume-service";
import type { BacklinkRepositoryClient } from "../lib/backlinks/repositories/repositoryClient";

const testSocket = process.env.RESUME_TEST_SOCKET;
if (!testSocket?.startsWith("/private/tmp/norixo-resume-rpc.") || process.env.RESUME_TEST_PORT !== "55432") throw new Error("TEST_INSTANCE_REQUIRED");
const socket: string = testSocket;
const bin = "/usr/local/opt/postgresql@16/bin/psql";
let queries = 0;
const lit = (v: unknown): string => v == null ? "null" : typeof v === "number" ? String(v) : `'${(typeof v === "object" ? JSON.stringify(v) : String(v)).replaceAll("'", "''")}'`;
function sql(command: string): unknown {
  queries++;
  const out = execFileSync(bin, ["-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-v", "VERBOSITY=verbose", "-h", socket, "-p", "55432", "-d", "resume_real_schema", "-c", `set role service_role; ${command}`], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  return JSON.parse(out.trim());
}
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
        command = `select coalesce(json_agg(x),'[]'::json) from (select * from public.${this.table}${this.predicates.length ? ` where ${this.predicates.join(" and ")}` : ""}${this.orderings.length ? ` order by ${this.orderings.join(",")}` : ""}${this.max == null ? "" : ` limit ${this.max}`}) x`;
      }
      const rows = sql(command) as unknown[];
      return { data: single ? rows[0] ?? null : rows, error: null };
    } catch (error) {
      const stderr = (error as { stderr?: Buffer }).stderr?.toString() ?? "";
      return { data: null, error: { code: stderr.includes("23505") ? "23505" : "DATABASE", message: "test transport database error" } };
    }
  }
  single() { return Promise.resolve(this.execute(true)); }
  maybeSingle() { return Promise.resolve(this.execute(true)); }
  then(resolve: (result: { data: unknown; error: unknown }) => unknown) { return Promise.resolve(this.execute(false)).then(resolve); }
}
const client = {
  from: (table: string) => new Query(table),
  rpc: async (name: string, args: { p_workspace_id: string; p_limit: number }) => {
    assert.equal(name, "list_backlink_contact_selections_for_resume");
    try { return { data: sql(`select coalesce(json_agg(x),'[]'::json) from public.list_backlink_contact_selections_for_resume(${lit(args.p_workspace_id)}::uuid,${lit(args.p_limit)}) x`), error: null }; }
    catch { return { data: null, error: { code: "DATABASE" } }; }
  },
} as unknown as BacklinkRepositoryClient;
async function main() {
  const deps = {
    listWorkspaceControls: (limit: number) => listAutomationWorkspaceControlsForBacklinkAutonomy(client, limit),
    listDecisions: (workspaceId: string, limit: number) => listContactSelectedDecisionsForResume(client, workspaceId, limit),
    getResolutionTask: (workspaceId: string, runId: string, taskId: string) => getAutomationTaskByIdInRun(client, { workspaceId, runId, taskId }),
    createOrGetRun: (input: Parameters<typeof createOrGetAutomationRun>[1]) => createOrGetAutomationRun(client, input),
    createOrGetTask: (input: Parameters<typeof createOrGetAutomationTask>[1]) => createOrGetAutomationTask(client, input),
  };
  const input = { workspaceLimit: 5, decisionLimitPerWorkspace: 5, scheduledAt: "2026-11-30T06:15:00Z" };
  const first = await runBacklinkContactSelectionResumeTick(deps, input);
  assert.equal(first.results.length, 1); assert.equal(first.results[0]?.outcome, "run_created");
  const second = await runBacklinkContactSelectionResumeTick(deps, input);
  assert.equal(second.results[0]?.outcome, "run_existing"); assert.equal(second.results[0]?.runId, first.results[0]?.runId); assert.equal(second.results[0]?.taskId, first.results[0]?.taskId);
  console.log(`PASS real repositories and service: source=40000000-0000-4000-8000-000000000001 sibling=${first.results[0]?.runId} task=${first.results[0]?.taskId} queries=${queries}`);
}
void main();
