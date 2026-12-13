"use client";
import React, { useMemo } from "react";
import { ChevronDown, ChevronRight, Users, Car, WifiOff } from "lucide-react";
import { StatusPill } from "@/components/agents/ui/StatusPill";
import { BG_ASSETS, FX_ASSETS } from "@/lib/avatars";
import { useFlowEvents, type CameraAgentView } from "@/hooks";
import type { ModelCatalogEntry, PipelineStage } from "@/lib/types";
import { laneCharacters, specialistBadge } from "@/lib/arena/characters";
import { activeStamp, deriveLaneActivity, lastKeyChip } from "@/lib/arena/activity";
import { viewTextFor } from "@/lib/arena/thought";
import AgentAvatarCard from "./AgentAvatarCard";
import PipelineStageBar from "./PipelineStageBar";
import { useExitTransition } from "./useExitTransition";
import { useSecondTick } from "./useSecondTick";

type Tone = "info" | "warning" | "critical" | "success" | "neutral" | "violet";
const STAGE_TONE: Record<PipelineStage, Tone> = {
  standby: "neutral", observing: "info", stage1_routing: "violet", running_specialists: "warning", stage2_verifying: "violet",
};

export interface CameraLaneProps {
  cam: CameraAgentView;
  catalog: Record<string, ModelCatalogEntry>;
  searchActive: boolean;
  selected: boolean;
  dimmed: boolean;
  collapsed: boolean;
  onToggleCollapsed: (id: string) => void;
  onSelect: (id: string | null) => void;
}

