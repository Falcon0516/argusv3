"use client";

import { useMemo } from "react";
import type { AgentFlowEvent, FlowStage } from "@/lib/types";
import { useFlowSnapshot } from "./useFlowSnapshot";

/** Filtered events, oldest -> newest. `limit` keeps the newest N. */
export function useFlowEvents(filter?: {
  camera?: string | null;
  stage?: FlowStage;
  action?: string;
  limit?: number;
}): AgentFlowEvent[] {
  const { events } = useFlowSnapshot();
  const camera = filter?.camera ?? null;
  const stage = filter?.stage;
  const action = filter?.action;
  const limit = filter?.limit;
  return useMemo(() => {
    let out = events;
    if (camera || stage || action) {
      out = events.filter(
        (e) =>
          (!camera || e.camera_id === camera) &&
          (!stage || e.stage === stage) &&
          (!action || e.action === action)
      );
    }
    if (typeof limit === "number" && limit >= 0 && out.length > limit) out = out.slice(out.length - limit);
    return out;
  }, [events, camera, stage, action, limit]);
}
