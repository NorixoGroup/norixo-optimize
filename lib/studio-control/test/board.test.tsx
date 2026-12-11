import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { METRICS, type Metric, type ProviderId, type ProviderObservation } from "../types";
import { unknownMetric } from "../providerCatalog";
import { connectionBadge, formatAmount, freshnessBadge, lowBalanceBadge } from "../presentation";
import { validateSnapshot } from "../validate";
import { ProvidersBoard } from "../../../app/(default)/dashboard/nomad-studio/components/ProvidersBoard";
import { balanceCards, rechargeCard, ProjectOverview, StatusBanner } from "../../../app/(default)/dashboard/nomad-studio/components/StudioControlCenter";

const now = Date.parse("2026-12-10T12:00:00Z");
const iso = (offset: number) => new Date(now + offset).toISOString();
const metric = (value: number, unit: Metric["unit"] = "USD", age = 60_000): Metric => ({ value, unit, provenance: "api", observedAt: iso(-age), validUntil: iso(-age + 2_100_000), expiresAt: null, expiryLocal: null, expiryTimezone: null });
function provider(id: ProviderId, over: Partial<ProviderObservation> = {}, metrics: Partial<ProviderObservation["metrics"]> = {}): ProviderObservation {
    return { id, connection: "verified_read", apiPermission: "read", subscription: null, lastSyncAt: iso(-60_000), lowBalanceThreshold: null, metrics: { ...Object.fromEntries(METRICS.map(k => [k, unknownMetric()])) as ProviderObservation["metrics"], ...metrics }, ...over };
}
// DONNÉES DE TEST (montants fictifs).
const observations = [
    provider("topview-api-router", {}, { balance: metric(56.78), daily_spend: metric(1.5), monthly_spend: metric(9.25), requests: metric(987, "requests") }),
    provider("fal-api", {}, { balance: metric(12.34, "EUR") }),
    provider("anthropic-api", { connection: "unknown", apiPermission: "unverified", lastSyncAt: null }),
];
const card = (html: string, id: string) => html.slice(html.indexOf(`data-provider="${id}"`), html.indexOf("</section>", html.indexOf(`data-provider="${id}"`)));
const html = renderToStaticMarkup(<ProvidersBoard observations={observations} now={now}/>);

test("carte TopView AI : logo, solde, dépenses jour/mois, synchro, seuil non configuré, lien officiel", () => {
    const tv = card(html, "topview-api-router");
    for (const text of ["TopView AI", "/studio-control/topview.png", "Lecture vérifiée", "56,78 USD", "1,50 USD", "9,25 USD", "Dernière synchronisation", "Non configuré", "https://platform.topview.ai/billing", "Non applicable", "Non disponible"])
        assert.ok(tv.includes(text), text);
    assert.ok(!tv.includes("987"), "requests n'est jamais présenté (ni comme un nombre de vidéos)");
});
test("carte FAL : solde et devise réels, dépenses inconnues sans zéro", () => {
    const fal = card(html, "fal-api");
    assert.ok(fal.includes("12,34 EUR") && fal.includes("https://fal.ai/dashboard"));
    assert.equal((fal.match(/Inconnues/g) ?? []).length, 2);
    assert.ok(!fal.includes("0,00"));
});
test("Anthropic non configuré, autres non raccordés, aucune valeur inventée", () => {
    assert.equal(connectionBadge(observations, "anthropic-api").label, "Non configuré");
    assert.equal(connectionBadge(observations, "openai-api").label, "Non raccordé");
    assert.equal(connectionBadge(null, "fal-api").label, "État inconnu");
});
test("sans vue : tout est inconnu, aucun montant ni zéro", () => {
    const empty = renderToStaticMarkup(<ProvidersBoard observations={null} now={now}/>);
    assert.ok(empty.includes("Inconnue : aucune donnée reçue"));
    assert.ok(!/\d USD|\d EUR/.test(empty));
});
test("fraîcheur financière de 35 min, indépendante des 120 s de la vue", () => {
    assert.equal(freshnessBadge(metric(1, "USD", 2_099_000), now).label, "À jour");
    assert.equal(freshnessBadge(metric(1, "USD", 2_100_000), now).label, "Périmée");
    const banner = renderToStaticMarkup(<StatusBanner state={{ scope: "karim-lina", connectivity: "online", freshness: "stale", reason: null, snapshot: { schema: "studio-control.v1", scope: "karim-lina", projectId: "karim-lina", revision: "r1", observedAt: iso(-300_000), validUntil: iso(-180_000), capabilities: { readProviders: true, readMissions: true, production: false, publication: false, spending: false }, providers: observations, missions: [] } }} busy={false} now={now} onReload={() => { }}/>);
    assert.ok(banner.includes("Vue périmée") && banner.includes("TopView AI : à jour") && banner.includes("FAL AI : à jour"));
});
test("alerte de solde faible : seuil, périmé, absent", () => {
    const p = (over: number | null, m = metric(3)) => provider("fal-api", { lowBalanceThreshold: over }, { balance: m });
    assert.equal(lowBalanceBadge(p(5), now).label, "Solde faible");
    assert.equal(lowBalanceBadge(p(2), now).label, "Au-dessus du seuil");
    assert.equal(lowBalanceBadge(p(5, metric(3, "USD", 3_000_000)), now).label, "Non évaluable");
    assert.equal(lowBalanceBadge(p(null), now).label, "Non configuré");
    assert.equal(rechargeCard(observations, now).value, "Non configuré");
    assert.equal(rechargeCard([p(5)], now).value, "FAL AI");
});
test("aucun total entre fournisseurs ou devises", () => {
    const cards = balanceCards(observations, now);
    assert.deepEqual(cards.map(c => c.value), ["56,78 USD", "12,34 EUR"]);
    assert.ok(!html.includes("69,12"));
    assert.equal(formatAmount(0.0042, "USD"), "0,0042 USD");
});
test("isolation : la vue d'un projet n'affiche que son registre ; une vue croisée est refusée", () => {
    const snap = { schema: "studio-control.v1", scope: "karim-lina", projectId: "karim-lina", revision: "r1", observedAt: iso(0), validUntil: iso(120_000), capabilities: { readProviders: true, readMissions: true, production: false, publication: false, spending: false }, providers: observations, missions: [] } as const;
    assert.equal(validateSnapshot(snap, { scope: "nomade", projectId: "nomade-documentary" }, now), null);
    const view = renderToStaticMarkup(<ProjectOverview scope="karim-lina" now={now} state={{ scope: "karim-lina", connectivity: "online", freshness: "fresh", reason: null, snapshot: structuredClone(snap) as never }}/>);
    assert.ok(view.includes("karim-lina") && !view.includes("nomade-documentary") && view.includes("communs aux deux projets"));
});
test("aucun secret ni accès au pont local côté interface", () => {
    const dir = "app/(default)/dashboard/nomad-studio/";
    for (const file of ["components/ProvidersBoard.tsx", "components/StudioControlCenter.tsx", "useStudioControl.ts", "page.tsx"]) {
        const source = fs.readFileSync(dir + file, "utf8");
        assert.ok(!/STUDIO_CONTROL_|NEXT_PUBLIC_|studio-api\.norixo|127\.0\.0\.1|youtube-agent|karim-lina-engine|KarimLinaReadPanel|NomadStudioView/.test(source), file);
    }
});