function CameraLaneImpl({ cam, catalog, searchActive, selected, dimmed, collapsed, onToggleCollapsed, onSelect }: CameraLaneProps) {
  const now = useSecondTick();
  const events = useFlowEvents({ camera: cam.cameraId, limit: 80 });
  const activity = useMemo(() => deriveLaneActivity(events), [events]);

  const modelsKey = (cam.activeModels ?? []).join("|");
  const specs = useMemo(() => laneCharacters({ activeModels: cam.activeModels ?? [] }, searchActive),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [modelsKey, searchActive]);
  const entries = useExitTransition(specs, (s) => s.key);

  const offline = !cam.connected;
  const critical = (m: string) => catalog[m]?.severity === "critical";
  const alertModels = new Set<string>();
  for (const [m, v] of Object.entries(activity.verdicts)) {
    if (activeStamp(v, now) === "confirmed" && critical(m)) alertModels.add(m);
  }
  const laneAlert = alertModels.size > 0;
  const keyChip = lastKeyChip(cam.lastVlmKeyIndex, cam.lastVlmLatencyMs);
  const specialistCount = (cam.activeModels ?? []).length;

  return (
    <section
      aria-label={`Camera lane ${cam.name || cam.cameraId}`}
      data-camera={cam.cameraId}
      className={`relative overflow-hidden rounded-xl border transition-opacity ${
        selected ? "border-cyan-400/70 shadow-[0_0_0_1px_rgba(34,211,238,0.35)]" : "border-slate-800"
      } ${dimmed ? "opacity-70" : ""} bg-slate-950/70`}
    >
      {/* header */}
      <header className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-slate-800/80 px-3 py-2">
        <button
          type="button"
          onClick={() => onToggleCollapsed(cam.cameraId)}
          aria-expanded={!collapsed}
          aria-label={`${collapsed ? "Expand" : "Collapse"} lane ${cam.name || cam.cameraId}`}
          className="rounded p-0.5 text-slate-400 hover:text-slate-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-400"
        >
          {collapsed ? <ChevronRight className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
        </button>
        <button
          type="button"
          onClick={() => onSelect(selected ? null : cam.cameraId)}
          aria-pressed={selected}
          title={selected ? "Show all cameras" : "Focus this camera"}
          className="text-sm font-semibold text-slate-100 hover:text-cyan-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-400"
        >
          {cam.name || cam.cameraId}
        </button>
        {offline ? (
          <StatusPill tone="critical"><WifiOff className="mr-1 h-3 w-3" />offline</StatusPill>
        ) : (
          <StatusPill tone={STAGE_TONE[cam.pipelineStage] ?? "neutral"} pulse={cam.pipelineStage !== "standby"}>
            {(cam.pipelineStage ?? "standby").replace(/_/g, " ")}
          </StatusPill>
        )}
        <span className="font-mono text-[11px] text-slate-400" title="Frames per second">{(cam.fps ?? 0).toFixed(1)} fps</span>
        <span className="inline-flex items-center gap-1 text-[11px] text-slate-300" title="Persons">
          <Users className="h-3 w-3" aria-hidden />{cam.counts?.person ?? 0}
          <span className="sr-only">persons</span>
        </span>
        <span className="inline-flex items-center gap-1 text-[11px] text-slate-300" title="Vehicles">
          <Car className="h-3 w-3" aria-hidden />{cam.counts?.vehicle ?? 0}
          <span className="sr-only">vehicles</span>
        </span>
        {cam.lastGateTrigger && (
          <span className="rounded-md border border-slate-700 bg-slate-900 px-1.5 py-0.5 font-mono text-[10px] text-cyan-300" title="Last Stage-1 gate trigger">
            gate: {cam.lastGateTrigger}
          </span>
        )}
        {keyChip && (
          <span className="rounded-md border border-violet-500/40 bg-violet-500/10 px-1.5 py-0.5 font-mono text-[10px] text-violet-300" title="Last Groq key slot · VLM latency">
            {keyChip}
          </span>
        )}
        <div className="ml-auto hidden sm:block"><PipelineStageBar stage={cam.pipelineStage ?? "standby"} offline={offline} /></div>
      </header>

      {!collapsed && (
        <div
          className="relative"
          style={{ backgroundImage: `linear-gradient(rgba(2,6,23,0.35), rgba(2,6,23,0.65)), url(${BG_ASSETS.arena})`, backgroundSize: "cover", backgroundPosition: "center bottom" }}
        >
          {laneAlert && (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={FX_ASSETS.alertRing} alt="" aria-hidden className="argus-anim-slot-glow pointer-events-none absolute left-1/2 top-1/2 h-[120%] -translate-x-1/2 -translate-y-1/2 opacity-70" />
          )}
          <div className="argus-scroll relative flex items-start gap-3 overflow-x-auto px-4 pb-3 pt-2">
            {entries.map(({ item, key, exiting, fresh }) => {
              const isSpec = item.kind === "specialist" && item.model;
              const m = item.model ?? "";
              const st = isSpec ? cam.agentStates?.[m] : undefined;
              const verdict = isSpec ? activity.verdicts[m] : undefined;
              const verifying = isSpec && activity.verifying.includes(m);
              const working =
                item.kind === "router" ? activity.routerWorking
                : item.kind === "verifier" ? activity.verifying.length > 0
                : isSpec ? verifying || st?.status === "loading"
                : false;
              const dim =
                offline || cam.pipelineStage === "standby" && item.kind !== "edge"
                  ? true
                  : isSpec ? st?.status === "idle" || st?.status === "standby_for_bolo" : false;
              return (
                <AgentAvatarCard
                  key={key}
                  cameraId={cam.cameraId}
                  kind={item.kind}
                  agentId={item.agentId}
                  model={item.model}
                  viewText={viewTextFor(item.kind, cam, item.model)}
                  working={!!working}
                  alert={isSpec ? alertModels.has(m) : false}
                  stamp={isSpec ? activeStamp(verdict, now) : null}
                  badge={isSpec ? specialistBadge(!!catalog[m]?.identity_only, st?.status) : null}
                  severity={isSpec ? catalog[m]?.severity ?? null : null}
                  dim={!!dim}
                  exiting={exiting}
                  fresh={fresh}
                />
              );
            })}
          </div>
          {specialistCount === 0 && (
            <p className="relative px-4 pb-3 text-center text-xs text-slate-300/90">
              No specialists awake — Stage-1 is observing
            </p>
          )}
        </div>
      )}
    </section>
  );
}

const CameraLane = React.memo(CameraLaneImpl);
export default CameraLane;
export { CameraLane };
