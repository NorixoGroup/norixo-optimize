import type { ProjectScope, ReadState } from "./types";
import { validateSnapshot } from "./validate";
export type Reader = (scope: ProjectScope, projectId: string) => Promise<unknown>;
export type SnapshotCache = {
    read: Reader;
}; // Existing authoritative projection store; no local database.
export async function readControl(input: {
    scope: ProjectScope;
    projectId: string | null;
    reader?: Reader;
    cache?: SnapshotCache;
    now?: number;
}): Promise<ReadState> {
    const { scope, projectId, reader, cache } = input, now = input.now ?? Date.now();
    const offline = (reason: ReadState["reason"]): ReadState => ({ scope, connectivity: "offline", freshness: "unknown", reason, snapshot: null });
    if (!projectId)
        return offline("project_unbound");
    let reason: ReadState["reason"] = "not_configured";
    if (reader) {
        try {
            const s = validateSnapshot(await reader(scope, projectId), { scope, projectId }, now);
            if (s)
                return { scope, connectivity: "online", freshness: Date.parse(s.validUntil) > now ? "fresh" : "stale", reason: null, snapshot: s };
            reason = "invalid_snapshot";
        }
        catch {
            reason = "unavailable";
        }
    }
    if (cache) {
        try {
            const s = validateSnapshot(await cache.read(scope, projectId), { scope, projectId }, now);
            if (s)
                return { scope, connectivity: "offline", freshness: "stale", reason, snapshot: s };
        }
        catch { /* No raw upstream error is returned. */ }
    }
    return offline(reason);
}
