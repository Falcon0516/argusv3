"use client";

import { useSyncExternalStore } from "react";
import { flowStore, type FlowSnapshot } from "@/lib/flowStore";

/** Internal: subscribe to the singleton flow store. Never throws; SSR-safe. */
export function useFlowSnapshot(): FlowSnapshot {
  return useSyncExternalStore(flowStore.subscribe, flowStore.getSnapshot, flowStore.getServerSnapshot);
}
