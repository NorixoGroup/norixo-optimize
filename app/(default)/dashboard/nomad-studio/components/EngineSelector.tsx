"use client";
import { FOCUS_RING, TOUCH_TARGET } from "./shared/styles";
export type EngineId = "documentary" | "karim-lina";
const ENGINES: Array<{
    id: EngineId;
    label: string;
}> = [
    { id: "documentary", label: "Les Découvertes du Nomade" },
    { id: "karim-lina", label: "KARIM & LINA" },
];
// Sélection de moteur uniquement : aucun appel réseau ici, aucune donnée
// des deux moteurs n'est mélangée — chaque panneau reste responsable de son
// propre pont.
export function EngineSelector({ selected, onSelect }: {
    selected: EngineId;
    onSelect: (engine: EngineId) => void;
}) {
    return (<div role="group" aria-label="Sélection du moteur" className="flex flex-wrap gap-2">
      {ENGINES.map((engine) => {
            const active = engine.id === selected;
            return (<button key={engine.id} type="button" aria-pressed={active} onClick={() => onSelect(engine.id)} className={`inline-flex items-center rounded-full border px-4 text-sm font-semibold shadow-sm ${TOUCH_TARGET} ${FOCUS_RING} ${active ? "border-slate-900 bg-slate-900 text-white" : "border-slate-300 bg-white/90 text-slate-800 hover:border-slate-400"}`}>
            {engine.label}
          </button>);
        })}
    </div>);
}
