"use client";

import React from "react";
import { useAgentFlow, useCameraAgents } from "@/hooks";
import { GlowPanel, LiveDot, SectionHeader, StatusPill } from "@/components/agents/ui";
import AgentArena from "@/components/agents/arena/AgentArena";
import AgentPoolVisualizer from "@/components/agents/pool/AgentPoolVisualizer";
import LiveWorkflowGraph from "@/components/agents/workflow/LiveWorkflowGraph";
import FlowTrace from "@/components/agents/workflow/FlowTrace";

const naturalSort = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true });

/** Publishes the real heights of the global TopNav and of the sticky sub-header as CSS
 *  variables so the sticky offsets / anchor scroll margins are exact at every width. */
function useStickyOffsets(root: React.RefObject<HTMLElement>, sub: React.RefObject<HTMLElement>) {
  React.useEffect(() => {
    const rootEl = root.current;
    if (!rootEl || typeof ResizeObserver === "undefined") return;
    const nav = document.querySelector("header");
    const apply = () => {
      rootEl.style.setProperty("--argus-nav-h", `${nav?.getBoundingClientRect().height ?? 57}px`);
      rootEl.style.setProperty("--argus-sub-h", `${sub.current?.getBoundingClientRect().height ?? 48}px`);
    };
    apply();
    const ro = new ResizeObserver(apply);
    if (nav) ro.observe(nav);
    if (sub.current) ro.observe(sub.current);
    return () => ro.disconnect();
  }, [root, sub]);
}

const NAV_OFFSET = "calc(var(--argus-nav-h, 57px) + var(--argus-sub-h, 48px) + 12px)";

export default function AgentsPage() {
  const { connected } = useAgentFlow();
  const cameras = useCameraAgents();
  const [selectedCamera, setSelectedCamera] = React.useState<string | null>(null);

  const rootRef = React.useRef<HTMLDivElement>(null);
  const subRef = React.useRef<HTMLDivElement>(null);
  useStickyOffsets(rootRef, subRef);

  const cameraIds = React.useMemo(() => Object.keys(cameras).sort(naturalSort), [cameras]);
  const scrollMt = { scrollMarginTop: NAV_OFFSET } as React.CSSProperties;

  return (
    <div ref={rootRef} className="space-y-5">
      {/* ---- sticky sub-header ------------------------------------------------ */}
      <div
        ref={subRef}
        className="sticky z-20 -mx-1 rounded-xl border border-argus-line bg-argus-bg/90 px-3 py-2 backdrop-blur"
        style={{ top: "var(--argus-nav-h, 57px)" }}
      >
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <div className="flex items-center gap-3">
            <h1 className="text-sm font-bold tracking-wider text-argus-text">AGENTS</h1>
            <LiveDot live={connected} label={connected ? "FLOW LIVE" : "FLOW OFFLINE"} />
          </div>

          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5" role="group" aria-label="Camera filter">
            <CameraChip active={selectedCamera === null} onClick={() => setSelectedCamera(null)}>
              All
            </CameraChip>
            {cameraIds.map((id) => (
              <CameraChip
                key={id}
                active={selectedCamera === id}
                dot={cameras[id]?.connected ? "bg-argus-green" : "bg-slate-600"}
                onClick={() => setSelectedCamera(selectedCamera === id ? null : id)}
              >
                {id}
              </CameraChip>
            ))}
          </div>

          <nav className="flex items-center gap-1 text-[11px] font-medium" aria-label="Sections">
            <a
              href="#arena"
              className="rounded-md px-2 py-1 text-argus-muted transition hover:bg-argus-panel hover:text-argus-cyan"
            >
              Arena &amp; Pool
            </a>
            <a
              href="#flow"
              className="rounded-md px-2 py-1 text-argus-muted transition hover:bg-argus-panel hover:text-argus-cyan"
            >
              Live Workflow
            </a>
          </nav>
        </div>
      </div>

      {!connected && (
        <div
          role="status"
          className="flex items-center gap-3 rounded-xl border border-dashed border-argus-amber/50 bg-argus-amber/5 px-4 py-3 text-sm text-amber-200"
        >
          <span className="relative flex h-2.5 w-2.5">
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-argus-amber opacity-60" />
            <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-argus-amber" />
          </span>
          <span>Waiting for ARGUS backend on :8000…</span>
          <span className="text-xs text-argus-muted">Agents appear here as soon as the event stream connects.</span>
        </div>
      )}

      {/* ---- Section 1: Arena & Pool ------------------------------------------ */}
      <section id="arena" style={scrollMt} className="space-y-3">
        <SectionHeader
          eyebrow="Section 1"
          title="Arena & Pool"
          description="Every spawned agent with its real reasoning, and the 3-slot model pool where LRU victims are terminated."
          right={
            selectedCamera ? (
              <StatusPill tone="info">Filter · {selectedCamera}</StatusPill>
            ) : (
              <StatusPill tone="neutral">All cameras</StatusPill>
            )
          }
        />
        <div className="grid items-start gap-4 xl:grid-cols-[minmax(0,62fr)_minmax(0,38fr)]">
          <GlowPanel title="Agent Arena" subtitle="One lane per camera" accent="cyan">
            <AgentArena selectedCamera={selectedCamera} onSelectCamera={setSelectedCamera} />
          </GlowPanel>
          <div className="xl:sticky xl:self-start" style={{ top: NAV_OFFSET }}>
            <GlowPanel title="Agent Pool" subtitle="Docking bays · LRU eviction" accent="violet">
              <AgentPoolVisualizer selectedCamera={selectedCamera} />
            </GlowPanel>
          </div>
        </div>
      </section>

      {/* ---- Section 2: Live Workflow ------------------------------------------ */}
      <section id="flow" style={scrollMt} className="space-y-3">
        <SectionHeader
          eyebrow="Section 2"
          title="Live Workflow"
          description="Camera → Edge YOLO → Stage-1 → Hysteresis → AgentPool → Specialists → Stage-2 / Live Search → EventBus, driven by real events."
        />
        <GlowPanel title="Pipeline Graph" subtitle="Click a node to filter the trace" accent="cyan">
          <LiveWorkflowGraph
            selectedCamera={selectedCamera}
            onSelectCamera={setSelectedCamera}
            className="min-h-[460px]"
          />
        </GlowPanel>
        <GlowPanel title="Flow Trace" subtitle="Newest events, synchronized with the graph" accent="violet">
          <FlowTrace selectedCamera={selectedCamera} className="h-[320px]" />
        </GlowPanel>
      </section>
    </div>
  );
}

function CameraChip({
  active,
  dot,
  onClick,
  children,
}: {
  active: boolean;
  dot?: string;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium transition ${
        active
          ? "border-argus-cyan/60 bg-argus-cyan/15 text-argus-cyan"
          : "border-argus-line bg-argus-panel/70 text-argus-muted hover:border-argus-cyan/30 hover:text-argus-text"
      }`}
    >
      {dot && <span aria-hidden className={`h-1.5 w-1.5 rounded-full ${dot}`} />}
      {children}
    </button>
  );
}
