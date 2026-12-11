import type { ProviderId, Metric, MetricName } from "./types";
export const PROVIDERS: {
    id: ProviderId;
    name: string;
    account: string;
    recharge: string | null;
    note: string;
}[] = [
    { id: "openai-api", name: "OpenAI API", account: "https://platform.openai.com/", recharge: null, note: "Accès à la facturation distinct de la génération." },
    { id: "anthropic-api", name: "Anthropic API", account: "https://platform.claude.com/", recharge: null, note: "Un solde manuel ne prouve pas une authentification API valide." },
    { id: "fal-api", name: "FAL AI", account: "https://fal.ai/dashboard", recharge: null, note: "Solde lu avec une clé de supervision distincte de la clé de génération." },
    { id: "topview-api-router", name: "TopView AI", account: "https://platform.topview.ai/billing", recharge: null, note: "Portefeuille API en USD, distinct des crédits du site Web." },
    { id: "kling-api", name: "Kling API", account: "https://kling.ai/", recharge: null, note: "Les crédits du site Web ne sont pas un solde API vérifié." },
    { id: "kling-web", name: "Kling Web", account: "https://kling.ai/", recharge: null, note: "Compte Web distinct ; aucune autorisation de dépense API." },
    { id: "elevenlabs-api", name: "ElevenLabs API", account: "https://elevenlabs.io/app", recharge: null, note: "Quota et droits ElevenAPI à qualifier." },
    { id: "elevenlabs-creative", name: "ElevenLabs Creative", account: "https://elevenlabs.io/app", recharge: null, note: "Crédits Creative distincts du quota API ; droits commerciaux à clarifier." },
    { id: "google-ai", name: "Google AI", account: "https://aistudio.google.com/", recharge: "https://aistudio.google.com/billing", note: "Facultatif ; distinct de la connexion YouTube." },
    { id: "pexels", name: "Pexels", account: "https://www.pexels.com/api/", recharge: null, note: "Quotas de requêtes ; recharge monétaire non applicable." },
];
export const METRIC_LABELS: Record<MetricName, string> = { balance: "Solde disponible", credits: "Crédits restants", consumption: "Consommation", tokens: "Tokens", requests: "Requêtes", quota: "Quota", daily_spend: "Dépenses du jour", monthly_spend: "Dépenses du mois" };
export function unknownMetric(unit: Metric["unit"] = "USD"): Metric { return { value: null, unit, provenance: "unknown", observedAt: null, validUntil: null, expiresAt: null, expiryLocal: null, expiryTimezone: null }; }
