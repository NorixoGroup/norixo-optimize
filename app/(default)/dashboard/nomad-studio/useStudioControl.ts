"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { getSharedSession } from "@/lib/supabase/sharedAuth";
import { createRefresher, mergeReadState } from "@/lib/studio-control/refresh";
import { isProjectScope, type ProjectScope, type ReadState } from "@/lib/studio-control/types";
import { validateSnapshot } from "@/lib/studio-control/validate";
const offline = (scope: ProjectScope, reason: ReadState["reason"]): ReadState => ({ scope, connectivity: "offline", freshness: "unknown", reason, snapshot: null });
// Lecture de la route serveur NORIXO uniquement : le navigateur ne connaît ni l'adresse ni le jeton du moteur.
async function readOnce(scope: ProjectScope, signal: AbortSignal): Promise<ReadState> {
    const { data } = await getSharedSession();
    const token = data.session?.access_token;
    if (!token)
        return offline(scope, "access_denied");
    const res = await fetch(`/api/admin/studio-control?project=${scope}`, { headers: { Authorization: `Bearer ${token}` }, cache: "no-store", signal });
    if (res.status === 401 || res.status === 403)
        return offline(scope, "access_denied");
    if (!res.ok)
        throw new Error("read_failed");
    const body = await res.json() as ReadState;
    if (!isProjectScope(body.scope) || body.scope !== scope || !["online", "offline"].includes(body.connectivity) || !["fresh", "stale", "unknown"].includes(body.freshness))
        throw new Error("invalid_response");
    if (body.snapshot && !validateSnapshot(body.snapshot, { scope, projectId: body.snapshot.projectId }))
        throw new Error("invalid_snapshot");
    return body;
}
export function useStudioControl(scope: ProjectScope) {
    const [state, setState] = useState<ReadState | null>(null);
    const [busy, setBusy] = useState(false);
    const reloadRef = useRef<() => void>(() => { });
    useEffect(() => {
        const apply = (next: ReadState) => setState(previous => mergeReadState(previous, next, Date.now()));
        const refresher = createRefresher<ReadState>({
            load: signal => readOnce(scope, signal),
            onResult: apply,
            onFailure: () => apply(offline(scope, "unavailable")),
            failed: result => result.connectivity === "offline",
            isVisible: () => document.visibilityState === "visible",
            onBusy: setBusy,
        });
        reloadRef.current = refresher.refresh;
        document.addEventListener("visibilitychange", refresher.visibilityChanged);
        refresher.start();
        return () => { document.removeEventListener("visibilitychange", refresher.visibilityChanged); refresher.stop(); setBusy(false); };
    }, [scope]);
    const reload = useCallback(() => reloadRef.current(), []);
    // Never render another project's response while a new effect is starting.
    return { state: state?.scope === scope ? state : null, busy, reload };
}
// Horloge d'affichage : les âges et les péremptions avancent sans aucun appel réseau.
export function useNow(intervalMs = 15000) {
    const [now, setNow] = useState(() => Date.now());
    useEffect(() => { const timer = setInterval(() => setNow(Date.now()), intervalMs); return () => clearInterval(timer); }, [intervalMs]);
    return now;
}
