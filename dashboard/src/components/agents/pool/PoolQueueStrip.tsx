"use client";

import React from "react";
import { ChevronRight, Lock } from "lucide-react";
import { AvatarImage } from "@/components/agents/AvatarImage";
import { getModelAvatar } from "@/lib/avatars";
import type { LruQueueEntry } from "@/lib/pool/choreography";

export interface PoolQueueStripProps {
  queue: LruQueueEntry[];
  selectedCamera?: string | null;
  /** Mini mode (System page): avatars only, no name plates. */
  compact?: boolean;
  className?: string;
}

/** LRU -> MRU mini-avatars with arrows; the first unpinned warm one is marked "next victim". */
export default function PoolQueueStrip({ queue, selectedCamera = null, compact = false, className = "" }: PoolQueueStripProps) {
  const size = compact ? 24 : 34;
  return (
    <div className={`flex flex-wrap items-center gap-1 ${className}`} aria-label="LRU to MRU eviction order">
      <span className="rounded bg-red-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-red-300">LRU</span>
      {queue.length === 0 && <span className="px-1 text-[11px] text-slate-500">no models resident</span>}
      {queue.map((q, i) => {
        const dim = !!selectedCamera && q.slot.camera_id !== selectedCamera && !q.slot.pins.includes(selectedCamera);
        return (
          <React.Fragment key={q.slot.key}>
            {i > 0 && <ChevronRight className="h-3.5 w-3.5 shrink-0 text-slate-600" aria-hidden />}
            <div
              className={`relative flex items-center gap-1.5 rounded-lg border px-1.5 py-1 transition-opacity ${
                q.nextVictim ? "border-red-500/60 bg-red-950/30" : q.pinned ? "border-violet-500/40 bg-violet-950/20" : "border-slate-800 bg-slate-950/60"
              } ${dim ? "opacity-40" : ""}`}
              title={`${q.slot.model}${q.slot.camera_id ? ` @ ${q.slot.camera_id}` : ""}${q.pinned ? " · pinned (cannot be evicted)" : ""}`}
            >
              <AvatarImage def={getModelAvatar(q.slot.model)} size={size} state={q.nextVictim ? "alert" : "idle"} />
              {!compact && (
                <div className="min-w-0 max-w-[110px]">
                  <div className="truncate font-mono text-[10px] text-slate-200">{q.slot.model}</div>
                  <div className="flex items-center gap-1 font-mono text-[9px] text-slate-500">
                    {q.slot.camera_id ?? "—"}
                    {q.pinned && <Lock className="h-2.5 w-2.5 text-violet-300" aria-label="pinned" />}
                  </div>
                </div>
              )}
              {q.nextVictim && (
                <span className="absolute -top-2 left-1 whitespace-nowrap rounded bg-red-600 px-1 font-mono text-[8px] font-bold uppercase text-white">
                  next victim
                </span>
              )}
            </div>
          </React.Fragment>
        );
      })}
      <span className="rounded bg-cyan-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-cyan-200">MRU</span>
    </div>
  );
}
