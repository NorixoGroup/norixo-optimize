// B2-G3 — tolérance d'horloge de 30 s sur observedAt (snapshot et métriques) UNIQUEMENT. Horloge déterministe injectée (paramètre `now`).
// Aucun réseau (fetch global interdit par bootstrap.cjs), aucun mock permissif : le vrai validateur est utilisé.
import assert from "node:assert/strict";
import { test } from "node:test";
import { METRICS, type Metric, type Snapshot } from "../types";
import { SKEW_MS, validateSnapshot, validMetric, metricStatus } from "../validate";
import { unknownMetric } from "../providerCatalog";
import { readControl } from "../readModel";

const NOW = Date.parse("2026-12-09T12:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const expected = { scope: "karim-lina", projectId: "karim-lina" } as const;
const metric = (o: Partial<Metric> = {}): Metric => ({ ...unknownMetric(), value: 12.34, provenance: "api", observedAt: iso(NOW - 60_000), validUntil: iso(NOW + 60_000), ...o });
function snap(o: { observedAt?: string; validUntil?: string; balance?: Metric } = {}): Snapshot {
    return {
        schema: "studio-control.v1", scope: "karim-lina", projectId: "karim-lina", revision: "r0000000001",
        observedAt: o.observedAt ?? iso(NOW), validUntil: o.validUntil ?? iso(NOW + 120_000),
        capabilities: { readProviders: true, readMissions: true, production: false, publication: false, spending: false },
        providers: [{ id: "fal-api", connection: "verified_read", apiPermission: "read", subscription: null, lastSyncAt: iso(NOW - 60_000), lowBalanceThreshold: null, metrics: Object.fromEntries(METRICS.map(k => [k, k === "balance" ? (o.balance ?? metric()) : unknownMetric()])) as Record<(typeof METRICS)[number], Metric> }],
        missions: [{ id: "rel-20261209100000-aaaaaaaa", projectId: "karim-lina", nativeKind: "relay", nativeState: "running", quality: null }]
    };
}
const OFFSETS: [string, number, boolean][] = [["now", 0, true], ["+29 s", 29_000, true], ["+30 s", 30_000, true], ["+30 s +1 ms", 30_001, false], ["+31 s", 31_000, false]];

test("tolerance constant is exactly 30 000 ms", () => { assert.equal(SKEW_MS, 30_000); });
for (const [label, off, ok] of OFFSETS) {
    test(`snapshot observedAt = ${label}: ${ok ? "accepted" : "rejected"}`, () => {
        const s = snap({ observedAt: iso(NOW + off), validUntil: iso(NOW + off + 120_000) });
        assert.equal(validateSnapshot(s, expected, NOW) !== null, ok);
    });
    test(`metric observedAt = ${label} (snapshot itself valid): ${ok ? "accepted" : "rejected"}`, () => {
        const s = snap({ balance: metric({ observedAt: iso(NOW + off), validUntil: iso(NOW + off + 60_000) }) });
        assert.equal(validateSnapshot(s, expected, NOW) !== null, ok);
    });
}
test("a rejected future snapshot yields invalid_snapshot, an accepted one is online and fresh", async () => {
    const good = await readControl({ scope: "karim-lina", projectId: "karim-lina", reader: async () => snap({ observedAt: iso(NOW + 30_000) }), now: NOW });
    assert.equal(good.connectivity, "online"); assert.equal(good.freshness, "fresh"); assert.equal(good.reason, null);
    const bad = await readControl({ scope: "karim-lina", projectId: "karim-lina", reader: async () => snap({ observedAt: iso(NOW + 31_000) }), now: NOW });
    assert.equal(bad.snapshot, null); assert.equal(bad.reason, "invalid_snapshot");
});
test("skew never extends freshness: validUntil is compared with the reader's real clock", async () => {
    const at = (validUntil: number) => readControl({ scope: "karim-lina", projectId: "karim-lina", reader: async () => snap({ observedAt: iso(NOW - 60_000), validUntil: iso(validUntil) }), now: NOW });
    assert.equal((await at(NOW + 1)).freshness, "fresh");
    assert.equal((await at(NOW)).freshness, "stale", "validUntil == now is stale");
    assert.equal((await at(NOW - 1)).freshness, "stale");
    assert.equal((await at(NOW - SKEW_MS + 1)).freshness, "stale", "an expired snapshot inside the skew window is NOT fresh");
    assert.equal((await at(NOW - 29_000)).freshness, "stale");
});
test("skew never extends metric validity or expiry", () => {
    assert.equal(metricStatus(metric({ validUntil: iso(NOW - 1) }), NOW), "stale");
    assert.equal(metricStatus(metric({ validUntil: iso(NOW - 29_000) }), NOW), "stale");
    assert.equal(metricStatus(metric({ validUntil: iso(NOW) }), NOW), "stale");
    assert.equal(metricStatus(metric({ validUntil: iso(NOW + 1) }), NOW), "current");
    assert.equal(metricStatus(metric({ expiresAt: iso(NOW) }), NOW), "expired");
    assert.equal(metricStatus(metric({ expiresAt: iso(NOW - 1) }), NOW), "expired");
    assert.equal(metricStatus(metric({ expiresAt: iso(NOW + 1) }), NOW), "current", "no tolerance on expiresAt in either direction");
    assert.equal(metricStatus(metric({ expiresAt: iso(NOW + 20_000) }), NOW), "current");
});
test("validUntil before observedAt is rejected, including inside the skew window", () => {
    assert.equal(validateSnapshot(snap({ observedAt: iso(NOW + 10_000), validUntil: iso(NOW + 5_000) }), expected, NOW), null);
    assert.equal(validateSnapshot(snap({ observedAt: iso(NOW), validUntil: iso(NOW - 1) }), expected, NOW), null);
    assert.equal(validateSnapshot(snap({ balance: metric({ observedAt: iso(NOW + 10_000), validUntil: iso(NOW + 5_000) }) }), expected, NOW), null);
    assert.equal(validMetric(metric({ observedAt: iso(NOW), validUntil: iso(NOW - 1) })), false);
});
test("invalid dates stay rejected (strict format and calendar round-trip kept)", () => {
    for (const bad of ["garbage", "2026-02-30T10:00:00Z", "2026-12-09T12:00:00", "2026-12-09T12:00:00+01:00", "2026-12-09T24:00:00Z", "2026-12-09"]) {
        assert.equal(validateSnapshot(snap({ observedAt: bad }), expected, NOW), null, bad);
        assert.equal(validateSnapshot(snap({ balance: metric({ observedAt: bad }) }), expected, NOW), null, `metric ${bad}`);
    }
    const s = snap(); (s as unknown as Record<string, unknown>).observedAt = 12345; assert.equal(validateSnapshot(s, expected, NOW), null);
});
test("manual date-only keeps its historical behaviour; API/estimated date-only is rejected", () => {
    const manual = metric({ provenance: "manual", observedAt: "2026-12-06", validUntil: null });
    assert.equal(validMetric(manual), true);
    assert.notEqual(validateSnapshot(snap({ balance: manual }), expected, NOW), null);
    assert.equal(validateSnapshot(snap({ balance: metric({ provenance: "manual", observedAt: "2026-12-10", validUntil: null }) }), expected, NOW), null, "tomorrow's date (+12 h) is still rejected");
    for (const provenance of ["api", "estimated"] as const) assert.equal(validMetric(metric({ provenance, observedAt: "2026-12-06", validUntil: null })), false, provenance);
    assert.equal(validateSnapshot(snap({ balance: metric({ provenance: "manual", observedAt: "2026-02-30", validUntil: null }) }), expected, NOW), null);
});
test("documented edge: a manual date-only whose UTC midnight is within +30 s of the reader clock is tolerated", () => {
    const justBeforeMidnight = Date.parse("2026-12-09T23:59:45.000Z");
    const m = metric({ provenance: "manual", observedAt: "2026-12-10", validUntil: null });
    assert.notEqual(validateSnapshot(snap({ observedAt: iso(justBeforeMidnight), validUntil: iso(justBeforeMidnight + 120_000), balance: m }), expected, justBeforeMidnight), null);
    assert.equal(validateSnapshot(snap({ observedAt: iso(justBeforeMidnight), validUntil: iso(justBeforeMidnight + 120_000), balance: m }), expected, justBeforeMidnight - 16_000), null);
});
test("unknown data stays null, never zero", () => {
    assert.equal(unknownMetric().value, null);
    assert.equal(validMetric(unknownMetric()), true);
    assert.equal(validMetric({ ...unknownMetric(), value: 0 }), false);
    const s = snap(); s.providers = null; s.missions = null; Object.assign(s.capabilities, { readProviders: false, readMissions: false });
    const out = validateSnapshot(s, expected, NOW); assert.equal(out?.providers, null); assert.equal(out?.missions, null);
    assert.equal(validateSnapshot(snap({ balance: metric({ value: null as unknown as number }) }), expected, NOW), null, "api metric with null value is not silently accepted");
});
test("identity, scope and project isolation unchanged by the skew", () => {
    const s = snap({ observedAt: iso(NOW + 30_000) });
    assert.equal(validateSnapshot(s, { scope: "nomade", projectId: "karim-lina" }, NOW), null);
    assert.equal(validateSnapshot(s, { scope: "karim-lina", projectId: "nomade-documentary" }, NOW), null);
    const mixed = snap(); mixed.missions![0].projectId = "nomade-documentary"; assert.equal(validateSnapshot(mixed, expected, NOW), null);
    const smoke = snap(); smoke.projectId = "relay-smoke-test"; assert.equal(validateSnapshot(smoke, { scope: "nomade", projectId: "nomade-documentary" }, NOW), null, "technical project returned for a canonical binding is rejected");
    const smokeMission = snap(); smokeMission.missions![0].projectId = "relay-smoke-test"; assert.equal(validateSnapshot(smokeMission, expected, NOW), null);
    for (const mutate of [(x: Snapshot) => Object.assign(x.capabilities, { production: true }), (x: Snapshot) => Object.assign(x.capabilities, { publication: true }), (x: Snapshot) => Object.assign(x.capabilities, { spending: true }), (x: Snapshot) => Object.assign(x, { extra: 1 })]) { const x = snap({ observedAt: iso(NOW + 30_000) }); mutate(x); assert.equal(validateSnapshot(x, expected, NOW), null); }
});
