"use client";

import React from "react";
import { AlertTriangle, ArrowUpCircle, Hourglass, XCircle } from "lucide-react";
import { formatRelative, transitionAt } from "@/lib/pool/choreography";
import type { PoolTransition } from "@/lib/types";

export interface TransitionTimelineProps {
  transitions: PoolTransition[];
  now: number;
  /** Max rows (contract: last 30). */
  limit?: number;
  className?: string;
}

const KIND = {
  spawn: { Icon: ArrowUpCircle, tone: "text-emerald-300", border: "border-l-emerald-400/70", label: "spawn" },
  lru_evicted: { Icon: XCircle, tone: "text-red-300", border: "border-l-red-500/70", label: "evicted" },
  idle_reaped: { Icon: Hourglass, tone: "text-slate-300", border: "border-l-slate-500/70", label: "idle-reaped" },
  spawn_failed: { Icon: AlertTriangle, tone: "text-amber-300", border: "border-l-amber-400/70", label: "spawn failed" },
} as const;

function describe(t: PoolTransition): string {
  const cam = t.camera_id ? ` on ${t.camera_id}` : "";
  switch (t.kind) {
    case "spawn":
      return `spawn ${t.model}${cam}${t.victim_model ? ` · evicted ${t.victim_model}` : ""}`;
    case "lru_evicted":
      return `${t.victim_model ?? t.model}${t.camera_id ? ` @ ${t.camera_id}` : ""} → evicted${t.reason ? ` (${t.reason})` : ""}`;
    case "idle_reaped":
      return `${t.model}${t.camera_id ? ` @ ${t.camera_id}` : ""} reaped${t.reason ? ` (${t.reason})` : " (idle)"}`;
    case "spawn_failed":
      return `spawn ${t.model}${cam} failed${t.reason ? `: ${t.reason}` : ""}`;
    default:
      return t.model;
  }
}

/** Last 30 pool transitions, newest first. */
export default function TransitionTimeline({ transitions, now, limit = 30, className = "" }: TransitionTimelineProps) {
  const rows = [...(transitions ?? [])]
    .sort((a, b) => {
      const ta = transitionAt(a);
      const tb = transitionAt(b);
      if (Number.isFinite(ta) && Number.isFinite(tb)) return tb - ta;
      return 0;
    })
    .slice(0, limit);

  if (rows.length === 0) {
    return <div className={`rounded-lg border border-dashed border-slate-800 p-3 text-center text-[11px] text-slate-500 ${className}`}>No pool transitions yet</div>;
  }
  return (
    <ol className={`argus-scroll max-h-56 space-y-1 overflow-y-auto pr-1 ${className}`} aria-label="Pool transitions, newest first">
      {rows.map((t) => {
        const k = KIND[t.kind] ?? KIND.spawn;
        const at = transitionAt(t);
        return (
          <li key={t.id} className={`flex items-center gap-2 rounded border-l-2 bg-slate-950/50 px-2 py-1 ${k.border}`}>
            <k.Icon className={`h-3.5 w-3.5 shrink-0 ${k.tone}`} aria-label={k.label} />
            <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-slate-200" title={describe(t)}>
              {describe(t)}
            </span>
            {t.load_ms != null && <span className="shrink-0 font-mono text-[10px] text-slate-400">{Math.round(t.load_ms)} ms</span>}
            <span className="shrink-0 font-mono text-[10px] text-slate-500">{Number.isFinite(at) ? formatRelative(now - at) : "—"}</span>
          </li>
        );
      })}
    </ol>
  );
}
