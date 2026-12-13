"use client";
import React, { useMemo } from "react";
import { StatusPill } from "@/components/agents/ui/StatusPill";
import { BG_ASSETS } from "@/lib/avatars";
import type { AgentFlowEvent } from "@/lib/types";
import { searchOpsCharacters } from "@/lib/arena/characters";
import AgentAvatarCard from "./AgentAvatarCard";
import { useExitTransition } from "./useExitTransition";

function SearchOpsLaneImpl({ active, events }: { active: boolean; events: AgentFlowEvent[] }) {
  const specs = useMemo(() => searchOpsCharacters(active), [active]);
  const entries = useExitTransition(specs, (s) => s.key);

  const { working, target, checks } = useMemo(() => {
    const search = events.filter((e) => e.stage === "live_search");
    const last = search[search.length - 1];
    const parsed = [...search].reverse().find((e) => e.action === "search_parsed");
    const tgt = parsed?.extra && typeof parsed.extra.target === "string" ? (parsed.extra.target as string) : null;
    const chk = search.filter((e) => e.action === "search_check").slice(-5).map((e) => ({
      id: e.id,
      label: String(e.extra?.check ?? "check"),
      passed: e.extra?.passed === true,
      cam: e.camera_id ?? "",
    }));
    return { working: !!last && (last.action === "search_started" || last.action === "search_confirm_start"), target: tgt, checks: chk };
  }, [events]);

  if (entries.length === 0) return null;
  return (
    <section aria-label="Search Ops lane" className="overflow-hidden rounded-xl border border-violet-500/40 bg-slate-950/70">
      <header className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-slate-800/80 px-3 py-2">
        <h3 className="text-sm font-semibold text-slate-100">Search Ops</h3>
        <StatusPill tone="violet" pulse>investigating</StatusPill>
        {target && <span className="truncate text-[11px] text-slate-300" title={target}>target: {target}</span>}
        <div className="ml-auto flex flex-wrap gap-1">
          {checks.map((c) => (
            <span key={c.id} title={c.cam ? `${c.label} on ${c.cam}` : c.label}
              className={`rounded-md border px-1.5 py-0.5 font-mono text-[10px] ${c.passed ? "border-green-500/40 text-green-300" : "border-slate-700 text-slate-400"}`}>
              {c.label}{c.passed ? " ✓" : ""}
            </span>
          ))}
        </div>
      </header>
      <div className="argus-scroll flex items-start gap-3 overflow-x-auto px-4 pb-3 pt-2"
        style={{ backgroundImage: `linear-gradient(rgba(2,6,23,0.35), rgba(2,6,23,0.65)), url(${BG_ASSETS.arena})`, backgroundSize: "cover", backgroundPosition: "center bottom" }}>
        {entries.map(({ item, key, exiting, fresh }) => (
          <AgentAvatarCard key={key} cameraId={null} kind={item.kind} agentId={item.agentId} viewText={null}
            working={working} alert={false} stamp={null} badge={null} severity={null} dim={false} exiting={exiting} fresh={fresh} />
        ))}
      </div>
    </section>
  );
}
const SearchOpsLane = React.memo(SearchOpsLaneImpl);
export default SearchOpsLane;
export { SearchOpsLane };
