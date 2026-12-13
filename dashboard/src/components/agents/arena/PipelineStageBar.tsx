"use client";
import React from "react";
import type { PipelineStage } from "@/lib/types";

const STEPS: { id: PipelineStage; label: string }[] = [
  { id: "observing", label: "Observe" },
  { id: "stage1_routing", label: "Stage-1" },
  { id: "running_specialists", label: "Specialists" },
  { id: "stage2_verifying", label: "Stage-2" },
];

function PipelineStageBarImpl({ stage, offline }: { stage: PipelineStage; offline?: boolean }) {
  const idx = STEPS.findIndex((s) => s.id === stage);
  return (
    <div role="img" aria-label={`Pipeline stage: ${offline ? "offline" : stage.replace(/_/g, " ")}`} className="flex items-center gap-1">
      {STEPS.map((s, i) => {
        const on = !offline && i === idx;
        const done = !offline && idx >= 0 && i < idx;
        return (
          <div key={s.id} className="flex flex-col items-center gap-0.5">
            <span
              className={`h-1 w-9 rounded-full transition-colors ${on ? "bg-cyan-400" : done ? "bg-cyan-400/40" : "bg-slate-700"}`}
            />
            <span className={`text-[9px] ${on ? "text-cyan-300" : "text-slate-500"}`}>{s.label}</span>
          </div>
        );
      })}
    </div>
  );
}
export default React.memo(PipelineStageBarImpl);
