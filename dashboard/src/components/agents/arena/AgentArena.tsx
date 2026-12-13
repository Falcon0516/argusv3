"use client";
import React, { useCallback, useMemo, useState } from "react";
import { Video, WifiOff } from "lucide-react";
import { LiveDot } from "@/components/agents/ui/LiveDot";
import { SectionHeader } from "@/components/agents/ui/SectionHeader";
import { useAgentFlow, useCameraAgents, useFlowEvents, useModelCatalog } from "@/hooks";
import type { ModelCatalogEntry } from "@/lib/types";
import { isSearchActive } from "@/lib/arena/activity";
import CameraLane from "./CameraLane";
import SearchOpsLane from "./SearchOpsLane";
import { useSecondTick } from "./useSecondTick";

export interface AgentArenaProps {
  selectedCamera: string | null;
  onSelectCamera: (id: string | null) => void;
  className?: string;
}

export default function AgentArena({ selectedCamera, onSelectCamera, className = "" }: AgentArenaProps) {
  const cameras = useCameraAgents();
  const { connected } = useAgentFlow();
  const catalogList = useModelCatalog();
  const searchEvents = useFlowEvents({ stage: "live_search", limit: 100 });
  const now = useSecondTick();
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});

  const catalog = useMemo(() => {
    const m: Record<string, ModelCatalogEntry> = {};
    for (const e of catalogList) m[e.name] = e;
    return m;
  }, [catalogList]);

  const lanes = useMemo(
    () => Object.values(cameras).sort((a, b) => a.cameraId.localeCompare(b.cameraId, undefined, { numeric: true })),
    [cameras],
  );
  const searchActive = useMemo(() => isSearchActive(searchEvents, now), [searchEvents, now]);
  const toggle = useCallback((id: string) => setCollapsed((c) => ({ ...c, [id]: !c[id] })), []);

  const hasSelection = selectedCamera != null && lanes.some((l) => l.cameraId === selectedCamera);
  const allCollapsed = lanes.length > 0 && lanes.every((l) => collapsed[l.cameraId]);

  return (
    <div className={`space-y-3 ${className}`} data-testid="agent-arena">
      <SectionHeader
        eyebrow="Section 1"
        title="Agent Arena"
        description="Every awake agent with its real thinking above its head."
        right={
          <div className="flex items-center gap-3">
            <LiveDot live={connected} label={connected ? "live" : "offline"} />
            {lanes.length > 1 && (
              <button
                type="button"
                onClick={() => setCollapsed(allCollapsed ? {} : Object.fromEntries(lanes.map((l) => [l.cameraId, true])))}
                className="rounded-md border border-slate-700 px-2 py-0.5 text-[11px] text-slate-300 hover:border-cyan-500/50 hover:text-cyan-300"
              >
                {allCollapsed ? "Expand all" : "Collapse all"}
              </button>
            )}
          </div>
        }
      />

      <SearchOpsLane active={searchActive} events={searchEvents} />

      {lanes.length === 0 ? (
        <div role="status" className="flex h-48 flex-col items-center justify-center rounded-xl border border-dashed border-slate-800 bg-slate-900/40 text-center">
          {connected ? <Video className="mb-2 h-7 w-7 text-slate-500" /> : <WifiOff className="mb-2 h-7 w-7 text-slate-500" />}
          <p className="text-sm font-medium text-slate-300">
            {connected ? "No cameras reporting yet" : "Backend offline — waiting for the agent flow…"}
          </p>
          <p className="mt-1 text-xs text-slate-500">
            {connected ? "Agents appear here as soon as a camera starts streaming." : "Start the FastAPI backend (:8000); the arena reconnects automatically."}
          </p>
        </div>
      ) : (
        lanes.map((cam) => {
          const selected = hasSelection && cam.cameraId === selectedCamera;
          return (
            <CameraLane
              key={cam.cameraId}
              cam={cam}
              catalog={catalog}
              searchActive={searchActive}
              selected={selected}
              dimmed={hasSelection && !selected}
              collapsed={hasSelection && !selected ? true : !!collapsed[cam.cameraId]}
              onToggleCollapsed={toggle}
              onSelect={onSelectCamera}
            />
          );
        })
      )}
    </div>
  );
}
export { AgentArena };
