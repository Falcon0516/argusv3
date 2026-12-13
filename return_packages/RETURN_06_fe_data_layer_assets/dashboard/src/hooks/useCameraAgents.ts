"use client";

import type { CameraAgentView } from "@/lib/flowStore";
import { useFlowSnapshot } from "./useFlowSnapshot";

export function useCameraAgents(): Record<string, CameraAgentView> {
  return useFlowSnapshot().cameras;
}
