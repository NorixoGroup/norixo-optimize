import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveControlRuntime } from "../runtime";
import { controlHttp } from "../http";

const env = {
    STUDIO_CONTROL_READ_ENABLED: "true",
    STUDIO_CONTROL_READ_ENDPOINT: "https://supervision.example.invalid/read",
    STUDIO_CONTROL_APPROVED_ORIGIN: "https://supervision.example.invalid",
    STUDIO_CONTROL_READ_TOKEN: "SYNTHETIC_TEST_ONLY_0000000000000000",
    STUDIO_CONTROL_KARIM_LINA_PROJECT_ID: "synthetic-kl",
    STUDIO_CONTROL_NOMADE_PROJECT_ID: "synthetic-nomade",
};
process.env.ADMIN_EMAILS = "admin@example.invalid";
const authenticate = async () => ({ user: { email: "admin@example.invalid", email_confirmed_at: "2026-01-01T00:00:00Z" }, error: null });
const noFetch = async (): Promise<Response> => { throw new Error("unexpected_network"); };

test("runtime stays disabled unless the exact gate is set", () => {
    for (const gate of [undefined, "false", "1", "TRUE"]) {
        assert.deepEqual(resolveControlRuntime({ ...env, STUDIO_CONTROL_READ_ENABLED: gate }, noFetch), { status: "disabled" });
    }
});
test("missing configuration never installs partial project bindings", () => {
    for (const key of Object.keys(env).filter(key => key !== "STUDIO_CONTROL_READ_ENABLED")) {
        assert.deepEqual(resolveControlRuntime({ ...env, [key]: "" }, noFetch), { status: "incomplete" });
    }
});
test("runtime rejects invalid or duplicate registry IDs", () => {
    for (const id of ["synthetic-nomade", "UC_YouTube", "../project", " has spaces "]) {
        assert.deepEqual(resolveControlRuntime({ ...env, STUDIO_CONTROL_KARIM_LINA_PROJECT_ID: id }, noFetch), { status: "invalid" });
    }
});
test("transport configuration errors are contained without exposing values", () => {
    for (const endpoint of ["http://supervision.example.invalid/read", "https://other.example.invalid/read", "https://supervision.example.invalid/read?secret=x"]) {
        assert.deepEqual(resolveControlRuntime({ ...env, STUDIO_CONTROL_READ_ENDPOINT: endpoint }, noFetch), { status: "invalid" });
    }
});
test("configured runtime preserves ADMIN and write boundaries before transport", async () => {
    let calls = 0;
    const config = resolveControlRuntime(env, async () => { calls++; return Response.json({}); });
    assert.equal(config.status, "configured");
    if (config.status !== "configured") throw new Error("configuration_failed");
    const request = (method = "GET", query = "nomade") => new Request(`https://admin.example.invalid/api/admin/studio-control?project=${query}`, { method });
    assert.equal((await controlHttp(request(), { ...config, authenticate: async () => ({ user: null, error: null }) })).status, 401);
    assert.equal((await controlHttp(request(), { ...config, authenticate: async () => ({ user: { email: "other@example.invalid", email_confirmed_at: "2026-01-01T00:00:00Z" }, error: null }) })).status, 403);
    assert.equal((await controlHttp(request("POST"), { ...config, authenticate })).status, 423);
    assert.equal((await controlHttp(request("GET", "invalid"), { ...config, authenticate })).status, 400);
    assert.equal(calls, 0);
});
test("runtime sends each explicit binding and validates both returned project scopes", async () => {
    const calls: string[] = [];
    const config = resolveControlRuntime(env, async (url, init) => {
        calls.push(url);
        const target = new URL(url);
        assert.equal(init.method, "GET");
        assert.equal((init.headers as Record<string, string>).authorization, `Bearer ${env.STUDIO_CONTROL_READ_TOKEN}`);
        return Response.json({ schema: "studio-control.v1", scope: target.searchParams.get("scope"), projectId: target.searchParams.get("project_id"), revision: "synthetic", observedAt: new Date(Date.now() - 1000).toISOString(), validUntil: new Date(Date.now() + 60000).toISOString(), capabilities: { readProviders: false, readMissions: false, production: false, publication: false, spending: false }, providers: null, missions: null });
    });
    assert.equal(config.status, "configured");
    if (config.status !== "configured") throw new Error("configuration_failed");
    for (const scope of ["karim-lina", "nomade"] as const) {
        const body = await (await controlHttp(new Request(`https://admin.example.invalid/api/admin/studio-control?project=${scope}`), { ...config, authenticate })).json();
        assert.equal(body.connectivity, "online");
        assert.equal(body.snapshot.projectId, config.bindings[scope]);
        assert.equal(new URL(calls.at(-1)!).searchParams.get("project_id"), config.bindings[scope]);
    }
    assert.equal(calls.length, 2);
});
test("configured runtime does not make an unavailable upstream look online", async () => {
    const config = resolveControlRuntime(env, noFetch);
    assert.equal(config.status, "configured");
    if (config.status !== "configured") throw new Error("configuration_failed");
    const body = await (await controlHttp(new Request("https://admin.example.invalid/api/admin/studio-control?project=nomade"), { ...config, authenticate })).json();
    assert.equal(body.reason, "unavailable");
    assert.equal(body.snapshot, null);
});
