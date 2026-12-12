import type { Reader } from "./readModel";
// Preparation only: caller must inject transport AND an approved endpoint descriptor.
// No environment fallback, default host, global fetch or production route wiring.
export function createRelayReader(input: {
    endpoint: string;
    approvedOrigin: string;
    token: string;
    fetchImpl: (url: string, init: RequestInit) => Promise<Response>;
}): Reader {
    const url = new URL(input.endpoint), approved = new URL(input.approvedOrigin);
    if (url.protocol !== "https:" || approved.protocol !== "https:" || url.origin !== approved.origin || approved.pathname !== "/" || approved.search || approved.hash || approved.username || approved.password || url.username || url.password || url.search || url.hash || /^(localhost|127\.|0\.|\[|169\.254\.|10\.|192\.168\.)/.test(url.hostname) || /^172\.(1[6-9]|2[0-9]|3[01])\./.test(url.hostname) || !/^[A-Za-z0-9._~-]{32,200}$/.test(input.token))
        throw new Error("relay_configuration_invalid");
    const endpoint = url.toString();
    return async (scope, projectId) => {
        const target = new URL(endpoint);
        target.searchParams.set("scope", scope);
        target.searchParams.set("project_id", projectId);
        const response = await input.fetchImpl(target.toString(), { method: "GET", headers: { authorization: `Bearer ${input.token}`, accept: "application/json" }, redirect: "error", cache: "no-store", signal: AbortSignal.timeout(3000) });
        if (!response.ok || response.redirected || !response.headers.get("content-type")?.includes("application/json"))
            throw new Error("relay_unavailable");
        const reader = response.body?.getReader();
        if (!reader)
            throw new Error("relay_empty");
        let size = 0;
        const chunks: Uint8Array[] = [];
        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done)
                    break;
                size += value.length;
                if (size > 262144)
                    throw new Error("relay_response_limit");
                chunks.push(value);
            }
        }
        finally {
            await reader.cancel();
        }
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const c of chunks) {
            bytes.set(c, offset);
            offset += c.length;
        }
        return JSON.parse(new TextDecoder().decode(bytes));
    };
}
