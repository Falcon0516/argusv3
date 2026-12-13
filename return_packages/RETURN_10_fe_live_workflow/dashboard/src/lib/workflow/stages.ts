import type { FlowStage } from "@/lib/types";

export const STAGE_ORDER: FlowStage[] = [
  "edge_yolo", "stage1_gate", "stage1_vlm", "hysteresis", "pool", "specialist", "stage2_vlm", "live_search", "event_bus",
];
export const STAGE_LABEL: Record<FlowStage, string> = {
  edge_yolo: "Edge YOLO", stage1_gate: "Stage-1 Gate", stage1_vlm: "Stage-1 VLM", hysteresis: "Hysteresis",
  pool: "Pool", specialist: "Specialist", stage2_vlm: "Stage-2 VLM", live_search: "Live Search", event_bus: "EventBus",
};
/** Theme hexes from UX_DIRECTION §1 (cyan / violet / amber / red / green). */
export const STAGE_COLOR: Record<FlowStage, string> = {
  edge_yolo: "#22D3EE", stage1_gate: "#F59E0B", stage1_vlm: "#8B5CF6", hysteresis: "#22D3EE", pool: "#F59E0B",
  specialist: "#22D3EE", stage2_vlm: "#8B5CF6", live_search: "#A78BFA", event_bus: "#22C55E",
};
