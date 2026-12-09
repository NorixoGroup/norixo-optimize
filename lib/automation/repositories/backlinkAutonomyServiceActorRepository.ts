import type { BacklinkRepositoryClient } from "@/lib/backlinks/repositories/repositoryClient";

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/**
 * F7: resolves, AT ACTION TIME, the explicitly designated service actor of a workspace for one task kind. The database decides (designation,
 * not revoked, permission, workspace gate, member, not admin); this function only transports the answer. NULL means fail closed. The caller is
 * the worker's technical role; the returned id is the business actor, never the caller. A database error is thrown (the task is retried),
 * never turned into an actor and never into a permanent "missing" verdict.
 */
export async function resolveBacklinkAutonomyServiceActor(client: BacklinkRepositoryClient, input: { workspaceId: string; taskKind: string }): Promise<string | null> {
  const rpc = (client as unknown as { rpc: (name: string, args: Record<string, unknown>) => PromiseLike<{ data: unknown; error: unknown }> }).rpc.bind(client);
  const { data, error } = await rpc("resolve_backlink_autonomy_service_actor", { p_workspace: input.workspaceId, p_task_kind: input.taskKind });
  if (error != null) throw new Error("SERVICE_ACTOR_RESOLUTION_FAILED");
  if (data == null) return null;
  if (typeof data === "string" && UUID.test(data)) return data;
  throw new Error("SERVICE_ACTOR_RESOLUTION_INVALID");
}
