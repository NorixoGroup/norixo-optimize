import { createRelayReader } from "./relayClient";
import type { Reader } from "./readModel";
import type { ProjectScope } from "./types";

type Env = Record<string, string | undefined>;
type Fetch = Parameters<typeof createRelayReader>[0]["fetchImpl"];
export type RuntimeConfig =
    | { status: "disabled" | "incomplete" | "invalid"; bindings?: never; reader?: never }
    | { status: "configured"; bindings: Record<ProjectScope, string>; reader: Reader };

// Server route only. No configuration values or raw errors returned to the UI.
// Setting the gate is an operator action after endpoint and registry qualification.
export function resolveControlRuntime(env: Env, fetchImpl: Fetch): RuntimeConfig {
    if (env.STUDIO_CONTROL_READ_ENABLED !== "true") return { status: "disabled" };
    const names = ["STUDIO_CONTROL_READ_ENDPOINT", "STUDIO_CONTROL_APPROVED_ORIGIN",
        "STUDIO_CONTROL_READ_TOKEN", "STUDIO_CONTROL_KARIM_LINA_PROJECT_ID",
        "STUDIO_CONTROL_NOMADE_PROJECT_ID"] as const;
    if (names.some(name => !env[name]?.trim())) return { status: "incomplete" };
    const kl = env.STUDIO_CONTROL_KARIM_LINA_PROJECT_ID!;
    const nomade = env.STUDIO_CONTROL_NOMADE_PROJECT_ID!;
    const projectId = /^[a-z0-9][a-z0-9-]{2,79}$/;
    if (!projectId.test(kl) || !projectId.test(nomade) || kl === nomade) return { status: "invalid" };
    try {
        const reader = createRelayReader({
            endpoint: env.STUDIO_CONTROL_READ_ENDPOINT!,
            approvedOrigin: env.STUDIO_CONTROL_APPROVED_ORIGIN!,
            token: env.STUDIO_CONTROL_READ_TOKEN!,
            fetchImpl,
        });
        return { status: "configured", bindings: { "karim-lina": kl, nomade }, reader };
    } catch {
        return { status: "invalid" };
    }
}
