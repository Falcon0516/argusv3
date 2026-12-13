"use client";

import { useMemo } from "react";
import { latestThinking, type ThinkingKind } from "@/lib/flowStore";
import { useFlowSnapshot } from "./useFlowSnapshot";

export function useLatestThinking(scope: { camera?: string | null; agentId: string }): {
  text: string | null;
  ts: string | null;
  kind: ThinkingKind;
} {
  const s = useFlowSnapshot();
  const camera = scope.camera ?? null;
  const agentId = scope.agentId;
  return useMemo(
    () => latestThinking(s.events, { camera, agentId }, s.nowMs || Date.now(), s.cameras),
    [s.events, s.nowMs, s.cameras, camera, agentId]
  );
}
