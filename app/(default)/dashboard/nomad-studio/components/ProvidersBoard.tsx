"use client";
import { useState, type ReactNode } from "react";
import { PROVIDERS, unknownMetric } from "@/lib/studio-control/providerCatalog";
import { type ProviderObservation, type Metric, type ProviderId } from "@/lib/studio-control/types";
import { connectionBadge, findProvider, formatAge, formatAmount, formatInstant, freshnessBadge, lowBalanceBadge } from "@/lib/studio-control/presentation";
import { prepareManualDraft } from "@/lib/studio-control/manualDraft";
import { useNow } from "../useStudioControl";
import { Panel } from "./shared/Panel";
import { StatusBadge } from "./shared/StatusBadge";
import { BUTTON_DARK, FOCUS_RING, KICKER, TOUCH_TARGET } from "./shared/styles";
const inputStyle = `w-full rounded-xl border border-slate-300 bg-white p-2.5 text-sm ${FOCUS_RING}`;
const provenance = { api: "API", manual: "Manuelle", estimated: "Estimée", unknown: "Inconnue" };
const FEATURED: ProviderId[] = ["topview-api-router", "fal-api"];
export function MetricValue({ metric, now, size = "base" }: {
    metric: Metric;
    now: number;
    size?: "base" | "large";
}) {
    const badge = freshnessBadge(metric, now);
    return <div><p className={size === "large" ? "text-4xl font-semibold tracking-tight text-slate-950" : "text-lg font-semibold text-slate-950"}>{metric.value === null ? "—" : formatAmount(metric.value, metric.unit)}</p>
      {metric.value === null ? <p className="text-xs text-slate-600">Inconnue : aucune donnée reçue</p> : <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-slate-600"><StatusBadge tone={badge.tone}>{badge.label}</StatusBadge><span>{provenance[metric.provenance]}</span>{metric.observedAt ? <span>relevé {formatAge(metric.observedAt, now)}</span> : null}</div>}
      {metric.expiresAt || metric.expiryLocal ? <p className="text-xs text-slate-600">Expiration : {metric.expiresAt ?? `${metric.expiryLocal} · fuseau non confirmé`}</p> : null}</div>;
}
function Field({ label, children }: { label: string; children: ReactNode }) {
    return <div className="min-w-0 rounded-xl border border-slate-200 bg-white/70 p-3"><dt className="text-xs font-semibold text-slate-600">{label}</dt><dd className="mt-1 text-sm text-slate-900">{children}</dd></div>;
}
function Unavailable({ value, reason }: { value: string; reason: string }) {
    return <><p className="font-semibold text-slate-700">{value}</p><p className="text-xs text-slate-600">{reason}</p></>;
}
function Mark({ id }: { id: ProviderId }) {
    // Logo officiel TopView (favicon publié par la plateforme) ; FAL sans logo embarqué : monogramme neutre.
    return id === "topview-api-router"
        // eslint-disable-next-line @next/next/no-img-element
        ? <img src="/studio-control/topview.png" alt="" width={44} height={44} className="h-11 w-11 rounded-xl"/>
        : <span aria-hidden="true" className="flex h-11 w-11 items-center justify-center rounded-xl bg-slate-900 text-sm font-bold text-white">fal</span>;
}
function FeaturedCard({ id, observations, now }: { id: ProviderId; observations: ProviderObservation[] | null; now: number }) {
    const catalog = PROVIDERS.find(p => p.id === id)!;
    const provider = findProvider(observations, id);
    const metric = (name: keyof ProviderObservation["metrics"]) => provider?.metrics[name] ?? unknownMetric("USD");
    const connection = connectionBadge(observations, id);
    const alert = lowBalanceBadge(provider, now);
    const topview = id === "topview-api-router";
    const balance = metric("balance");
    return <section aria-labelledby={`card-${id}`} data-provider={id} className="nk-card nk-border nk-card-lg min-w-0 p-5 md:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3"><div className="flex items-center gap-3"><Mark id={id}/><div><h2 id={`card-${id}`} className="text-lg font-semibold tracking-tight text-slate-950">{catalog.name}</h2><p className="text-xs text-slate-600">{catalog.note}</p></div></div><StatusBadge tone={connection.tone}>{connection.label}</StatusBadge></div>
      <div className="mt-5"><p className={KICKER}>Solde disponible</p><div className="mt-1"><MetricValue metric={balance} now={now} size="large"/></div>{balance.validUntil ? <p className="mt-1 text-xs text-slate-600">Valable jusqu’au {formatInstant(balance.validUntil)} (Paris)</p> : null}</div>
      <dl className="mt-5 grid gap-3 sm:grid-cols-2">
        <Field label="Dépenses du jour (UTC)">{topview ? <MetricValue metric={metric("daily_spend")} now={now}/> : <Unavailable value="Inconnues" reason="Aucune source FAL ne les fournit"/>}</Field>
        <Field label="Dépenses du mois (UTC)">{topview ? <MetricValue metric={metric("monthly_spend")} now={now}/> : <Unavailable value="Inconnues" reason="Aucune source FAL ne les fournit"/>}</Field>
        <Field label="Dernière synchronisation">{provider?.lastSyncAt ? <><p className="font-semibold">{formatInstant(provider.lastSyncAt)}</p><p className="text-xs text-slate-600">{formatAge(provider.lastSyncAt, now)}</p></> : <Unavailable value="Inconnue" reason="Aucune collecte réussie reçue"/>}</Field>
        <Field label="Alerte solde faible"><StatusBadge tone={alert.tone}>{alert.label}</StatusBadge><p className="mt-1 text-xs text-slate-600">{alert.detail}</p></Field>
      </dl>
      {topview ? <dl className="mt-3 grid gap-3 sm:grid-cols-2">
        <Field label="Crédits et consommation de crédits"><Unavailable value="Non applicable" reason="Portefeuille en USD, sans crédits"/></Field>
        <Field label="Coût par vidéo, nombre de vidéos, coût par projet"><Unavailable value="Non disponible" reason="Absent du contrat studio-control.v1"/></Field>
      </dl> : null}
      <a href={catalog.account} target="_blank" rel="noopener noreferrer" className={`mt-4 inline-flex items-center rounded-full border border-slate-300 px-4 text-sm font-semibold ${TOUCH_TARGET} ${FOCUS_RING}`}>{topview ? "Facturation TopView officielle" : "Compte FAL officiel"} ↗</a>
    </section>;
}
function ManualDraft() {
    const now = useNow();
    const [provider, setProvider] = useState<ProviderId>("openai-api");
    const [value, setValue] = useState("");
    const [date, setDate] = useState("");
    const [unit, setUnit] = useState<Metric["unit"]>("USD");
    const [expiry, setExpiry] = useState("");
    const [threshold, setThreshold] = useState("");
    const [draft, setDraft] = useState<Metric | null>(null);
    const [error, setError] = useState<string | null>(null);
    function prepare() { const prepared = prepareManualDraft({ provider, value, date, unit, expiryLocal: expiry, threshold }); if (!prepared) {
        setError("Vérifiez la valeur, l’unité du compte, les dates et le seuil. Kling Web et ElevenCreative utilisent des crédits ; Pexels utilise des requêtes.");
        setDraft(null);
        return;
    } setError(null); setDraft(prepared.metric); }
    return <details className="rounded-2xl border border-slate-200 bg-white/70 p-4"><summary className={`cursor-pointer text-sm font-semibold ${FOCUS_RING}`}>Préparer un relevé manuel (brouillon local, non enregistré)</summary>
      <div className="mt-4"><Panel title="Préparer un relevé manuel" description="Brouillon local uniquement : aucun enregistrement, aucune synchronisation et aucune autorisation de dépense. Le registre financier moteur reste l’autorité."><form onSubmit={e => { e.preventDefault(); prepare(); }} className="grid gap-4 sm:grid-cols-2"><label className="text-sm">Fournisseur<select className={inputStyle} value={provider} onChange={e => { setProvider(e.target.value as ProviderId); setDraft(null); setValue(""); setDate(""); setExpiry(""); setThreshold(""); setUnit(["kling-web", "elevenlabs-creative"].includes(e.target.value) ? "credits" : e.target.value === "pexels" ? "requests" : "USD"); }}>{PROVIDERS.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label><label className="text-sm">Valeur<input className={inputStyle} type="number" min="0" step="any" value={value} onChange={e => { setValue(e.target.value); setDraft(null); }} required/></label><label className="text-sm">Unité<select className={inputStyle} value={unit} onChange={e => { setUnit(e.target.value as Metric["unit"]); setDraft(null); }}>{["USD", "EUR", "credits", "characters", "tokens", "requests"].map(u => <option key={u}>{u}</option>)}</select></label><label className="text-sm">Date du relevé<input className={inputStyle} type="date" value={date} onChange={e => { setDate(e.target.value); setDraft(null); }} required/></label><label className="text-sm">Expiration affichée (fuseau non confirmé)<input className={inputStyle} type="date" value={expiry} onChange={e => { setExpiry(e.target.value); setDraft(null); }}/></label><label className="text-sm">Seuil d’alerte souhaité (brouillon, même unité)<input className={inputStyle} type="number" min="0" step="any" value={threshold} onChange={e => setThreshold(e.target.value)} placeholder="Aucun seuil imposé"/></label><div className="flex flex-wrap gap-3 sm:col-span-2"><button className={BUTTON_DARK} type="submit">Vérifier le brouillon</button></div></form>{error ? <p role="alert" className="mt-3 text-sm text-rose-800">{error}</p> : null}{draft ? <div className="mt-4 rounded-xl border border-amber-300 p-4"><p className="font-semibold">Brouillon · {PROVIDERS.find(x => x.id === provider)?.name}</p><MetricValue now={now} metric={draft}/><p className="text-xs text-slate-600">Seuil proposé : {threshold || "non renseigné"}. Non appliqué ; brouillon perdu en quittant cet espace.</p></div> : null}</Panel></div></details>;
}
export function ProvidersBoard({ observations, now: fixedNow }: {
    observations: ProviderObservation[] | null;
    now?: number;
}) {
    const liveNow = useNow();
    const now = fixedNow ?? liveNow;
    return <div className="space-y-6">
      <div className="grid gap-4 xl:grid-cols-2">{FEATURED.map(id => <FeaturedCard key={id} id={id} observations={observations} now={now}/>)}</div>
      <Panel title="Autres fournisseurs" description="Sans donnée authentique, un fournisseur reste inconnu : aucune valeur n’est déduite.">
        <ul className="divide-y divide-slate-200">{PROVIDERS.filter(p => !FEATURED.includes(p.id)).map(p => { const o = findProvider(observations, p.id); const badge = connectionBadge(observations, p.id); return <li key={p.id} data-provider={p.id} className="flex flex-wrap items-center justify-between gap-3 py-3"><div className="min-w-0 flex-1 basis-48"><p className="text-sm font-semibold text-slate-950">{p.name}</p><p className="text-xs text-slate-600">{p.note}</p></div>{o && o.metrics.balance.value !== null ? <MetricValue metric={o.metrics.balance} now={now}/> : <p className="text-sm text-slate-600">Solde inconnu</p>}<StatusBadge tone={badge.tone}>{badge.label}</StatusBadge><a href={p.account} target="_blank" rel="noopener noreferrer" className={`inline-flex items-center rounded-full border border-slate-300 px-3 text-sm ${TOUCH_TARGET} ${FOCUS_RING}`}>Compte ↗</a></li>; })}</ul>
      </Panel>
      <ManualDraft/>
    </div>;
}
