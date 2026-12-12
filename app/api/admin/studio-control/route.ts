import { NextRequest } from "next/server";
import { createRequestSupabaseClient } from "@/lib/server/routeAuth";
import { controlHttp } from "@/lib/studio-control/http";
import { resolveControlRuntime } from "@/lib/studio-control/runtime";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
async function handle(request: NextRequest) {
    const config = resolveControlRuntime(process.env, (url, init) => fetch(url, init));
    return controlHttp(request, {
        ...(config.status === "configured" ? { bindings: config.bindings, reader: config.reader } : {}),
        authenticate: async () => {
            const { data, error } = await createRequestSupabaseClient(request).auth.getUser();
            return { user: data.user, error };
        } }); // Network reads still occur only after ADMIN, method and scope checks.
}
export const GET = handle;
export const POST = handle;
