"use client";

import React from "react";
import { Lock, Radio } from "lucide-react";
import { AvatarImage } from "@/components/agents/AvatarImage";
import { FX_ASSETS, POOL_ASSETS, getModelAvatar } from "@/lib/avatars";
import {
  ART_FOR_PHASE,
  ART_IN_BAY,
  AVATAR_IN_BAY,
  bayCaption,
  bayRect,
  type BayPhase,
  type BayState,
} from "@/lib/pool/choreography";

const EVICT_RING_MS = 1500; // matches PoolView.evicting's window; the ring is indicative, never gates state

export interface PoolBayProps {
  bay: BayState;
  /** Highest lruRank currently in the pool (to label the MRU bay). */
  maxRank: number;
  selectedCamera?: string | null;
  now: number;
}

export function bayMatchesCamera(bay: BayState, cam: string | null | undefined): boolean {
  if (!cam) return true;
  return bay.cameraId === cam || bay.pins.includes(cam) || bay.reservedFor?.cameraId === cam;
}

export function rankLabel(bay: BayState, maxRank: number, long = true): string | null {
  if (bay.phase === "evicting") return long ? "LRU · terminating" : "LRU";
  if (!bay.slot && bay.phase !== "materializing") return null;
  if (bay.nextVictim) return long ? "LRU · next victim" : "LRU";
  if (bay.lruRank == null) return null;
  if (maxRank > 0 && bay.lruRank === maxRank) return "MRU";
  return `#${bay.lruRank + 1}`;
}

export const PHASE_TONE: Record<BayPhase, { text: string; ring: string; dot: string }> = {
  empty: { text: "text-slate-500", ring: "ring-slate-700", dot: "bg-slate-600" },
  loading: { text: "text-amber-300", ring: "ring-amber-400/70", dot: "bg-amber-400" },
  warm: { text: "text-cyan-300", ring: "ring-cyan-400/50", dot: "bg-cyan-400" },
  pinned: { text: "text-violet-300", ring: "ring-violet-400/70", dot: "bg-violet-400" },
  evicting: { text: "text-red-300", ring: "ring-red-500/80", dot: "bg-red-500" },
  disintegrating: { text: "text-red-300", ring: "ring-red-500/50", dot: "bg-red-500" },
  materializing: { text: "text-emerald-300", ring: "ring-emerald-400/70", dot: "bg-emerald-400" },
};

