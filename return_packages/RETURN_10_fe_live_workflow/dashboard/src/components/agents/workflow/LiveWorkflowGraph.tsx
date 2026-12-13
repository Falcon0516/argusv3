"use client";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AgentFlowEvent, FlowStage, PipelineStage } from "@/lib/types";
import { useCameraAgents, useFlowEvents, usePoolView } from "@/hooks";
import { NODE_ASSETS, getAgentAvatar, getModelAvatar } from "@/lib/avatars";
import { GRAPH_LAYOUT, buildGraph, edgeId, mergeCameraIds, type GNode, type IconKey } from "@/lib/workflow/graph";
import { eventToEdges, eventToNodes } from "@/lib/workflow/eventToEdges";
import { nodeStats, type NodeStat } from "@/lib/workflow/nodeStats";
import { summarize } from "@/lib/workflow/summarize";
import { STAGE_COLOR } from "@/lib/workflow/stages";
import { useStageFilter } from "@/lib/workflow/filterStore";
import { useReducedMotion } from "@/lib/workflow/useReducedMotion";
import GraphNode from "./GraphNode";
import GraphEdge, { PulsePacket, type Packet } from "./GraphEdge";

export interface LiveWorkflowGraphProps {
  selectedCamera?: string | null; onSelectCamera?: (id: string | null) => void; className?: string;
  /** Optional controlled stage filter; when omitted the graph and FlowTrace share a module-level store. */
  stageFilter?: FlowStage | null; onStageFilterChange?: (s: FlowStage | null) => void;
}

const MAX_PACKETS = 40, PACKET_MS = 900, COALESCE_MS = 180, WINDOW_MS = 60_000, FLASH_MS = 700;
const pad = (n: number | null | undefined) => (n == null ? "—" : `#${String(n).padStart(2, "0")}`);
const ms = (v: number | null) => (v == null ? "" : `${Math.round(v)} ms`);

/** edges that "flow" (dashed) while a camera is in a pipeline stage */
function stageEdges(stage: PipelineStage | undefined, cam: string): string[] {
  switch (stage) {
    case "observing": return [edgeId("camera", "edge", cam)];
    case "stage1_routing": return [edgeId("edge", "gate", cam), edgeId("gate", "s1", cam)];
    case "running_specialists": return [edgeId("hyst", "pool", cam), edgeId("pool", "spec"), edgeId("spec", "s2")];
    case "stage2_verifying": return [edgeId("spec", "s2"), edgeId("s2", "bus")];
    default: return [];
  }
}

