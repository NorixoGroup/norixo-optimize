// Actualisation automatique de la vue : une seule requête à la fois, suspendue quand l'onglet est masqué, espacée après
// les échecs. Aucune dépendance au navigateur ni à React (testable avec une horloge simulée).
import type { ReadState } from "./types";

export const REFRESH_MS = 60_000;
export const MIN_GAP_MS = 10_000; // retours d'onglet ou clics répétés : jamais plus de 6 lectures par minute et par onglet
export const MAX_BACKOFF_MS = 300_000;
export const REQUEST_TIMEOUT_MS = 10_000;

export type Timers = { set: (fn: () => void, ms: number) => unknown; clear: (handle: unknown) => void };
const realTimers: Timers = { set: (fn, ms) => setTimeout(fn, ms), clear: handle => clearTimeout(handle as ReturnType<typeof setTimeout>) };

export function createRefresher<T>(options: {
    load: (signal: AbortSignal) => Promise<T>;
    onResult: (result: T) => void;
    onFailure: (error: unknown) => void;
    failed?: (result: T) => boolean;
    isVisible: () => boolean;
    onBusy?: (busy: boolean) => void;
    now?: () => number;
    timers?: Timers;
}) {
    const { load, onResult, onFailure, failed, isVisible, onBusy } = options;
    const now = options.now ?? Date.now, timers = options.timers ?? realTimers;
    let timer: unknown = null, inflight: AbortController | null = null, stopped = false, failures = 0, lastStart = -Infinity;
    const cancel = () => { if (timer !== null) timers.clear(timer); timer = null; };
    function schedule(ms: number) {
        cancel();
        if (!stopped && isVisible()) timer = timers.set(() => { void run(); }, ms);
    }
    async function run() {
        cancel();
        if (stopped || inflight || !isVisible()) return;
        const controller = new AbortController();
        inflight = controller;
        lastStart = now();
        onBusy?.(true);
        const timeout = timers.set(() => controller.abort(), REQUEST_TIMEOUT_MS);
        try {
            const result = await load(controller.signal);
            if (stopped) return;
            failures = failed?.(result) ? failures + 1 : 0;
            onResult(result);
        }
        catch (error) {
            if (stopped) return;
            failures++;
            onFailure(error);
        }
        finally {
            timers.clear(timeout);
            inflight = null;
        }
        onBusy?.(false);
        schedule(Math.min(REFRESH_MS * 2 ** Math.max(0, failures - 1), MAX_BACKOFF_MS));
    }
    function soon() {
        if (stopped || inflight || !isVisible()) return;
        const wait = lastStart + MIN_GAP_MS - now();
        if (wait <= 0) void run();
        else schedule(wait);
    }
    return {
        start: () => { void run(); },
        refresh: soon,
        visibilityChanged: () => { if (isVisible()) soon(); else cancel(); },
        stop: () => { stopped = true; cancel(); inflight?.abort(); },
    };
}

// Après un échec transitoire, la dernière vue reçue du MÊME projet reste affichée (marquée hors ligne). Ses horodatages sont
// inchangés : elle vieillit. Un refus d'accès ou une configuration absente efface tout.
export function mergeReadState(previous: ReadState | null, next: ReadState, now: number): ReadState {
    if (next.snapshot || next.connectivity === "online" || (next.reason !== "unavailable" && next.reason !== "invalid_snapshot"))
        return next;
    if (!previous?.snapshot || previous.scope !== next.scope)
        return next;
    return { ...next, snapshot: previous.snapshot, freshness: Date.parse(previous.snapshot.validUntil) > now ? "fresh" : "stale" };
}