/** Stage overlay: art + avatar + FX for one bay, positioned on the container art by measured percentages. */
export default function PoolBay({ bay, maxRank, selectedCamera = null, now }: PoolBayProps) {
  const rect = bayRect(bay.index);
  const phase = bay.phase;
  const art = POOL_ASSETS[ART_FOR_PHASE[phase]];
  const matches = bayMatchesCamera(bay, selectedCamera);
  const dimmed = !!selectedCamera && !matches;
  const highlighted = !!selectedCamera && matches && !!bay.key;
  const showAvatar = !!bay.model && phase !== "empty";
  const silhouette = phase === "loading";
  const label = rankLabel(bay, maxRank, false);

  const avatarWrap =
    phase === "evicting"
      ? "argus-anim-alert-shake rounded-lg ring-2 ring-red-500/80"
      : phase === "disintegrating"
      ? "argus-anim-evict [animation-fill-mode:forwards]"
      : phase === "materializing"
      ? "argus-anim-spawn [animation-fill-mode:forwards]"
      : "";

  const progress = phase === "evicting" ? Math.min(1, Math.max(0, (now - bay.since) / EVICT_RING_MS)) : 0;

  return (
    <div
      data-bay={bay.index}
      data-phase={phase}
      className={`absolute overflow-visible rounded-md transition-opacity duration-300 ${
        highlighted ? "shadow-[0_0_0_2px_rgba(34,211,238,0.85)]" : ""
      }`}
      style={{
        left: `${rect.left}%`,
        top: `${rect.top}%`,
        width: `${rect.width}%`,
        height: `${rect.height}%`,
        opacity: dimmed ? 0.4 : 1,
      }}
    >
      {/* per-state pod art, scaled so its opaque pod lines up with the measured bay rectangle */}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={art}
        alt={`Bay ${bay.index + 1}: ${bayCaption(bay)}`}
        draggable={false}
        className="pointer-events-none absolute max-w-none select-none"
        style={{
          left: `${ART_IN_BAY.left}%`,
          top: `${ART_IN_BAY.top}%`,
          width: `${ART_IN_BAY.width}%`,
          height: `${ART_IN_BAY.height}%`,
        }}
      />

      {/* model avatar standing on the floor pad */}
      {showAvatar && bay.model && (
        <div
          className="absolute"
          style={{ left: `${AVATAR_IN_BAY.left}%`, width: `${AVATAR_IN_BAY.width}%`, bottom: `${AVATAR_IN_BAY.bottom}%` }}
        >
          <div className={`relative aspect-square w-full overflow-hidden ${avatarWrap}`}>
            <AvatarImage
              def={getModelAvatar(bay.model)}
              size="100%"
              state={phase === "evicting" ? "alert" : phase === "loading" ? "working" : "idle"}
              className={silhouette ? "brightness-0 opacity-80 drop-shadow-[0_0_6px_rgba(245,158,11,0.8)]" : ""}
              title={bay.model}
            />
            {silhouette && (
              <div className="pointer-events-none absolute inset-0 overflow-hidden">
                <div className="argus-anim-load-scan absolute inset-x-0 top-0 h-[3px] bg-amber-300/90 shadow-[0_0_8px_rgba(252,211,77,0.9)]" />
              </div>
            )}
          </div>
        </div>
      )}

      {/* FX bursts */}
      {phase === "disintegrating" && (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={FX_ASSETS.evict}
          alt=""
          aria-hidden
          draggable={false}
          className="argus-anim-evict pointer-events-none absolute inset-x-[-10%] bottom-[2%] w-[120%] max-w-none [animation-fill-mode:forwards]"
        />
      )}
      {phase === "materializing" && (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={FX_ASSETS.spawn}
          alt=""
          aria-hidden
          draggable={false}
          className="argus-anim-spawn pointer-events-none absolute inset-x-[-10%] bottom-[2%] w-[120%] max-w-none [animation-fill-mode:forwards]"
        />
      )}

      {/* termination countdown ring */}
      {phase === "evicting" && (
        <svg className="pointer-events-none absolute right-[6%] top-[3%] h-[14%] w-auto" viewBox="0 0 24 24" aria-hidden>
          <circle cx="12" cy="12" r="9" fill="rgba(2,6,23,0.7)" stroke="rgba(239,68,68,0.25)" strokeWidth="3" />
          <circle
            cx="12" cy="12" r="9" fill="none" stroke="#EF4444" strokeWidth="3" strokeLinecap="round"
            strokeDasharray={`${2 * Math.PI * 9}`} strokeDashoffset={`${2 * Math.PI * 9 * (1 - progress)}`}
            transform="rotate(-90 12 12)"
          />
        </svg>
      )}

      {/* rank badge */}
      {label && (
        <span
          title={rankLabel(bay, maxRank, true) ?? undefined}
          className={`pointer-events-none absolute left-1/2 top-[1.5%] -translate-x-1/2 whitespace-nowrap rounded border bg-slate-950/85 px-1 font-mono text-[8px] leading-4 sm:text-[9px] ${
            bay.nextVictim || phase === "evicting" ? "border-red-500/60 text-red-300" : "border-cyan-500/40 text-cyan-200"
          }`}
        >
          {label}
        </span>
      )}

      {phase === "pinned" && (
        <Lock className="pointer-events-none absolute left-[8%] top-[3%] h-3 w-3 text-violet-300" aria-hidden />
      )}

      {/* memory-limited bay: dimmed + hatched */}
      {bay.memoryLimited && phase === "empty" && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center rounded-md bg-slate-950/60 [background-image:repeating-linear-gradient(135deg,rgba(148,163,184,0.10)_0_6px,transparent_6px_12px)]">
          <span className="rounded bg-slate-950/80 px-1.5 py-0.5 text-center font-mono text-[8px] uppercase tracking-wide text-slate-400 sm:text-[9px]">
            memory-limited
          </span>
        </div>
      )}

      {/* reserved for an incoming model while the victim is terminated */}
      {bay.reservedFor && (
        <span className="pointer-events-none absolute bottom-[1%] left-1/2 max-w-[120%] -translate-x-1/2 truncate rounded bg-amber-500/20 px-1 font-mono text-[8px] text-amber-200 sm:text-[9px]">
          next: {bay.reservedFor.model}
        </span>
      )}
    </div>
  );
}

