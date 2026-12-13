import type { CameraAgentView } from "@/hooks";
import type { CoreAgentId } from "@/lib/types";

export type CharacterKind = "edge" | "router" | "specialist" | "verifier" | "investigator";

export interface CharacterSpec {
  /** Stable React key, unique within a lane. */
  key: string;
  kind: CharacterKind;
  /** CoreAgentId for core agents, registry model name for specialists. */
  agentId: string;
  /** Registry model name (specialists only). */
  model?: string;
}

export const THOUGHT_IDLE_MS = 20_000;
export const SEARCH_FRESH_MS = 60_000;
export const STAMP_MS = 3_000;
export const EXIT_MS = 700;

const CORE_ID: Record<"edge" | "router" | "verifier" | "investigator", CoreAgentId> = {
  edge: "edge-yolo",
  router: "stage1-router",
  verifier: "stage2-verifier",
  investigator: "live-search-investigator",
};

/**
 * Pipeline order for one camera lane:
 * Edge YOLO -> Stage-1 Router -> active specialists (activeModels order) -> Stage-2 Verifier.
 * The Live-Search Investigator never lives in a camera lane; it is shown in the Search Ops lane
 * only while `searchActive` is true (see `searchOpsCharacters`).
 */
export function laneCharacters(view: Pick<CameraAgentView, "activeModels">, searchActive: boolean): CharacterSpec[] {
  void searchActive; // reserved: identity-only specialists change *badge*, not ordering (see specialistBadge)
  const seen = new Set<string>();
  const specialists: CharacterSpec[] = [];
  for (const m of view.activeModels ?? []) {
    if (!m || seen.has(m)) continue;
    seen.add(m);
    specialists.push({ key: `spec:${m}`, kind: "specialist", agentId: m, model: m });
  }
  return [
    { key: "core:edge", kind: "edge", agentId: CORE_ID.edge },
    { key: "core:router", kind: "router", agentId: CORE_ID.router },
    ...specialists,
    { key: "core:verifier", kind: "verifier", agentId: CORE_ID.verifier },
  ];
}

export function searchOpsCharacters(searchActive: boolean): CharacterSpec[] {
  return searchActive
    ? [{ key: "core:investigator", kind: "investigator", agentId: CORE_ID.investigator }]
    : [];
}

/** Badge for identity-only models; null for ordinary specialists. */
export function specialistBadge(
  identityOnly: boolean,
  status: string | undefined,
): "Standby for BOLO" | "Search specialist" | null {
  if (!identityOnly) return null;
  return status === "standby_for_bolo" ? "Standby for BOLO" : "Search specialist";
}