export default function LiveWorkflowGraph({ selectedCamera = null, onSelectCamera, className, stageFilter, onStageFilterChange }: LiveWorkflowGraphProps) {
  const cameras = useCameraAgents();
  const events = useFlowEvents({ limit: 500 });
  const pool = usePoolView();
  const reduced = useReducedMotion();
  const [storeStage, setStoreStage] = useStageFilter();
  const stage = stageFilter !== undefined ? stageFilter : storeStage;
  const setStage = onStageFilterChange ?? setStoreStage;

  const [now, setNow] = useState(() => Date.now());
  const [hover, setHover] = useState<string | null>(null);
  const [packets, setPackets] = useState<Packet[]>([]);
  const [flashes, setFlashes] = useState<Record<string, number>>({});

  // 2 Hz clock: recomputes the 60 s window and prunes expired packets (no per-event state).
  useEffect(() => {
    const t = setInterval(() => {
      const n = Date.now(); setNow(n);
      const pn = performance.now();
      setPackets((p) => (p.some((x) => pn - x.born >= PACKET_MS) ? p.filter((x) => pn - x.born < PACKET_MS) : p));
      setFlashes((f) => { const k = Object.keys(f); return k.some((id) => n - f[id] >= FLASH_MS) ? Object.fromEntries(k.filter((id) => n - f[id] < FLASH_MS).map((id) => [id, f[id]])) : f; });
    }, 500);
    return () => clearInterval(t);
  }, []);

  const cameraIds = useMemo(
    () => mergeCameraIds(Object.keys(cameras), events.map((e) => e.camera_id)),
    [cameras, events],
  );
  const graph = useMemo(() => buildGraph(cameraIds), [cameraIds]);
  const edgeById = useMemo(() => new Map(graph.edges.map((e) => [e.id, e])), [graph]);

  // Pulse packets: one batch update per hook delivery (<=10/s); first delivery (history hydrate) never fires.
  const lastSeq = useRef<number | null>(null);
  const lastFire = useRef(new Map<string, number>());
  useEffect(() => {
    if (!events.length) return;
    let max = -1; for (const e of events) if (e.seq > max) max = e.seq;
    if (lastSeq.current === null) { lastSeq.current = max; return; }
    const prev = lastSeq.current; if (max <= prev) return; lastSeq.current = max;
    const pn = performance.now(), wall = Date.now();
    const fresh = events.filter((e) => e.seq > prev).sort((a, b) => a.seq - b.seq).slice(-60);
    const add: Packet[] = []; const fl: Record<string, number> = {};
    for (const e of fresh) {
      for (const id of eventToNodes(e)) fl[id] = wall;
      if (reduced) continue;
      for (const eid of eventToEdges(e)) {
        if (!edgeById.has(eid)) continue;
        if (pn - (lastFire.current.get(eid) ?? -1e9) < COALESCE_MS) continue; // coalesce bursts
        lastFire.current.set(eid, pn);
        add.push({ key: `${e.seq}:${eid}`, edge: eid, color: STAGE_COLOR[e.stage], born: pn });
      }
    }
    setFlashes((f) => ({ ...f, ...fl }));
    if (add.length) setPackets((p) => [...p.filter((x) => pn - x.born < PACKET_MS), ...add].slice(-MAX_PACKETS));
  }, [events, edgeById, reduced]);

  const scoped = useMemo<AgentFlowEvent[]>(
    () => (selectedCamera ? events.filter((e) => e.camera_id === selectedCamera || e.pool_key?.endsWith(`@${selectedCamera}`)) : events),
    [events, selectedCamera],
  );
  const stats = useMemo(() => nodeStats(scoped, WINDOW_MS, now), [scoped, now]);

  const flowing = useMemo(() => {
    const s = new Set<string>();
    for (const [id, v] of Object.entries(cameras)) stageEdges(v.pipelineStage, id).forEach((x) => s.add(x));
    return s;
  }, [cameras]);
  const hot = useMemo(() => { const m = new Map<string, string>(); for (const p of packets) m.set(p.edge, p.color); return m; }, [packets]);

  const iconSrc = useCallback((icon: IconKey): string | null => {
    switch (icon) {
      case "camera": return NODE_ASSETS.camera; case "gate": return NODE_ASSETS.gate; case "groqKey": return NODE_ASSETS.groqKey;
      case "hysteresis": return NODE_ASSETS.hysteresis; case "ramChip": return NODE_ASSETS.ramChip; case "eventBus": return NODE_ASSETS.eventBus;
      case "database": return NODE_ASSETS.database; case "report": return NODE_ASSETS.report;
      case "edgeAgent": return getAgentAvatar("edge-yolo").src; case "investigator": return getAgentAvatar("live-search-investigator").src;
      case "specialist": return getModelAvatar("specialists").src; default: return null;
    }
  }, []);

  const lines = (n: GNode, s: NodeStat | undefined): [string, string] => {
    const st = s;
    switch (n.kind) {
      case "camera": { const v = n.cameraId ? cameras[n.cameraId] : undefined; return [v ? `${v.counts.person}p · ${v.counts.vehicle}v · ${Math.round(v.fps)}fps` : "", v?.pipelineStage ?? ""]; }
      case "edge": return [ms(st?.lastLatencyMs ?? null), ""];
      case "gate": return [Object.entries(st?.triggers ?? {}).map(([k, c]) => `${k.replace("_", " ")}×${c}`).join(" "), ""];
      case "s1": return [ms(st?.lastLatencyMs ?? null), `key ${pad(st?.keyIndex)}`];
      case "s2": return [ms(st?.lastLatencyMs ?? null), `key ${pad(st?.keyIndex)}${st ? ` ✓${st.confirmed} ✗${st.suppressed}` : ""}`];
      case "hyst": return [st?.lastEvent ? summarize(st.lastEvent) : "", ""];
      case "pool": {
        const live = pool.connected && pool.maxLoaded > 0;
        const loaded = live ? pool.slots.length : st?.loaded, max = live ? pool.effectiveMaxLoaded || pool.maxLoaded : st?.maxLoaded;
        return [loaded != null && max != null ? `${loaded}/${max} loaded` : "", `evictions ${st?.evictions ?? 0}`];
      }
      case "spec": return [ms(st?.lastLatencyMs ?? null), ""];
      case "xmatch": return [st ? `✓${st.passed} ✗${st.failed}` : "", ""];
      default: return ["", ""];
    }
  };

  const onNodeClick = useCallback((n: GNode) => {
    if (n.kind === "camera") { onSelectCamera?.(n.cameraId === selectedCamera ? null : n.cameraId); return; }
    if (n.stage) setStage(stage === n.stage ? null : n.stage);
  }, [onSelectCamera, selectedCamera, setStage, stage]);

  const hovered = hover ? stats[hover]?.lastEvent : null;
  const hoverNode = hover ? graph.nodes.find((n) => n.id === hover) : null;
  const L = GRAPH_LAYOUT;

  return (
    <section className={`rounded-xl border border-[#1E2B47] bg-[#0F1729]/90 p-3 ${className ?? ""}`} aria-label="Live workflow graph">
      <style>{`
        @keyframes wf-dash { to { stroke-dashoffset: -24; } }
        .wf-dash { animation: wf-dash 0.9s linear infinite; }
        @media (prefers-reduced-motion: reduce) { .wf-dash { animation: none; } }
      `}</style>
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-[11px]">
        <h3 className="text-sm font-semibold text-[#E6F1FF]">Live Workflow</h3>
        <div className="min-h-[16px] flex-1 truncate text-right font-mono text-[#8AA0C0]" aria-live="off">
          {hoverNode ? `${hoverNode.label}${hoverNode.cameraId ? ` · ${hoverNode.cameraId}` : ""}: ${hovered ? summarize(hovered) : "no activity in the last 60 s"}` : "Hover a node for its latest event · click to filter the trace"}
        </div>
        {stage && (
          <button type="button" onClick={() => setStage(null)} className="rounded border border-cyan-500/40 bg-cyan-500/10 px-2 py-0.5 text-cyan-300">
            stage: {stage} ✕
          </button>
        )}
      </div>
      <div className="overflow-x-auto">
        <svg viewBox={`0 0 ${graph.width} ${graph.height}`} className="block w-full" style={{ minWidth: 1100 }} role="img" aria-label="Pipeline graph from cameras to the event bus">
          {graph.edges.map((e) => (
            <GraphEdge key={e.id} edge={e} flowing={flowing.has(e.id)} hot={hot.get(e.id) ?? null} dim={!!selectedCamera && !!e.cameraId && e.cameraId !== selectedCamera} />
          ))}
          {graph.nodes.map((n) => {
            const s = stats[n.id]; const [l1, l2] = lines(n, s);
            const color = n.stage ? STAGE_COLOR[n.stage] : "#22D3EE";
            return (
              <GraphNode key={n.id} node={n} iconSrc={iconSrc(n.icon)} color={color} count={s?.count ?? 0} line1={l1} line2={l2}
                selected={(n.kind === "camera" && n.cameraId === selectedCamera) || (!!n.stage && n.stage === stage && n.kind !== "camera")}
                dim={!!selectedCamera && !!n.cameraId && n.cameraId !== selectedCamera}
                flashing={now - (flashes[n.id] ?? 0) < FLASH_MS} onClick={onNodeClick} onHover={setHover} />
            );
          })}
          {packets.map((p) => { const e = edgeById.get(p.edge); return e ? <PulsePacket key={p.key} d={e.d} mx={e.mx} my={e.my} color={p.color} still={reduced} /> : null; })}
          {cameraIds.length === 0 && (
            <text x={L.left + 10} y={L.top + L.rowH / 2} fontSize={12} fill="#8AA0C0">Waiting for cameras…</text>
          )}
          <text x={L.left + 4} y={graph.height - L.bottomPad - L.rowH / 2 + 4} fontSize={10} fill="#8AA0C0" opacity={0.7}>Live Search branch</text>
        </svg>
      </div>
    </section>
  );
}
