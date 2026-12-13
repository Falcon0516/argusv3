"use client";
import { useSyncExternalStore } from "react";
import type { FlowStage } from "@/lib/types";

/** Tiny module-level store so the graph and the trace (siblings, page passes only selectedCamera) share one stage filter. */
let stage: FlowStage | null = null;
const subs = new Set<() => void>();
export const setStageFilter = (s: FlowStage | null) => { if (s !== stage) { stage = s; subs.forEach((f) => f()); } };
const subscribe = (f: () => void) => { subs.add(f); return () => { subs.delete(f); }; };
export function useStageFilter(): [FlowStage | null, (s: FlowStage | null) => void] {
  const s = useSyncExternalStore(subscribe, () => stage, () => null);
  return [s, setStageFilter];
}
