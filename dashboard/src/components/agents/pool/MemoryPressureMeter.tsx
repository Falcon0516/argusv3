"use client";

import React from "react";
import { ArrowUpCircle, Gauge, XCircle } from "lucide-react";

export interface MemoryPressureMeterProps {
  maxLoaded: number;
  effectiveMaxLoaded: number;
  spawnedTotal: number;
  evictedTotal: number;
  className?: string;
}

/** effectiveMaxLoaded / maxLoaded as segments, plus spawn / eviction counters. */
export default function MemoryPressureMeter({ maxLoaded, effectiveMaxLoaded, spawnedTotal, evictedTotal, className = "" }: MemoryPressureMeterProps) {
  const max = Math.max(1, maxLoaded || 3);
  const eff = Math.min(max, Math.max(0, effectiveMaxLoaded > 0 ? effectiveMaxLoaded : max));
  const limited = eff < max;
  return (
    <div className={`rounded-lg border bg-slate-950/60 p-2.5 ${limited ? "border-amber-500/50" : "border-slate-800"} ${className}`}>
      <div className="flex items-center justify-between text-[11px]">
        <span className="flex items-center gap-1.5 text-slate-400">
          <Gauge className={`h-3.5 w-3.5 ${limited ? "text-amber-400" : "text-cyan-400"}`} aria-hidden />
          Memory pressure
        </span>
        <span className={`font-mono font-semibold ${limited ? "text-amber-300" : "text-cyan-300"}`}>
          {eff} / {max} slots
        </span>
      </div>
      <div className="mt-1.5 flex gap-1" role="meter" aria-valuemin={0} aria-valuemax={max} aria-valuenow={eff} aria-label="Effective pool capacity">
        {Array.from({ length: max }, (_, i) => (
          <div
            key={i}
            className={`h-2 flex-1 rounded-full ${
              i < eff
                ? limited ? "bg-amber-400" : "bg-cyan-400"
                : "bg-slate-800 [background-image:repeating-linear-gradient(135deg,rgba(148,163,184,0.25)_0_3px,transparent_3px_6px)]"
            }`}
          />
        ))}
      </div>
      <p className="mt-1 text-[10px] text-slate-500">
        {limited ? `Memory-limited: ${max - eff} bay${max - eff > 1 ? "s" : ""} disabled to protect the 8 GB budget` : "Full capacity"}
      </p>
      <div className="mt-2 flex items-center gap-4 font-mono text-[11px]">
        <span className="flex items-center gap-1 text-emerald-300" title="spawned_total">
          <ArrowUpCircle className="h-3.5 w-3.5" aria-hidden /> spawned {spawnedTotal}
        </span>
        <span className="flex items-center gap-1 text-red-300" title="evicted_total">
          <XCircle className="h-3.5 w-3.5" aria-hidden /> evicted {evictedTotal}
        </span>
      </div>
    </div>
  );
}
