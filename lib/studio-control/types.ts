export const PROJECT_SCOPES = ["karim-lina", "nomade"] as const;
export type ProjectScope = (typeof PROJECT_SCOPES)[number];
// Display scopes are not invented registry IDs. Binding requires engine evidence.
export const PROJECTS = {
    "karim-lina": { label: "KARIM & LINA", canonicalId: null, channelId: null },
    nomade: { label: "Les Découvertes du Nomade", canonicalId: null, channelId: "nomade" },
} as const;
export const PROVIDER_IDS = ["openai-api", "anthropic-api", "fal-api", "topview-api-router", "kling-api", "kling-web", "elevenlabs-api", "elevenlabs-creative", "google-ai", "pexels"] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];
export const METRICS = ["balance", "credits", "consumption", "tokens", "requests", "quota", "daily_spend", "monthly_spend"] as const;
export type MetricName = (typeof METRICS)[number];
export type Unit = "USD" | "EUR" | "credits" | "tokens" | "requests" | "characters";
export type Metric = {
    value: number | null;
    unit: Unit;
    provenance: "api" | "manual" | "estimated" | "unknown";
    observedAt: string | null;
    validUntil: string | null;
    expiresAt: string | null;
    // Preserve the supplier's displayed clock when timezone is not established.
    expiryLocal: string | null;
    expiryTimezone: "UTC" | "Europe/Paris" | null;
};
export type ProviderObservation = {
    id: ProviderId;
    connection: "verified_read" | "unavailable" | "denied" | "unknown";
    apiPermission: "read" | "denied" | "unverified";
    subscription: "standard" | "free" | "tier_1" | "pay_as_you_go" | "other" | null;
    lastSyncAt: string | null;
    lowBalanceThreshold: number | null;
    metrics: Record<MetricName, Metric>;
};
export type Mission = {
    id: string;
    projectId: string;
    nativeKind: "c4" | "relay" | "production";
    nativeState: "pending" | "queued" | "running" | "completed" | "succeeded" | "failed" | "timeout" | "rejected";
    quality: "PASS" | "REVIEW_REQUIRED" | "FAIL" | "OWNER_REJECTED" | null;
};
export type Snapshot = {
    schema: "studio-control.v1";
    scope: ProjectScope;
    projectId: string;
    revision: string;
    observedAt: string;
    validUntil: string;
    capabilities: {
        readProviders: boolean;
        readMissions: boolean;
        production: false;
        publication: false;
        spending: false;
    };
    providers: ProviderObservation[] | null;
    missions: Mission[] | null;
};
export type ReadState = {
    scope: ProjectScope;
    connectivity: "online" | "offline";
    freshness: "fresh" | "stale" | "unknown";
    reason: "not_configured" | "project_unbound" | "unavailable" | "invalid_snapshot" | "access_denied" | null;
    snapshot: Snapshot | null;
};
export function isProjectScope(value: unknown): value is ProjectScope {
    return typeof value === "string" && (PROJECT_SCOPES as readonly string[]).includes(value);
}
