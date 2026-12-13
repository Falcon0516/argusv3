// DEV ONLY — never import from app code. Fixture scenarios for rendering the arena without a backend.
import type { AgentFlowEvent, ModelCatalogEntry } from "@/lib/types";
import type { CameraAgentView } from "@/hooks";

export interface ArenaFixture {
  cameras: Record<string, CameraAgentView>;
  events: AgentFlowEvent[];
  catalog: ModelCatalogEntry[];
  connected: boolean;
}

const iso = (agoMs: number) => new Date(Date.now() - agoMs).toISOString();
let seq = 0;
const ev = (p: Partial<AgentFlowEvent> & Pick<AgentFlowEvent, "stage" | "action">, agoMs = 1000): AgentFlowEvent =>
  ({ id: `fx-${++seq}`, seq, ts: iso(agoMs), ...p });

const cat = (name: string, severity: ModelCatalogEntry["severity"], identity_only = false): ModelCatalogEntry => ({
  name, kind: "ultralytics", severity, stateful: false, router_hint: "", alert_labels: [], identity_only, avatar_path: `/avatars/models/${name}.png`,
});
export const CATALOG: ModelCatalogEntry[] = [
  cat("realtime-weapon-detection", "critical"), cat("Crowd_Density_Estimator", "warning"),
  cat("face-recognition-live", "info", true), cat("person-reid-search", "info", true),
];

const cam = (id: number, over: Partial<CameraAgentView> = {}): CameraAgentView => ({
  cameraId: `cam${id}`, name: `Camera ${id}`, connected: true, pipelineStage: "observing", lastGateTrigger: "heartbeat",
  stage1Thinking: "Quiet corridor, one person walking; nothing for specialists yet.", stage2Thinking: null,
  activeModels: [], agentStates: {}, lastVlmKeyIndex: 5, lastVlmLatencyMs: 284, counts: { person: 1, vehicle: 0 }, fps: 14.8, ...over,
});

export function scenario(name: "zero" | "three" | "six" | "offline" | "search"): ArenaFixture {
  const base: ArenaFixture = { cameras: {}, events: [], catalog: CATALOG, connected: true };
  if (name === "offline") return { ...base, connected: false };
  if (name === "zero") return { ...base, cameras: { cam1: cam(1) } };
  const three = cam(1, {
    pipelineStage: "stage2_verifying", lastGateTrigger: "count_delta", stage2Thinking: "Dark object in hand matches a pistol silhouette; confirming.",
    counts: { person: 3, vehicle: 1 },
    activeModels: ["realtime-weapon-detection", "Crowd_Density_Estimator", "face-recognition-live"],
    agentStates: {
      "realtime-weapon-detection": { status: "running", last_label: "Pistol", last_confidence: 0.82, last_infer_ms: 41 },
      "Crowd_Density_Estimator": { status: "running", last_label: "crowd", last_confidence: 0.64, last_infer_ms: 58 },
      "face-recognition-live": { status: "standby_for_bolo" },
    },
  });
  const events: AgentFlowEvent[] = [
    ev({ stage: "stage1_vlm", action: "router_decision", camera_id: "cam1", agent_id: "stage1-router" }, 4000),
    ev({ stage: "stage2_vlm", action: "verify_start", camera_id: "cam1", agent_id: "stage2-verifier", model: "realtime-weapon-detection" }, 1500),
    ev({ stage: "stage2_vlm", action: "verify_result", camera_id: "cam1", agent_id: "stage2-verifier", model: "Crowd_Density_Estimator", confirmed: false }, 800),
    ev({ stage: "stage2_vlm", action: "verify_result", camera_id: "cam1", agent_id: "stage2-verifier", model: "realtime-weapon-detection", confirmed: true }, 400),
  ];
  if (name === "three") return { ...base, cameras: { cam1: three }, events };
  if (name === "search") return {
    ...base, cameras: { cam1: three }, events: [...events,
      ev({ stage: "live_search", action: "search_started", agent_id: "live-search-investigator", extra: { investigation_id: "inv1" } }, 9000),
      ev({ stage: "live_search", action: "search_parsed", agent_id: "live-search-investigator", extra: { investigation_id: "inv1", target: "red jacket, backpack" }, thinking: "Looking for a person in a red jacket carrying a backpack." }, 8000),
      ev({ stage: "live_search", action: "search_check", camera_id: "cam1", extra: { investigation_id: "inv1", check: "hsv_prefilter", passed: true } }, 3000)],
  };
  const cams: Record<string, CameraAgentView> = {};
  for (let i = 1; i <= 6; i++) cams[`cam${i}`] = i === 1 ? three : i === 6 ? cam(6, { connected: false, pipelineStage: "standby" }) : cam(i, i % 2 ? { activeModels: ["person-reid-search"], agentStates: { "person-reid-search": { status: "idle" } }, pipelineStage: "running_specialists" } : {});
  return { ...base, cameras: cams, events };
}

declare global { // eslint-disable-next-line no-var
  var __ARENA_FIXTURE__: ArenaFixture | undefined;
}
export function installFixture(f: ArenaFixture | undefined) { globalThis.__ARENA_FIXTURE__ = f; }
