"use client";
import React, { useEffect, useState } from "react";
import { AvatarImage } from "@/components/agents/AvatarImage";
import { ThoughtBubble } from "@/components/agents/ui/ThoughtBubble";
import { StatusPill } from "@/components/agents/ui/StatusPill";
import { FX_ASSETS, getAgentAvatar, getModelAvatar } from "@/lib/avatars";
import type { CoreAgentId, Severity } from "@/lib/types";
import { useLatestThinking } from "@/hooks";
import { EXIT_MS, type CharacterKind } from "@/lib/arena/characters";
import { thoughtFor } from "@/lib/arena/thought";
import { useSecondTick } from "./useSecondTick";

export interface AgentAvatarCardProps {
  cameraId: string | null;   // null = Search Ops lane (global)
  kind: CharacterKind;
  agentId: string;
  model?: string;
  /** real per-camera text for this character (computed once per lane) */
  viewText: string | null;
  working: boolean;
  alert: boolean;
  stamp: "confirmed" | "suppressed" | null;
  badge: string | null;
  severity: Severity | null;
  dim: boolean;
  exiting: boolean;
  fresh: boolean;
  size?: number;
}

const SEV: Record<Severity, string> = { info: "#22D3EE", warning: "#F59E0B", critical: "#EF4444" };
const CORE_RING = "#8B5CF6";

function ringColor(p: AgentAvatarCardProps): string {
  if (p.stamp === "confirmed") return "#22C55E";
  if (p.stamp === "suppressed") return "#64748B";
  if (p.alert) return SEV.critical;
  if (p.kind !== "specialist") return p.kind === "edge" ? SEV.info : CORE_RING;
  return p.severity ? SEV[p.severity] : SEV.info;
}

function AgentAvatarCardImpl(p: AgentAvatarCardProps) {
  const size = p.size ?? 128;
  const now = useSecondTick();
  const hook = useLatestThinking({ camera: p.cameraId, agentId: p.agentId });
  const thought = thoughtFor({ kind: p.kind, viewText: p.viewText, hook, working: p.working, nowMs: now });

  const def = p.kind === "specialist" && p.model ? getModelAvatar(p.model) : getAgentAvatar(p.agentId as CoreAgentId);
  const state = p.alert ? "alert" : p.working ? "working" : p.dim ? "dim" : "idle";
  const color = ringColor(p);

  // one-shot spawn burst overlay
  const [showSpawn, setShowSpawn] = useState(p.fresh && !p.exiting);
  useEffect(() => {
    if (!showSpawn) return;
    const t = setTimeout(() => setShowSpawn(false), EXIT_MS);
    return () => clearTimeout(t);
  }, [showSpawn]);

  const full = thought.text ?? "No recent activity";
  const label = `${def.label}${p.model && p.cameraId ? ` on ${p.cameraId}` : ""}. ${
    thought.streaming ? "Thinking…" : thought.kind === "idle" ? "Idle." : full
  }${p.badge ? ` ${p.badge}.` : ""}${p.stamp ? ` Verdict: ${p.stamp}.` : ""}`;

  const anchorX = def.headAnchor?.x ?? 0.5;
  const rootAnim = p.exiting ? "argus-anim-evict" : p.fresh ? "argus-anim-spawn" : "";

  return (
    <div
      role="group"
      tabIndex={0}
      aria-label={label}
      title={thought.text ? `${def.label}: ${thought.text}` : def.label}
      className={`relative flex shrink-0 flex-col items-center rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-cyan-400/70 ${rootAnim}`}
      style={{ width: size + 24, ...(p.exiting ? { animationFillMode: "forwards", pointerEvents: "none" } : null) }}
      data-agent={p.agentId}
      data-state={state}
    >
      {/* thought bubble above head; tail follows headAnchor.x */}
      <div className="flex h-[78px] w-full items-end justify-center overflow-hidden pb-1">
        <div style={{ transform: `translateX(${Math.round((anchorX - 0.5) * size)}px)`, maxWidth: size + 20 }}>
          <ThoughtBubble
            text={thought.text}
            kind={thought.kind}
            streaming={thought.streaming}
            maxChars={90}
            className="argus-anim-bubble-pop"
          />
        </div>
      </div>

      {/* avatar + severity ring + FX */}
      <div className={`relative ${p.working ? "argus-anim-float" : ""} ${p.alert ? "argus-anim-alert-shake" : ""}`} style={{ width: size, height: size }}>
        <span
          aria-hidden
          className="pointer-events-none absolute inset-1 rounded-full"
          style={{ boxShadow: `0 0 0 2px ${color}, 0 0 ${p.alert || p.stamp ? 22 : 12}px ${color}66` }}
        />
        <AvatarImage def={def} size={size} state={state} title={def.label} />
        {showSpawn && !p.exiting && (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={FX_ASSETS.spawn} alt="" aria-hidden className="argus-anim-spawn pointer-events-none absolute inset-0 h-full w-full object-contain" />
        )}
        {p.exiting && (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={FX_ASSETS.evict} alt="" aria-hidden className="argus-anim-evict pointer-events-none absolute inset-0 h-full w-full object-contain" style={{ animationFillMode: "forwards" }} />
        )}
        {p.stamp && (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={p.stamp === "confirmed" ? FX_ASSETS.confirmStamp : FX_ASSETS.suppressStamp}
            alt={p.stamp === "confirmed" ? "Confirmed by Stage-2 verifier" : "Suppressed by Stage-2 verifier"}
            className="argus-anim-stamp-in pointer-events-none absolute -bottom-1 -right-2 h-14 w-14 object-contain"
          />
        )}
      </div>

      {/* nameplate */}
      <div
        className="mt-1.5 max-w-full truncate rounded-md border bg-slate-950/80 px-2 py-0.5 text-center text-[11px] font-medium text-slate-100"
        style={{ borderColor: `${color}88` }}
      >
        {def.label}
      </div>
      <div className="mt-1 flex h-5 items-center">
        {p.badge ? (
          <StatusPill tone={p.badge === "Standby for BOLO" ? "violet" : "info"}>{p.badge}</StatusPill>
        ) : p.kind === "specialist" && p.stamp === null && p.working ? (
          <StatusPill tone="warning" pulse>verifying</StatusPill>
        ) : null}
      </div>
    </div>
  );
}

const AgentAvatarCard = React.memo(AgentAvatarCardImpl);
export default AgentAvatarCard;
export { AgentAvatarCard };
