import { METRICS, PROVIDER_IDS, isProjectScope, type Metric, type Snapshot } from "./types";
const obj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
function keys(v: unknown, names: string[]): v is Record<string, unknown> {
    return obj(v) && Object.keys(v).length === names.length && names.every(k => Object.hasOwn(v, k));
}
const one = (v: unknown, values: readonly unknown[]) => values.includes(v);
export const instant = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(v) && Number.isFinite(Date.parse(v)) && new Date(v).toISOString().slice(0, 19) === v.slice(0, 19);
const dateOnly = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && Number.isFinite(Date.parse(v)) && new Date(v).toISOString().slice(0, 10) === v;
const nullableInstant = (v: unknown) => v === null || instant(v);
const number = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0;
// Tolerated forward clock skew between the producer (VPS) and this reader, applied ONLY to the `observedAt` future check
// (snapshot and metrics). It never extends validUntil/expiresAt or freshness: those stay compared with the reader's real clock.
export const SKEW_MS = 30_000;
const id = (v: unknown): v is string => typeof v === "string" && /^[a-z0-9][a-z0-9_-]{0,95}$/i.test(v);
export function validMetric(v: unknown): v is Metric {
    if (!keys(v, ["value", "unit", "provenance", "observedAt", "validUntil", "expiresAt", "expiryLocal", "expiryTimezone"]))
        return false;
    if (!one(v.unit, ["USD", "EUR", "credits", "tokens", "requests", "characters"]) || !one(v.provenance, ["api", "manual", "estimated", "unknown"]))
        return false;
    if (!nullableInstant(v.validUntil) || !nullableInstant(v.expiresAt) || !one(v.expiryTimezone, [null, "UTC", "Europe/Paris"]))
        return false;
    if (v.expiryLocal !== null && (typeof v.expiryLocal !== "string" || !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2})?$/.test(v.expiryLocal)))
        return false;
    if (typeof v.expiryLocal === "string" && !(dateOnly(v.expiryLocal) || instant(`${v.expiryLocal}Z`)))
        return false;
    if (v.expiryLocal === null && v.expiryTimezone !== null)
        return false;
    if (v.provenance === "unknown")
        return v.value === null && v.observedAt === null && v.validUntil === null && v.expiresAt === null && v.expiryLocal === null;
    if (!number(v.value) || !(instant(v.observedAt) || (v.provenance === "manual" && dateOnly(v.observedAt))))
        return false;
    return v.validUntil === null || Date.parse(v.validUntil as string) >= Date.parse(v.observedAt as string);
}
export function validateSnapshot(value: unknown, expected: {
    scope: string;
    projectId: string;
}, now = Date.now()): Snapshot | null {
    if (!keys(value, ["schema", "scope", "projectId", "revision", "observedAt", "validUntil", "capabilities", "providers", "missions"]))
        return null;
    if (value.schema !== "studio-control.v1" || !isProjectScope(value.scope) || value.scope !== expected.scope || value.projectId !== expected.projectId || !id(value.projectId) || !id(value.revision))
        return null;
    if (!instant(value.observedAt) || !instant(value.validUntil) || Date.parse(value.observedAt) > now + SKEW_MS || Date.parse(value.validUntil) < Date.parse(value.observedAt))
        return null;
    const c = value.capabilities;
    if (!keys(c, ["readProviders", "readMissions", "production", "publication", "spending"]) || typeof c.readProviders !== "boolean" || typeof c.readMissions !== "boolean" || c.production !== false || c.publication !== false || c.spending !== false)
        return null;
    if (value.providers !== null) {
        if (!c.readProviders || !Array.isArray(value.providers) || value.providers.length > PROVIDER_IDS.length)
            return null;
        const seen = new Set();
        for (const p of value.providers) {
            if (!keys(p, ["id", "connection", "apiPermission", "subscription", "lastSyncAt", "lowBalanceThreshold", "metrics"]) || !one(p.id, PROVIDER_IDS) || seen.has(p.id))
                return null;
            seen.add(p.id);
            if (!one(p.connection, ["verified_read", "unavailable", "denied", "unknown"]) || !one(p.apiPermission, ["read", "denied", "unverified"]) || !one(p.subscription, [null, "standard", "free", "tier_1", "pay_as_you_go", "other"]) || !nullableInstant(p.lastSyncAt) || !(p.lowBalanceThreshold === null || number(p.lowBalanceThreshold)))
                return null;
            if (!keys(p.metrics, [...METRICS]) || !Object.values(p.metrics).every(validMetric))
                return null;
            for (const m of Object.values(p.metrics) as Metric[])
                if (m.observedAt && Date.parse(m.observedAt) > now + SKEW_MS)
                    return null;
        }
    }
    if (value.missions !== null) {
        if (!c.readMissions || !Array.isArray(value.missions) || value.missions.length > 200)
            return null;
        const seen = new Set();
        for (const m of value.missions) {
            if (!keys(m, ["id", "projectId", "nativeKind", "nativeState", "quality"]) || typeof m.id !== "string" || !/^(?:mission|rel|prod)-[a-zA-Z0-9-]{1,90}$/.test(m.id) || seen.has(m.id) || m.projectId !== expected.projectId || !one(m.nativeKind, ["c4", "relay", "production"]) || !one(m.nativeState, ["pending", "queued", "running", "completed", "succeeded", "failed", "timeout", "rejected"]) || !one(m.quality, [null, "PASS", "REVIEW_REQUIRED", "FAIL", "OWNER_REJECTED"]))
                return null;
            if ((m.nativeKind === "c4" && !m.id.startsWith("mission-")) || (m.nativeKind === "relay" && !m.id.startsWith("rel-")) || (m.nativeKind === "production" && !m.id.startsWith("prod-")))
                return null;
            seen.add(m.id);
        }
    }
    // Closed schema, no raw error, credential, path, arbitrary URL or narrative field.
    return structuredClone(value) as Snapshot;
}
export function metricStatus(metric: Metric, now = Date.now()): "unknown" | "expired" | "expiry_unconfirmed" | "stale" | "current" {
    if (metric.value === null)
        return "unknown";
    if (metric.expiresAt && Date.parse(metric.expiresAt) <= now)
        return "expired";
    if (metric.expiryLocal && !metric.expiresAt)
        return "expiry_unconfirmed";
    if (!metric.validUntil || Date.parse(metric.validUntil) <= now)
        return "stale";
    return "current";
}
export function lowBalance(metric: Metric, threshold: number | null, now = Date.now()): boolean | null {
    if (threshold === null || !Number.isFinite(threshold) || threshold < 0 || metricStatus(metric, now) !== "current" || metric.provenance === "estimated" || metric.value === null)
        return null;
    return metric.value < threshold;
}
