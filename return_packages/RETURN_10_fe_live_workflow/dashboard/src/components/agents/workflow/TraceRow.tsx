"use client";
import React, { memo } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import type { AgentFlowEvent, CoreAgentId } from "@/lib/types";
import { AvatarImage } from "@/components/agents/AvatarImage";
import { getAgentAvatar, getModelAvatar } from "@/lib/avatars";
import { STAGE_COLOR, STAGE_LABEL } from "@/lib/workflow/stages";
import { summarize } from "@/lib/workflow/summarize";

const CORE = new Set(["edge-yolo", "stage1-router", "stage2-verifier", "live-search-investigator"]);
export function fmtTime(ts: string): string {
  const d = new Date(ts); if (Number.isNaN(d.getTime())) return ts.slice(11, 23);
  return `${d.toLocaleTimeString([], { hour12: false })}.${String(d.getMilliseconds()).padStart(3, "0")}`;
}

export interface TraceRowProps { event: AgentFlowEvent; expanded: boolean; onToggle: (id: string) => void }

function TraceRowImpl({ event: e, expanded, onToggle }: TraceRowProps) {
  const color = STAGE_COLOR[e.stage] ?? "#8AA0C0";
  const who = e.agent_id ?? e.model ?? null;
  const def = who ? (CORE.has(who) ? getAgentAvatar(who as CoreAgentId) : getModelAvatar(e.model ?? who)) : null;
  const hasThinking = !!e.thinking;
  return (
    <li className="border-b border-[#1E2B47]/60 px-2 py-1 text-[11px] hover:bg-white/[0.03]" data-seq={e.seq}>
      <div className="flex items-center gap-2">
        <span className="w-[86px] shrink-0 font-mono text-[#8AA0C0]">{fmtTime(e.ts)}</span>
        <span className="w-12 shrink-0 truncate rounded border border-[#1E2B47] px-1 text-center font-mono text-[10px] text-[#8AA0C0]">{e.camera_id ?? "—"}</span>
        <span className="w-[92px] shrink-0 truncate rounded px-1.5 py-px text-center text-[10px] font-semibold" style={{ color, background: `${color}22`, border: `1px solid ${color}55` }}>
          {STAGE_LABEL[e.stage] ?? e.stage}
        </span>
        <span className="w-[120px] shrink-0 truncate font-mono text-[#E6F1FF]">{e.action}</span>
        <span className="h-5 w-5 shrink-0">{def && <AvatarImage def={def} size={20} title={def.label} />}</span>
        <span className="min-w-0 flex-1 truncate text-[#E6F1FF]/90" title={summarize(e)}>{summarize(e)}</span>
        {hasThinking && (
          <button type="button" aria-expanded={expanded} aria-label="Toggle thinking" onClick={() => onToggle(e.id)} className="shrink-0 text-violet-300 hover:text-violet-200">
            {expanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
          </button>
        )}
        <span className="w-[58px] shrink-0 text-right font-mono text-[#8AA0C0]">{e.latency_ms != null ? `${Math.round(e.latency_ms)} ms` : ""}</span>
      </div>
      {hasThinking && expanded && (
        <p className="ml-[100px] mt-1 whitespace-pre-wrap rounded border border-violet-500/30 bg-violet-500/10 px-2 py-1 text-[11px] italic text-violet-100">{e.thinking}</p>
      )}
    </li>
  );
}
export default memo(TraceRowImpl);
