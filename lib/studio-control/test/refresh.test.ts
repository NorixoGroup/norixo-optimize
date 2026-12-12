import assert from "node:assert/strict";
import { test } from "node:test";
import { createRefresher, mergeReadState, MIN_GAP_MS, REFRESH_MS, REQUEST_TIMEOUT_MS } from "../refresh";
import type { ReadState, Snapshot } from "../types";

// Horloge simulée : aucune attente réelle, aucun réseau.
function harness(options: { respond?: (n: number, signal: AbortSignal) => Promise<string>; failed?: (r: string) => boolean } = {}) {
    let time = 0, visible = true, seq = 0;
    const timers = new Map<number, { at: number; fn: () => void }>();
    const calls: number[] = [], results: string[] = [];
    let failures = 0, open = 0, maxOpen = 0;
    const refresher = createRefresher<string>({
        load: async (signal) => { calls.push(time); open++; maxOpen = Math.max(maxOpen, open); try { return await (options.respond?.(calls.length, signal) ?? Promise.resolve("ok")); } finally { open--; } },
        onResult: r => results.push(r),
        onFailure: () => { failures++; },
        failed: options.failed,
        isVisible: () => visible,
        now: () => time,
        timers: { set: (fn, ms) => { timers.set(++seq, { at: time + ms, fn }); return seq; }, clear: h => { timers.delete(h as number); } },
    });
    const flush = () => new Promise<void>(resolve => setImmediate(resolve));
    async function advance(ms: number) {
        const end = time + ms;
        await flush();
        for (;;) {
            const next = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
            if (!next) break;
            timers.delete(next[0]); time = next[1].at; next[1].fn(); await flush();
        }
        time = end;
    }
    return { refresher, advance, calls, results, get failures() { return failures; }, get maxOpen() { return maxOpen; }, setVisible(v: boolean) { visible = v; refresher.visibilityChanged(); }, pending: () => timers.size };
}

test("une lecture immédiate puis une toutes les 60 s", async () => {
    const h = harness(); h.refresher.start(); await h.advance(5 * REFRESH_MS);
    assert.deepEqual(h.calls, [0, 60_000, 120_000, 180_000, 240_000, 300_000]);
});
test("onglet masqué : aucune requête ni minuterie ; retour : lecture immédiate, puis rythme normal", async () => {
    const h = harness(); h.refresher.start(); await h.advance(1000);
    h.setVisible(false); assert.equal(h.pending(), 0);
    await h.advance(3_600_000); assert.equal(h.calls.length, 1);
    h.setVisible(true); await h.advance(0); assert.equal(h.calls.length, 2);
    await h.advance(REFRESH_MS); assert.equal(h.calls.length, 3);
});
test("onglet ouvert masqué : rien tant qu'il n'est pas affiché", async () => {
    const h = harness(); h.setVisible(false); h.refresher.start(); await h.advance(600_000); assert.equal(h.calls.length, 0);
    h.setVisible(true); await h.advance(0); assert.equal(h.calls.length, 1);
});
test("allers-retours et clics répétés : jamais plus d'une lecture par tranche de 10 s, loin des 30/min du Relay", async () => {
    const h = harness(); h.refresher.start(); await h.advance(0);
    for (let i = 0; i < 120; i++) { await h.advance(500); h.setVisible(false); h.setVisible(true); h.refresher.refresh(); }
    await h.advance(0);
    assert.ok(h.calls.every((at, i) => i === 0 || at - h.calls[i - 1] >= MIN_GAP_MS), String(h.calls));
    assert.ok(h.calls.length <= 7);
});
test("aucune requête concurrente, même pendant une lecture lente", async () => {
    let release = () => { };
    const h = harness({ respond: () => new Promise<string>(resolve => { release = () => resolve("lent"); }) });
    h.refresher.start(); await h.advance(2000);
    h.refresher.refresh(); h.setVisible(false); h.setVisible(true); await h.advance(2000);
    assert.equal(h.calls.length, 1); release(); await h.advance(0);
    assert.deepEqual(h.results, ["lent"]); assert.equal(h.maxOpen, 1);
});
test("requête bloquée : abandonnée après 10 s, comptée comme échec, puis reprise", async () => {
    const h = harness({ respond: (n, signal) => n === 1 ? new Promise<string>((_, reject) => signal.addEventListener("abort", () => reject(new Error("abort")))) : Promise.resolve("ok") });
    h.refresher.start(); await h.advance(REQUEST_TIMEOUT_MS);
    assert.equal(h.failures, 1); await h.advance(REFRESH_MS); assert.deepEqual(h.results, ["ok"]);
});
test("erreurs réseau : espacement 60, 120, 240, 300 s puis retour à 60 s ; pas de boucle", async () => {
    const h = harness({ respond: n => n <= 5 ? Promise.reject(new Error("réseau")) : Promise.resolve("ok") });
    h.refresher.start(); await h.advance(1_140_000);
    assert.deepEqual(h.calls, [0, 60_000, 180_000, 420_000, 720_000, 1_020_000, 1_080_000, 1_140_000]);
});
test("une réponse « hors ligne » espace aussi les lectures", async () => {
    const h = harness({ respond: () => Promise.resolve("offline"), failed: r => r === "offline" });
    h.refresher.start(); await h.advance(180_000); assert.deepEqual(h.calls, [0, 60_000, 180_000]);
});
test("après arrêt (changement de projet) : réponse tardive ignorée, plus aucune requête", async () => {
    let release = () => { };
    const h = harness({ respond: () => new Promise<string>(resolve => { release = () => resolve("ancien projet"); }) });
    h.refresher.start(); await h.advance(0); h.refresher.stop(); release(); await h.advance(600_000);
    assert.deepEqual(h.results, []); assert.equal(h.calls.length, 1); assert.equal(h.pending(), 0);
});

const snapshot = { validUntil: new Date(120_000).toISOString() } as Snapshot;
const good: ReadState = { scope: "karim-lina", connectivity: "online", freshness: "fresh", reason: null, snapshot };
const down = (scope: ReadState["scope"], reason: ReadState["reason"]): ReadState => ({ scope, connectivity: "offline", freshness: "unknown", reason, snapshot: null });
test("échec transitoire : la dernière vue du même projet reste, vieillie ; autre projet, accès refusé ou non configuré : effacée", () => {
    assert.equal(mergeReadState(good, down("karim-lina", "unavailable"), 0).snapshot, snapshot);
    assert.equal(mergeReadState(good, down("karim-lina", "unavailable"), 130_000).freshness, "stale");
    assert.equal(mergeReadState(good, down("nomade", "unavailable"), 0).snapshot, null);
    for (const reason of ["access_denied", "not_configured", "project_unbound"] as const)
        assert.equal(mergeReadState(good, down("karim-lina", reason), 0).snapshot, null);
});
