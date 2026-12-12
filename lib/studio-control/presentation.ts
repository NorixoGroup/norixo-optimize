// Mise en forme des observations. Règle : une donnée absente n'est jamais un zéro, et quatre états restent distincts —
// inconnue, périmée, non applicable, non configurée.
import { metricStatus } from "./validate";
import type { Metric, ProviderId, ProviderObservation } from "./types";

export type Tone = "green" | "amber" | "rose" | "slate" | "blue";
export type Badge = { label: string; tone: Tone };

export function formatAmount(value: number, unit: Metric["unit"]) {
    const money = unit === "USD" || unit === "EUR";
    return `${new Intl.NumberFormat("fr-FR", money ? { minimumFractionDigits: 2, maximumFractionDigits: 4 } : {}).format(value)} ${unit}`;
}
export function formatInstant(iso: string) {
    return new Intl.DateTimeFormat("fr-FR", { timeZone: "Europe/Paris", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }).format(new Date(iso));
}
export function formatAge(iso: string, now: number) {
    const seconds = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
    if (seconds < 60) return "à l’instant";
    if (seconds < 3600) return `il y a ${Math.floor(seconds / 60)} min`;
    if (seconds < 86400) return `il y a ${Math.floor(seconds / 3600)} h`;
    return `il y a ${Math.floor(seconds / 86400)} j`;
}
export function freshnessBadge(metric: Metric | undefined, now: number): Badge {
    const status = metric ? metricStatus(metric, now) : "unknown";
    if (status === "current") return { label: "À jour", tone: "green" };
    if (status === "stale") return { label: "Périmée", tone: "amber" };
    if (status === "expired") return { label: "Expirée", tone: "rose" };
    if (status === "expiry_unconfirmed") return { label: "Expiration à confirmer", tone: "amber" };
    return { label: "Inconnue", tone: "slate" };
}
// `observations` null = aucune vue exploitable : on ne sait rien (ce n'est pas « non configuré »).
export function findProvider(observations: ProviderObservation[] | null, id: ProviderId) {
    return observations?.find(p => p.id === id);
}
export function connectionBadge(observations: ProviderObservation[] | null, id: ProviderId): Badge {
    if (!observations) return { label: "État inconnu", tone: "slate" };
    const provider = findProvider(observations, id);
    if (!provider) return { label: "Non raccordé", tone: "slate" };
    if (provider.connection === "verified_read") return { label: "Lecture vérifiée", tone: "green" };
    if (provider.connection === "unavailable") return { label: "Collecte en échec", tone: "amber" };
    if (provider.connection === "denied") return { label: "Accès refusé", tone: "rose" };
    return { label: provider.lastSyncAt ? "Connexion inconnue" : "Non configuré", tone: "slate" };
}
export function lowBalanceBadge(provider: ProviderObservation | undefined, now: number): Badge & { detail: string } {
    if (!provider) return { label: "Inconnue", tone: "slate", detail: "Aucune observation" };
    const threshold = provider.lowBalanceThreshold, balance = provider.metrics.balance;
    if (threshold === null) return { label: "Non configuré", tone: "slate", detail: "Aucun seuil défini côté moteur" };
    const limit = `Seuil : ${formatAmount(threshold, balance.unit)}`;
    if (balance.value === null || balance.provenance === "estimated" || metricStatus(balance, now) !== "current")
        return { label: "Non évaluable", tone: "amber", detail: `${limit} · solde absent ou périmé` };
    return balance.value < threshold ? { label: "Solde faible", tone: "rose", detail: limit } : { label: "Au-dessus du seuil", tone: "green", detail: limit };
}
