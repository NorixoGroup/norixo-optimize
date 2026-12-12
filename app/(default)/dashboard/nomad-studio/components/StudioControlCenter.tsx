"use client";
import { useState } from "react";
import { PROJECTS, type ProjectScope, type ProviderObservation, type ReadState, type Mission } from "@/lib/studio-control/types";
import { PROVIDERS } from "@/lib/studio-control/providerCatalog";
import { findProvider, formatAge, formatAmount, formatInstant, freshnessBadge, lowBalanceBadge } from "@/lib/studio-control/presentation";
import { useNow, useStudioControl } from "../useStudioControl";
import { EngineSelector } from "./EngineSelector";
import { ProvidersBoard } from "./ProvidersBoard";
import { Panel } from "./shared/Panel";
import { StatusBadge } from "./shared/StatusBadge";
import { FOCUS_RING, TOUCH_TARGET, BUTTON_DARK } from "./shared/styles";
export const STUDIO_SPACES = [
    ["providers", "Fournisseurs IA"], ["overview", "Vue d’ensemble"], ["karim-lina", "KARIM & LINA"], ["nomade", "Les Découvertes du Nomade"], ["budget", "Budget et consommation"], ["productions", "Productions"], ["calendar", "Calendrier"], ["publications", "Publications"], ["statistics", "Statistiques"], ["automation", "Automatisation"], ["supervision", "Supervision"],
] as const;
type Space = (typeof STUDIO_SPACES)[number][0];
type Card = { label: string; value: string; note: string };
function Cards({ cards }: { cards: Card[] }) {
    return <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">{cards.map(c => <div key={c.label} className="nk-card-soft p-4"><p className="text-xs font-semibold text-slate-600">{c.label}</p><p className="mt-2 break-words text-xl font-semibold text-slate-950">{c.value}</p><p className="mt-1 text-xs text-slate-600">{c.note}</p></div>)}</div>;
}
const missing = (label: string, note = "Aucune source raccordée"): Card => ({ label, value: "—", note });
const NAMES = Object.fromEntries(PROVIDERS.map(p => [p.id, p.name])) as Record<string, string>;
// Un solde par fournisseur et par devise : jamais d'addition, la liste est partielle par construction.
export function balanceCards(observations: ProviderObservation[] | null, now: number): Card[] {
    return (["topview-api-router", "fal-api"] as const).map(id => {
        const metric = findProvider(observations, id)?.metrics.balance;
        if (!metric || metric.value === null) return missing(`Solde ${NAMES[id]}`, "Solde inconnu");
        return { label: `Solde ${NAMES[id]}`, value: formatAmount(metric.value, metric.unit), note: `${freshnessBadge(metric, now).label} · relevé ${formatAge(metric.observedAt!, now)}` };
    });
}
function spendCard(observations: ProviderObservation[] | null, name: "daily_spend" | "monthly_spend", label: string, now: number): Card {
    const metric = findProvider(observations, "topview-api-router")?.metrics[name];
    if (!metric || metric.value === null) return missing(label, "Inconnue");
    return { label, value: formatAmount(metric.value, metric.unit), note: `TopView seul, pas un total · ${freshnessBadge(metric, now).label.toLowerCase()}` };
}
export function rechargeCard(observations: ProviderObservation[] | null, now: number): Card {
    const label = "Fournisseurs à recharger";
    const watched = (observations ?? []).filter(p => p.lowBalanceThreshold !== null);
    if (!observations) return missing(label, "Inconnu");
    if (!watched.length) return { label, value: "Non configuré", note: "Aucun seuil d’alerte défini côté moteur" };
    const low = watched.filter(p => lowBalanceBadge(p, now).label === "Solde faible");
    const unsure = watched.filter(p => lowBalanceBadge(p, now).label === "Non évaluable");
    return { label, value: low.length ? low.map(p => NAMES[p.id]).join(", ") : unsure.length ? "Non évaluable" : "Aucun", note: unsure.length ? `${unsure.length} solde(s) absent(s) ou périmé(s)` : "Parmi les seuils configurés" };
}
function PolicyDraft() { return <Panel title="Préparer les paramètres" description="Saisie locale préparatoire, non enregistrée. Aucune valeur commerciale par défaut. Les paramètres effectifs resteront dans le registre moteur."><div className="grid gap-4 sm:grid-cols-2">{["Budget mensuel", "Plafond par jour", "Plafond par production", "Plafond par fournisseur", "Seuil d’alerte", "Nombre maximal de tentatives"].map(label => <label key={label} className="text-sm">{label}<input type="number" min="0" step="any" className={`mt-1 w-full rounded-xl border border-slate-300 p-2.5 ${FOCUS_RING}`} placeholder="Non renseigné"/></label>)}<label className="text-sm">Mode souhaité<select className={`mt-1 w-full rounded-xl border border-slate-300 p-2.5 ${FOCUS_RING}`} defaultValue=""><option value="">Non configuré</option><option>Simulation</option><option>Manuel</option><option>Automatique (non activable)</option></select></label><label className="text-sm">Calendrier éditorial · Europe/Paris<input className={`mt-1 w-full rounded-xl border border-slate-300 p-2.5 ${FOCUS_RING}`} placeholder="Jours et créneaux à définir"/></label></div></Panel>; }
export function ProjectOverview({ state, scope, now }: {
    state: ReadState | null;
    scope: ProjectScope;
    now: number;
}) {
    const observations = state?.snapshot?.providers ?? null;
    return <Panel title={PROJECTS[scope].label} description="La production, la publication et les dépenses restent verrouillées pendant la qualification.">
      <p className="mb-3 text-xs font-semibold text-slate-600">Soldes fournisseurs, communs aux deux projets</p>
      <Cards cards={[...balanceCards(observations, now), missing("Budget mensuel autorisé", "Non configuré"), missing("Coût du projet", "Non disponible (contrat v1)")]}/>
      <p className="mt-4 text-sm text-slate-600">Registre canonique : {state?.snapshot?.projectId ?? "liaison non reçue"}.</p></Panel>;
}
function Missions({ scope, missions }: { scope: ProjectScope; missions: Mission[] | null | undefined }) {
    return <Panel title={`Productions · ${PROJECTS[scope].label}`}><div className="overflow-x-auto"><table className="w-full text-left text-sm"><thead><tr><th className="p-3">Mission</th><th className="p-3">État moteur</th><th className="p-3">Qualité</th></tr></thead><tbody>{missions?.map(m => <tr key={m.id}><td className="break-all p-3">{m.id}</td><td className="p-3">{m.nativeState}</td><td className="p-3">{m.quality ?? "Non évaluée"}</td></tr>)}</tbody></table></div><p className="mt-4 text-sm">{!missions ? "Registre non raccordé : nombre de missions inconnu." : missions.length === 0 ? "Aucune mission dans le snapshot reçu." : "Les états moteur sont conservés. Une mission terminée n’est pas nécessairement publiable."}</p></Panel>;
}
const REASONS: Record<string, string> = {
    not_configured: "Raccordement au moteur non configuré sur ce serveur",
    project_unbound: "Raccordement au moteur non activé sur ce serveur",
    unavailable: "Moteur injoignable",
    invalid_snapshot: "Réponse du moteur refusée (contrat non respecté)",
    access_denied: "Session administrateur expirée ou refusée : reconnectez-vous",
};
export function StatusBanner({ state, busy, now, onReload }: { state: ReadState | null; busy: boolean; now: number; onReload: () => void }) {
    const snapshot = state?.snapshot ?? null;
    const online = state?.connectivity === "online";
    const fresh = !!snapshot && Date.parse(snapshot.validUntil) > now;
    const link = !state ? "Consultation du moteur…" : online ? (fresh ? "Moteur joignable" : "Vue périmée, nouvelle lecture attendue") : REASONS[state.reason ?? "unavailable"];
    const money = (["topview-api-router", "fal-api"] as const).map(id => `${NAMES[id]} : ${freshnessBadge(findProvider(snapshot?.providers ?? null, id)?.metrics.balance, now).label.toLowerCase()}`).join(" · ");
    const calm = online && fresh;
    return <div role="status" className={`rounded-2xl border p-4 text-sm ${calm ? "border-emerald-300 bg-emerald-50 text-emerald-950" : "border-amber-300 bg-amber-50 text-amber-950"}`}>
      <div className="flex flex-wrap items-center justify-between gap-3"><p className="font-semibold">{link}{!online && snapshot ? " — dernière vue reçue conservée" : ""}</p><button type="button" className={BUTTON_DARK} disabled={busy} onClick={onReload}>{busy ? "Consultation…" : "Actualiser"}</button></div>
      <p className="mt-2 text-xs">Soldes (valables 35 min après relevé) — {money}</p>
      <p className="mt-1 text-xs">{snapshot ? `Vue reçue ${formatAge(snapshot.observedAt, now)} (${formatInstant(snapshot.observedAt)} Paris). ` : ""}Actualisation automatique toutes les 60 s tant que l’onglet est visible. Aucune lecture ne déclenche de production ni de dépense.</p>
    </div>;
}
export function StudioControlCenter() {
    const [space, setSpace] = useState<Space>("providers");
    const [scope, setScope] = useState<ProjectScope>("karim-lina");
    const { state, busy, reload } = useStudioControl(scope);
    const now = useNow();
    function select(next: Space) { setSpace(next); if (next === "karim-lina" || next === "nomade")
        setScope(next); }
    const observations = state?.snapshot?.providers ?? null;
    const missions = state?.snapshot?.missions;
    const syncs = (observations ?? []).map(p => p.lastSyncAt).filter((v): v is string => !!v).sort();
    return <div data-studio-surface className="space-y-6 rounded-3xl border border-slate-200 bg-slate-50 p-3 text-slate-900 shadow-lg sm:p-6"><header className="flex flex-wrap items-start justify-between gap-4"><div><p className="text-xs font-semibold uppercase tracking-widest text-slate-600">Studio Control Center</p><h1 className="mt-2 text-2xl font-semibold tracking-tight text-slate-950 md:text-3xl">USINE IA STUDIO</h1><p className="mt-2 text-sm text-slate-700">Deux projets indépendants, une supervision commune.</p></div><StatusBadge tone="slate">Publication automatique désactivée</StatusBadge></header>
 <StatusBanner state={state} busy={busy} now={now} onReload={reload}/>
 <nav aria-label="Espaces USINE IA STUDIO" className="flex flex-wrap gap-2">{STUDIO_SPACES.map(([id, label]) => <button key={id} type="button" aria-pressed={space === id} onClick={() => select(id)} className={`rounded-full border px-3 py-2 text-sm ${TOUCH_TARGET} ${FOCUS_RING} ${space === id ? "border-slate-900 bg-slate-900 text-white" : "border-slate-300 bg-white text-slate-800"}`}>{label}</button>)}</nav>
 {space === "overview" || space === "productions" ? <EngineSelector selected={scope === "nomade" ? "documentary" : "karim-lina"} onSelect={v => setScope(v === "documentary" ? "nomade" : "karim-lina")}/> : null}
 <div key={`${space}:${scope}`} className="space-y-6">
 {space === "providers" ? <ProvidersBoard observations={observations}/> : null}
 {space === "overview" ? <><ProjectOverview state={state} scope={scope} now={now}/><Panel title="Qualification et activité"><Cards cards={["En attente", "En cours", "Terminées", "Bloquées", "Rejetées", "Publiées"].map(l => missing(l, "Non raccordé"))}/><p className="mt-4 text-sm">Aucun cycle autonome complet n’est déclaré sur la base de cette interface.</p></Panel></> : null}
 {space === "karim-lina" || space === "nomade" ? <><ProjectOverview state={state} scope={scope} now={now}/><Missions scope={scope} missions={missions}/><PolicyDraft/></> : null}
 {space === "budget" ? <><Panel title="Budget et consommation" description="Soldes réels par fournisseur. Les devises et les portefeuilles ne sont ni additionnés ni mutualisés ; la liste ne couvre que les fournisseurs collectés."><Cards cards={[...balanceCards(observations, now), spendCard(observations, "daily_spend", "Dépenses du jour (UTC)", now), spendCard(observations, "monthly_spend", "Dépenses du mois (UTC)", now), rechargeCard(observations, now), missing("Budget mensuel autorisé", "Non configuré"), missing("Budget restant", "Budget non configuré"), missing("Coût par Short, documentaire et projet", "Non disponible (contrat v1)")]}/></Panel><PolicyDraft/></> : null}
 {space === "productions" ? <Missions scope={scope} missions={missions}/> : null}
 {space === "calendar" ? <><Panel title="Calendrier éditorial" description="Europe/Paris · le planificateur cible fonctionne indépendamment du navigateur."><p className="text-sm">Aucun calendrier effectif raccordé.</p></Panel><PolicyDraft/></> : null}
 {space === "publications" ? <Panel title="Publications et comptes"><div className="overflow-x-auto"><table className="w-full text-left text-sm"><thead><tr><th className="p-3">Destination</th><th className="p-3">Compte autorisé</th><th className="p-3">Permissions / quota</th><th className="p-3">Dernière synchronisation</th></tr></thead><tbody>{["YouTube", "Facebook", "Instagram", "TikTok", "Threads", "Buffer"].map(x => <tr key={x}><td className="p-3">{x}</td><td className="p-3">Non lié pour ce projet</td><td className="p-3">Non vérifiés</td><td className="p-3">—</td></tr>)}</tbody></table></div><p className="mt-4 text-sm">Publication désactivée. Les décisions humaines et la déduplication restent sous autorité du moteur.</p></Panel> : null}
 {space === "statistics" ? <Panel title="Statistiques"><Cards cards={["Vues", "Engagement", "Durée de visionnage", "Dernière collecte"].map(l => missing(l))}/><p className="mt-4 text-sm">Collecteurs non raccordés. Aucun résultat de performance estimé par l’interface.</p></Panel> : null}
 {space === "automation" ? <><Panel title="Automatisation"><p className="text-sm">Workflows n8n distants non qualifiés. Modes préparés : simulation, manuel et automatique. Aucune activation depuis ce lot.</p><StatusBadge tone="amber">Politique automatique inactive</StatusBadge></Panel><PolicyDraft/></> : null}
 {space === "supervision" ? <Panel title="Supervision permanente"><Cards cards={[missing("Heartbeat moteur"), missing("Tâches en attente du Mac"), syncs.length ? { label: "Dernière synchronisation fournisseur", value: formatInstant(syncs.at(-1)!), note: formatAge(syncs.at(-1)!, now) } : missing("Dernière synchronisation fournisseur", "Inconnue"), missing("Échecs et relances")]}/><p className="mt-4 text-sm">Reprise, journal et alertes à raccorder au VPS. L’absence de heartbeat ne prouve pas l’arrêt physique du Mac.</p></Panel> : null}
 </div></div>;
}
