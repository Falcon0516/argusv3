"use client";

import type { PoolView } from "@/lib/flowStore";
import { useFlowSnapshot } from "./useFlowSnapshot";

export function usePoolView(): PoolView {
  return useFlowSnapshot().pool;
}
