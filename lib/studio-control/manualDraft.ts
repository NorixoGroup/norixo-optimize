import { validMetric } from "./validate";
import { PROVIDER_IDS, type Metric, type ProviderId } from "./types";
import { unknownMetric } from "./providerCatalog";
// Ephemeral input validation only. The caller cannot persist, authorize or sync a balance.
export function prepareManualDraft(input: {
    provider: ProviderId;
    value: string;
    date: string;
    unit: Metric["unit"];
    expiryLocal: string;
    threshold: string;
}, now = Date.now()) {
    const metric: Metric = { ...unknownMetric(input.unit), value: input.value.trim() ? Number(input.value) : null, provenance: "manual", observedAt: input.date, expiryLocal: input.expiryLocal || null };
    const threshold = input.threshold.trim() ? Number(input.threshold) : null;
    if (!PROVIDER_IDS.includes(input.provider) || !validMetric(metric) || Date.parse(input.date) > now || (threshold !== null && (!Number.isFinite(threshold) || threshold < 0)))
        return null;
    if (["kling-web", "elevenlabs-creative"].includes(input.provider) && input.unit !== "credits")
        return null;
    if (input.provider === "pexels" && input.unit !== "requests")
        return null;
    return { provider: input.provider, metric, threshold, persisted: false as const, spendAuthorized: false as const };
}
