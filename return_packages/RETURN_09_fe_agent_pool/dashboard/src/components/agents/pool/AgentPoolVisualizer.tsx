"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import { useCameraAgents, useFlowEvents, usePoolView } from "@/hooks";
import { POOL_ASSETS } from "@/lib/avatars";
import {
  CONTAINER_PX,
  ageOf,
  bayCaption,
  deriveBayStates,
  leaseRemainingS,
  lruQueue,
  needsTicker,
} from "@/lib/pool/choreography";
import MemoryPressureMeter from "./MemoryPressureMeter";
import PoolBay, { PoolBayInfo } from "./PoolBay";
import PoolQueueStrip from "./PoolQueueStrip";
import TransitionTimeline from "./TransitionTimeline";

const TICK_MS = 250; // single shared ticker, only runs while a countdown / transition is active
const YIELD_FLASH_MS = 1200;

export interface AgentPoolVisualizerProps {
  selectedCamera?: string | null;
  className?: string;
}

/** The 3-slot Agent Pool as docking bays. Driven only by real backend events (usePoolView + pool flow events). */
export default function AgentPoolVisualizer({ selectedCamera = null, className = "" }: AgentPoolVisualizerProps) {
  const view = usePoolView();
  const events = useFlowEvents({ stage: "pool", limit: 80 });
  const cameraAgents = useCameraAgents();

  const [tick, setTick] = useState(0);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const now = useMemo(() => Date.now(), [view, events, tick]);
  const bays = useMemo(() => deriveBayStates(view, now, events), [view, now, events]);
  const queue = useMemo(() => lruQueue(view), [view]);

  const active = needsTicker(bays, events, now);
  useEffect(() => {
    if (!active) return;
    const id = window.setInterval(() => setTick((t) => (t + 1) % 1_000_000), TICK_MS);
    return () => window.clearInterval(id);
  }, [active]);

  // Live lease countdowns: latest `pinned` event (+ lease_s) first, else the camera's pin_remaining_s snapshot counted down locally.
  const snapRef = useRef<Map<string, { v: number; at: number }>>(new Map());
  const leases = useMemo(() => {
    const out: Record<string, number | null> = {};
    for (const b of bays) {
      if (b.phase !== "pinned" || !b.key || !b.model) continue;
      let s = leaseRemainingS(b.key, events, now);
      if (s == null) {
        const cams = b.pins.length > 0 ? b.pins : b.cameraId ? [b.cameraId] : [];
        let best: number | null = null;
        for (const c of cams) {
          const v = cameraAgents[c]?.agentStates?.[b.model]?.pin_remaining_s;
          if (typeof v !== "number") continue;
          const k = `${b.key}|${c}`;
          const prev = snapRef.current.get(k);
          if (!prev || prev.v !== v) snapRef.current.set(k, { v, at: now });
          const at = snapRef.current.get(k)!.at;
          const rem = Math.max(0, v - (now - at) / 1000);
          best = best == null ? rem : Math.max(best, rem);
        }
        s = best;
      }
      out[b.key] = s;
    }
    return out;
  }, [bays, events, now, cameraAgents]);

  // lease_yielded flashes the camera chip
  const yielded = useMemo(() => {
    const s = new Set<string>();
    for (const e of events) {
      if (e.action === "lease_yielded" && e.pool_key && ageOf(Date.parse(e.ts), now) < YIELD_FLASH_MS) s.add(e.pool_key);
    }
    return s;
  }, [events, now]);

  const maxRank = bays.reduce((m, b) => (b.slot || b.phase === "materializing" ? Math.max(m, b.lruRank ?? -1) : m), -1);
  const idle = bays.every((b) => b.phase === "empty") && !bays.some((b) => b.reservedFor);
  const transient = bays.filter((b) => b.phase === "evicting" || b.phase === "loading" || b.phase === "materializing" || b.phase === "disintegrating");
  const bayLabel = (i: number) => `Bay ${i + 1}`;

  return (
    <section
      id="pool"
      aria-label="Agent Pool visualizer"
      className={`space-y-3 rounded-xl border border-slate-800 bg-slate-900/75 p-3 ${className}`}
    >
      <header className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold text-slate-100">Agent Pool · {view.maxLoaded}-slot LRU</h2>
          <p className="text-[11px] text-slate-400">Docking bays for resident specialists — driven live by pool events.</p>
        </div>
        <span
          className={`flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase ${
            view.connected ? "bg-emerald-500/15 text-emerald-300" : "bg-slate-800 text-slate-400"
          }`}
        >
          <span className={`h-1.5 w-1.5 rounded-full ${view.connected ? "animate-pulse bg-emerald-400" : "bg-slate-500"}`} />
          {view.connected ? "live" : "offline"}
        </span>
      </header>

      {/* stage: container art + three bay overlays */}
      <div
        className="relative w-full select-none overflow-hidden rounded-lg bg-[#0B1020]"
        style={{ aspectRatio: `${CONTAINER_PX.w} / ${CONTAINER_PX.h}` }}
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={POOL_ASSETS.container} alt="" aria-hidden draggable={false} className="absolute inset-0 h-full w-full object-fill" />
        {bays.map((b) => (
          <PoolBay key={b.index} bay={b} maxRank={maxRank} selectedCamera={selectedCamera} now={now} />
        ))}
        {idle && (
          <div className="pointer-events-none absolute inset-x-0 bottom-[3%] flex justify-center">
            <span className="rounded-full border border-slate-700 bg-slate-950/85 px-3 py-1 text-[11px] text-slate-300">
              {view.connected ? "Pool idle — no specialist loaded" : "Pool idle — no specialist loaded (backend offline)"}
            </span>
          </div>
        )}
      </div>

      {/* live caption bar (also announced to assistive tech) */}
      <div aria-live="polite" className="min-h-[1.25rem] space-y-0.5 font-mono text-[11px]">
        {transient.length === 0 ? (
          <span className="text-slate-600">&nbsp;</span>
        ) : (
          transient.map((b) => (
            <div
              key={`${b.index}-${b.phase}`}
              className={b.phase === "evicting" || b.phase === "disintegrating" ? "text-red-300" : b.phase === "loading" ? "text-amber-300" : "text-emerald-300"}
            >
              {bayLabel(b.index)} · {bayCaption(b)}
              {b.phase === "materializing" && b.loadMs != null ? ` · ${Math.round(b.loadMs)} ms` : ""}
            </div>
          ))
        )}
      </div>

      {/* per-bay detail plates */}
      <div className="grid grid-cols-3 gap-2">
        {bays.map((b) => (
          <PoolBayInfo
            key={b.index}
            bay={b}
            maxRank={maxRank}
            leaseS={b.key ? leases[b.key] ?? null : null}
            yielded={!!b.key && yielded.has(b.key)}
            selectedCamera={selectedCamera}
          />
        ))}
      </div>

      <div>
        <h3 className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-slate-400">Eviction order</h3>
        <PoolQueueStrip queue={queue} selectedCamera={selectedCamera} className="pt-2" />
      </div>

      <MemoryPressureMeter
        maxLoaded={view.maxLoaded}
        effectiveMaxLoaded={view.effectiveMaxLoaded}
        spawnedTotal={view.spawnedTotal}
        evictedTotal={view.evictedTotal}
      />

      <div>
        <h3 className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-slate-400">Transitions · last 30</h3>
        <TransitionTimeline transitions={view.transitions} now={now} />
      </div>
    </section>
  );
}
