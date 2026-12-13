"use client";
import React, { useCallback, useMemo, useRef, useState } from "react";
import { Download, Pause, Play } from "lucide-react";
import type { AgentFlowEvent, FlowStage } from "@/lib/types";
import { useFlowEvents } from "@/hooks";
import { STAGE_COLOR, STAGE_LABEL, STAGE_ORDER } from "@/lib/workflow/stages";
import { useStageFilter } from "@/lib/workflow/filterStore";
import TraceRow from "./TraceRow";

export interface FlowTraceProps {
  selectedCamera?: string | null; maxRows?: number; className?: string;
  stageFilter?: FlowStage | null; onStageFilterChange?: (s: FlowStage | null) => void;
}
const HARD_CAP = 200;

export default function FlowTrace({ selectedCamera = null, maxRows = HARD_CAP, className, stageFilter, onStageFilterChange }: FlowTraceProps) {
  const events = useFlowEvents({ limit: 500 });
  const [storeStage, setStoreStage] = useStageFilter();
  const stage = stageFilter !== undefined ? stageFilter : storeStage;
  const setStage = onStageFilterChange ?? setStoreStage;

  const [onlyThinking, setOnlyThinking] = useState(false);
  const [onlyPool, setOnlyPool] = useState(false);
  const [newestFirst, setNewestFirst] = useState(true);
  const [manualPause, setManualPause] = useState(false);
  const [hovering, setHovering] = useState(false);
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const paused = manualPause || hovering;

  // Freeze the visible window while paused (ref mutation is idempotent, so safe in render).
  const frozen = useRef<AgentFlowEvent[]>(events);
  if (!paused) frozen.current = events;
  const source = frozen.current;

  const rows = useMemo(() => {
    let r = source;
    if (selectedCamera) r = r.filter((e) => e.camera_id === selectedCamera || (e.pool_key?.endsWith(`@${selectedCamera}`) ?? false));
    if (onlyPool) r = r.filter((e) => e.stage === "pool");
    else if (stage) r = r.filter((e) => e.stage === stage);
    if (onlyThinking) r = r.filter((e) => !!e.thinking);
    const sorted = [...r].sort((a, b) => a.seq - b.seq).slice(-Math.min(maxRows, HARD_CAP));
    return newestFirst ? sorted.reverse() : sorted;
  }, [source, selectedCamera, stage, onlyPool, onlyThinking, newestFirst, maxRows]);

  const listRef = useRef<HTMLUListElement>(null);
  const setListRef = useCallback((el: HTMLUListElement | null) => {
    (listRef as React.MutableRefObject<HTMLUListElement | null>).current = el;
    if (el && !newestFirst && !paused) el.scrollTop = el.scrollHeight; // follow-bottom mode
  }, [newestFirst, paused, rows]); // eslint-disable-line react-hooks/exhaustive-deps

  const toggle = useCallback((id: string) => setOpen((p) => { const n = new Set(p); n.has(id) ? n.delete(id) : n.add(id); return n; }), []);

  const exportJson = () => {
    const blob = new Blob([JSON.stringify([...rows].sort((a, b) => a.seq - b.seq), null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob); const a = document.createElement("a");
    a.href = url; a.download = `argus_flow_trace_${Date.now()}.json`; a.click(); URL.revokeObjectURL(url);
  };

  const chip = "rounded border px-2 py-0.5 text-[10px] transition";
  return (
    <section className={`rounded-xl border border-[#1E2B47] bg-[#0F1729]/90 ${className ?? ""}`} aria-label="Flow trace">
      <div className="flex flex-wrap items-center gap-1.5 border-b border-[#1E2B47] px-3 py-2">
        <h3 className="mr-2 text-sm font-semibold text-[#E6F1FF]">Flow Trace</h3>
        <button type="button" onClick={() => setStage(null)} className={`${chip} ${!stage && !onlyPool ? "border-cyan-400 text-cyan-300" : "border-[#1E2B47] text-[#8AA0C0]"}`}>All</button>
        {STAGE_ORDER.map((s) => (
          <button key={s} type="button" onClick={() => { setOnlyPool(false); setStage(stage === s ? null : s); }}
            className={chip} style={stage === s && !onlyPool ? { color: STAGE_COLOR[s], borderColor: STAGE_COLOR[s], background: `${STAGE_COLOR[s]}22` } : { color: "#8AA0C0", borderColor: "#1E2B47" }}>
            {STAGE_LABEL[s]}
          </button>
        ))}
        <label className="ml-2 flex items-center gap-1 text-[10px] text-[#8AA0C0]"><input type="checkbox" checked={onlyThinking} onChange={(e) => setOnlyThinking(e.target.checked)} />only thinking</label>
        <label className="flex items-center gap-1 text-[10px] text-[#8AA0C0]"><input type="checkbox" checked={onlyPool} onChange={(e) => setOnlyPool(e.target.checked)} />only pool</label>
        <span className="flex-1" />
        <button type="button" onClick={() => setNewestFirst((v) => !v)} className={`${chip} border-[#1E2B47] text-[#8AA0C0]`}>{newestFirst ? "Newest first" : "Follow bottom"}</button>
        <button type="button" onClick={() => setManualPause((v) => !v)} className={`${chip} flex items-center gap-1 ${manualPause ? "border-amber-400 text-amber-300" : "border-[#1E2B47] text-[#8AA0C0]"}`}>
          {manualPause ? <Play className="h-3 w-3" /> : <Pause className="h-3 w-3" />}{manualPause ? "Resume" : paused ? "Paused (hover)" : "Pause"}
        </button>
        <button type="button" onClick={exportJson} className={`${chip} flex items-center gap-1 border-[#1E2B47] text-[#8AA0C0] hover:text-cyan-300`}><Download className="h-3 w-3" />Export visible JSON</button>
      </div>
      <ul ref={setListRef} onMouseEnter={() => setHovering(true)} onMouseLeave={() => setHovering(false)} className="argus-scroll max-h-[320px] overflow-y-auto" aria-live="off">
        {rows.length === 0 ? (
          <li className="px-3 py-6 text-center text-xs text-[#8AA0C0]">No flow events match — waiting for backend activity.</li>
        ) : rows.map((e) => <TraceRow key={e.id} event={e} expanded={open.has(e.id)} onToggle={toggle} />)}
      </ul>
      <div className="border-t border-[#1E2B47] px-3 py-1 text-[10px] text-[#8AA0C0]">{rows.length} rows shown (max {Math.min(maxRows, HARD_CAP)})</div>
    </section>
  );
}
