"use client";

import { useMemo } from "react";
import type { AgentFlowEvent } from "@/lib/types";
import { useFlowSnapshot } from "./useFlowSnapshot";

export function useAgentFlow(): { events: AgentFlowEvent[]; connected: boolean; lastSeq: number } {
  const s = useFlowSnapshot();
  return useMemo(
    () => ({ events: s.events, connected: s.connected, lastSeq: s.lastSeq }),
    [s.events, s.connected, s.lastSeq]
  );
}
