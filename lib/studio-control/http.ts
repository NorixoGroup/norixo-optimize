import { adminStatus, type Authenticate } from "./access";
import { readControl, type Reader, type SnapshotCache } from "./readModel";
import { isProjectScope, PROJECTS, type ProjectScope } from "./types";
export function json(body: unknown, status = 200) { return Response.json(body, { status, headers: { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" } }); }
export async function controlHttp(request: Request, deps: {
    authenticate: Authenticate;
    bindings?: Partial<Record<ProjectScope, string>>;
    reader?: Reader;
    cache?: SnapshotCache;
}) {
    const denied = await adminStatus(deps.authenticate);
    if (denied)
        return json({ error: denied === 401 ? "unauthorized" : "forbidden" }, denied);
    if (request.method !== "GET")
        return json({ error: "operations_disabled" }, 423);
    const params = new URL(request.url).searchParams;
    if ([...params.keys()].some(k => k !== "project") || params.getAll("project").length !== 1 || !isProjectScope(params.get("project")))
        return json({ error: "invalid_project" }, 400);
    const scope = params.get("project") as ProjectScope;
    return json(await readControl({ scope, projectId: deps.bindings?.[scope] ?? PROJECTS[scope].canonicalId, reader: deps.reader, cache: deps.cache }));
}