/** Detail plate under the stage for one bay: name, camera chip, infer count, load_ms, lease, caption. */
export function PoolBayInfo({
  bay, maxRank, leaseS, yielded, selectedCamera = null,
}: {
  bay: BayState; maxRank: number; leaseS: number | null; yielded: boolean; selectedCamera?: string | null;
}) {
  const tone = PHASE_TONE[bay.phase];
  const dimmed = !!selectedCamera && !bayMatchesCamera(bay, selectedCamera);
  const rank = rankLabel(bay, maxRank, true);
  const cams = bay.pins.length > 0 ? bay.pins : bay.cameraId ? [bay.cameraId] : [];
  const transient = bay.phase === "evicting" || bay.phase === "loading" || bay.phase === "disintegrating" || bay.phase === "materializing";

  return (
    <div
      data-bay-info={bay.index}
      className={`min-w-0 rounded-lg border bg-slate-950/60 p-2 transition-opacity duration-300 ${
        bay.phase === "evicting" ? "border-red-500/50" : bay.phase === "loading" ? "border-amber-500/40" : "border-slate-800"
      } ${dimmed ? "opacity-40" : ""}`}
    >
      <div className="flex items-center justify-between gap-1">
        <span className="font-mono text-[10px] text-slate-500">BAY {bay.index + 1}</span>
        <span className={`flex items-center gap-1 text-[10px] font-semibold uppercase ${tone.text}`}>
          <span className={`h-1.5 w-1.5 rounded-full ${tone.dot} ${transient ? "animate-pulse" : ""}`} />
          {bay.phase === "empty" && bay.memoryLimited ? "limited" : bay.phase}
        </span>
      </div>

      <div className="mt-1 truncate font-mono text-xs font-semibold text-slate-100" title={bay.model ?? undefined}>
        {bay.model ?? (bay.reservedFor ? `→ ${bay.reservedFor.model}` : "—")}
      </div>

      {bay.model ? (
        <div className="mt-1 flex flex-wrap items-center gap-1">
          {cams.map((c) => (
            <span
              key={c}
              className={`inline-flex items-center gap-0.5 rounded px-1 py-0.5 font-mono text-[10px] transition ${
                yielded ? "bg-amber-400/30 text-amber-200 ring-1 ring-amber-400" : "bg-cyan-500/15 text-cyan-200"
              }`}
              title={yielded ? "lease yielded" : "camera binding"}
            >
              <Radio className="h-2.5 w-2.5" aria-hidden />
              {c}
            </span>
          ))}
          {rank && (
            <span className={`rounded px-1 py-0.5 font-mono text-[10px] ${bay.nextVictim || bay.phase === "evicting" ? "bg-red-500/15 text-red-300" : "bg-slate-800 text-slate-300"}`}>
              {rank}
            </span>
          )}
        </div>
      ) : null}

      {bay.model && (
        <div className="mt-1 flex items-center justify-between font-mono text-[10px] text-slate-400">
          <span title="inferences served">inf {bay.inferCount ?? 0}</span>
          <span title="model load time">{bay.loadMs != null ? `load ${Math.round(bay.loadMs)} ms` : "load —"}</span>
        </div>
      )}

      {bay.phase === "pinned" && (
        <div className="mt-1 flex items-center gap-1 font-mono text-[10px] text-violet-300">
          <Lock className="h-2.5 w-2.5" aria-hidden />
          {leaseS != null ? `lease ${leaseS.toFixed(1)}s` : "leased"}
        </div>
      )}

      <div className={`mt-1 truncate text-[10px] ${transient || bay.reservedFor ? tone.text : "text-slate-500"}`} title={bayCaption(bay)}>
        {bayCaption(bay)}
        {bay.reservedFor && bay.phase !== "empty" ? ` · next: ${bay.reservedFor.model}` : ""}
      </div>
    </div>
  );
}
