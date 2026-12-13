"use client";
import React, { useMemo, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import type { AgentFlowEvent } from "@/lib/types";
import { useFlowEvents } from "@/hooks";
import { AvatarImage } from "@/components/agents/AvatarImage";
import { getAgentAvatar } from "@/lib/avatars";
import { ThoughtBubble } from "@/components/agents/ui/ThoughtBubble";
import { summarize } from "@/lib/workflow/summarize";

type StepState = "pending" | "active" | "done" | "failed";
const CHECKS = new Set(["face", "reid", "alpr", "plate_ocr"]);
const ex = (e: AgentFlowEvent, k: string) => (e.extra as Record<string, unknown> | null | undefined)?.[k];

export interface SearchReasoningPanelProps { investigationId: string | null | undefined; running?: boolean; className?: string }

export default function SearchReasoningPanel({ investigationId, running, className }: SearchReasoningPanelProps) {
  const all = useFlowEvents({ stage: "live_search", limit: 500 });
  const [userOpen, setUserOpen] = useState<boolean | null>(null);

  const evs = useMemo(
    () => (investigationId ? all.filter((e) => ex(e, "investigation_id") === investigationId).sort((a, b) => a.seq - b.seq) : []),
    [all, investigationId],
  );

  const view = useMemo(() => {
    const has = (a: string) => evs.some((e) => e.action === a);
    const stopped = has("search_stopped"), matched = has("search_match");
    const pre = evs.filter((e) => e.action === "search_check" && ex(e, "check") === "hsv_prefilter");
    const chk = evs.filter((e) => e.action === "search_check" && CHECKS.has(String(ex(e, "check"))));
    const starts = evs.filter((e) => e.action === "search_confirm_start").length;
    const results = evs.filter((e) => e.action === "search_confirm_result");
    const stat = (list: AgentFlowEvent[]) => `${list.filter((e) => ex(e, "passed")).length}/${list.length} passed`;
    const steps: { key: string; label: string; state: StepState; detail: string }[] = [
      { key: "parsed", label: "Query parsed", state: has("search_parsed") ? "done" : evs.length ? "active" : "pending",
        detail: has("search_parsed") ? `target: ${String(ex(evs.find((e) => e.action === "search_parsed")!, "target") ?? "?")}` : "" },
      { key: "pre", label: "HSV prefilter", state: pre.length ? "done" : "pending", detail: pre.length ? stat(pre) : "" },
      { key: "chk", label: "Face / ReID / ALPR checks", state: chk.length ? (chk.some((e) => ex(e, "passed")) ? "done" : "failed") : "pending", detail: chk.length ? stat(chk) : "" },
      { key: "vlm", label: "VLM confirm", state: starts > results.length ? "active" : results.length ? (results.some((e) => e.confirmed) ? "done" : "failed") : "pending",
        detail: results.length ? `${results.filter((e) => e.confirmed).length}/${results.length} confirmed` : starts ? "confirming…" : "" },
      { key: "match", label: "Cross-camera match", state: matched ? "done" : "pending",
        detail: matched ? `${evs.filter((e) => e.action === "search_match").length} match(es)` : "" },
    ];
    const withThinking = [...evs].reverse().find((e) => !!e.thinking) ?? null;
    const confirming = starts > results.length;
    return { steps, stopped, matched, withThinking, confirming, last: evs[evs.length - 1] ?? null };
  }, [evs]);

  if (!investigationId) return null;
  const isRunning = running ?? (evs.length > 0 && !view.stopped);
  const open = userOpen ?? isRunning; // default open while an investigation is running
  const dot: Record<StepState, string> = { pending: "bg-slate-700", active: "bg-cyan-400 animate-pulse", done: "bg-green-500", failed: "bg-red-500" };

  return (
    <section className={`rounded-xl border border-violet-500/30 bg-slate-900/75 ${className ?? ""}`} aria-label="Investigator reasoning">
      <button type="button" onClick={() => setUserOpen(!open)} aria-expanded={open} className="flex w-full items-center gap-2 px-4 py-3 text-left">
        <AvatarImage def={getAgentAvatar("live-search-investigator")} size={28} state={isRunning ? "working" : "idle"} />
        <span className="flex-1">
          <span className="block text-sm font-semibold text-slate-100">Investigator reasoning</span>
          <span className="block text-[11px] text-slate-400">{evs.length ? `${evs.length} live events · ${view.stopped ? "stopped" : isRunning ? "running" : "idle"}` : "waiting for live-search events"}</span>
        </span>
        {open ? <ChevronDown className="h-4 w-4 text-slate-400" /> : <ChevronRight className="h-4 w-4 text-slate-400" />}
      </button>
      {open && (
        <div className="space-y-3 border-t border-slate-800 px-4 py-3">
          <ThoughtBubble text={view.withThinking?.thinking ?? null} kind="search" streaming={isRunning && (view.confirming || !view.withThinking)} maxChars={600} />
          <ol className="space-y-2">
            {view.steps.map((s, i) => (
              <li key={s.key} className="flex items-start gap-2 text-xs">
                <span className="mt-1 flex flex-col items-center">
                  <span className={`h-2.5 w-2.5 rounded-full ${dot[s.state]}`} />
                  {i < view.steps.length - 1 && <span className="mt-1 h-4 w-px bg-slate-700" />}
                </span>
                <span className="flex-1">
                  <span className={s.state === "pending" ? "text-slate-500" : "text-slate-100"}>{s.label}</span>
                  {s.detail && <span className="ml-2 text-[11px] text-slate-400">{s.detail}</span>}
                </span>
              </li>
            ))}
          </ol>
          {view.last && <p className="truncate font-mono text-[10px] text-slate-500" title={summarize(view.last)}>last: {view.last.action} · {summarize(view.last)}</p>}
        </div>
      )}
    </section>
  );
}
