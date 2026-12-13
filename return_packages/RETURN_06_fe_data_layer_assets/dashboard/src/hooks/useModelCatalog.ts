"use client";

import type { ModelCatalogEntry } from "@/lib/types";
import { useFlowSnapshot } from "./useFlowSnapshot";

export function useModelCatalog(): ModelCatalogEntry[] {
  return useFlowSnapshot().catalog;
}
