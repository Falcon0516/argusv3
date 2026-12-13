import type { CoreAgentId, Severity } from "@/lib/types";
import manifestJson from "../../public/avatars/asset_manifest.json";

export type AvatarGroup = "agent" | "model" | "pool" | "fx" | "node" | "bg";

export interface AvatarDef {
  id: string;
  label: string;
  src: string;
  group: AvatarGroup;
  accent: string; // hex
  severity?: Severity;
  fallbackIcon: string; // lucide icon name
  headAnchor?: { x: number; y: number }; // 0..1 of image box
}

type ManifestEntry = { content_bbox_norm?: number[] };
const manifest = manifestJson as unknown as Record<string, ManifestEntry>;

const BASE = "/avatars";

const ACCENT = {
  violet: "#8B5CF6",
  critical: "#EF4444",
  warning: "#F59E0B",
  info: "#22D3EE",
  neutral: "#8AA0C0",
} as const;

/** Head anchor from the manifest: x = horizontal centre of content, y = top of content. */
function anchorFor(relPath: string): { x: number; y: number } | undefined {
  const bb = manifest[relPath]?.content_bbox_norm;
  if (!bb || bb.length < 4) return undefined;
  return { x: (bb[0] + bb[2]) / 2, y: bb[1] };
}

const CORE: Record<CoreAgentId, { label: string; file: string; icon: string }> = {
  "edge-yolo": { label: "Edge YOLO", file: "edge-yolo.png", icon: "ScanEye" },
  "stage1-router": { label: "Stage-1 Router", file: "stage1-router.png", icon: "Route" },
  "stage2-verifier": { label: "Stage-2 Verifier", file: "stage2-verifier.png", icon: "ShieldCheck" },
  "live-search-investigator": {
    label: "Live Search Investigator",
    file: "live-search-investigator.png",
    icon: "Search",
  },
};

const AGENT_DEFS = Object.fromEntries(
  (Object.keys(CORE) as CoreAgentId[]).map((id) => {
    const c = CORE[id];
    const rel = `agents/${c.file}`;
    const def: AvatarDef = {
      id,
      label: c.label,
      src: `${BASE}/${rel}`,
      group: "agent",
      accent: ACCENT.violet,
      fallbackIcon: c.icon,
      headAnchor: anchorFor(rel),
    };
    return [id, def];
  })
) as Record<CoreAgentId, AvatarDef>;

const MODEL_SPECS: Array<[string, Severity, string, string]> = [
  // name, severity, label, lucide icon
  ["Crowd_Density_Estimator", "warning", "Crowd Density", "Users"],
  ["EMERGENCY_VEHICLE_DETECTION", "info", "Emergency Vehicle", "Siren"],
  ["Smart-Traffic-Violation-Detection", "warning", "Smart Traffic Violation", "TrafficCone"],
  ["traffic-violation-live", "warning", "Traffic Violation Live", "TrafficCone"],
  ["Vehicle-Speed-Estimation-System", "warning", "Vehicle Speed", "Gauge"],
  ["accident-detection", "critical", "Accident Detection", "CarFront"],
  ["alpr-webcam", "info", "ALPR", "ScanText"],
  ["face-recognition-live", "warning", "Face Recognition", "ScanFace"],
  ["person-tracking-live", "info", "Person Tracking", "Footprints"],
  ["person-reid-search", "info", "Person Re-ID", "UserSearch"],
  ["pose-anomaly-live", "critical", "Pose Anomaly", "PersonStanding"],
  ["Unattended-Baggage-Detection", "critical", "Unattended Baggage", "Luggage"],
  ["fire-and-smoke-detection", "critical", "Fire & Smoke", "Flame"],
  ["realtime-weapon-detection", "critical", "Weapon Detection", "Crosshair"],
  ["shoplifting-detection", "warning", "Shoplifting", "ShoppingBag"],
  ["vandal-vision", "warning", "Vandal Vision", "SprayCan"],
  ["waste-dumping-detection", "info", "Waste Dumping", "Trash2"],
  ["pothole-damage-detection", "info", "Pothole Damage", "Construction"],
];

const MODEL_DEFS: Record<string, AvatarDef> = Object.fromEntries(
  MODEL_SPECS.map(([name, sev, label, icon]) => {
    const rel = `models/${name}.png`;
    const def: AvatarDef = {
      id: name,
      label,
      src: `${BASE}/${rel}`,
      group: "model",
      accent: ACCENT[sev],
      severity: sev,
      fallbackIcon: icon,
      headAnchor: anchorFor(rel),
    };
    return [name, def];
  })
);

const MODEL_DEFS_LOWER: Record<string, AvatarDef> = Object.fromEntries(
  Object.entries(MODEL_DEFS).map(([k, v]) => [k.toLowerCase(), v])
);

/** Never throws. Unknown model -> generic def with a neutral icon. */
export function getModelAvatar(modelName: string): AvatarDef {
  const name = typeof modelName === "string" ? modelName : "";
  const hit = MODEL_DEFS[name] ?? MODEL_DEFS_LOWER[name.toLowerCase()];
  if (hit) return hit;
  return {
    id: name || "unknown-model",
    label: name || "Unknown model",
    src: "",
    group: "model",
    accent: ACCENT.neutral,
    fallbackIcon: "Bot",
  };
}

export function getAgentAvatar(id: CoreAgentId): AvatarDef {
  return (
    AGENT_DEFS[id] ?? {
      id: String(id),
      label: String(id),
      src: "",
      group: "agent",
      accent: ACCENT.violet,
      fallbackIcon: "Bot",
    }
  );
}

/** Only place on the frontend that parses AgentPool keys ("<model>@<camera>"). */
export function parsePoolKey(key: string): { model: string; cameraId: string | null } {
  const k = typeof key === "string" ? key : "";
  const i = k.lastIndexOf("@");
  if (i < 0) return { model: k, cameraId: null };
  const cam = k.slice(i + 1);
  return { model: k.slice(0, i), cameraId: cam ? cam : null };
}

export const POOL_ASSETS: Record<
  "container" | "empty" | "active" | "evicting" | "loading" | "pinned",
  string
> = {
  container: `${BASE}/pool/pool-container.png`,
  empty: `${BASE}/pool/slot-empty.png`,
  active: `${BASE}/pool/slot-active.png`,
  evicting: `${BASE}/pool/slot-evicting.png`,
  loading: `${BASE}/pool/slot-loading.png`,
  pinned: `${BASE}/pool/slot-pinned.png`,
};

export const FX_ASSETS: Record<
  "spawn" | "evict" | "alertRing" | "confirmStamp" | "suppressStamp" | "thoughtBubble" | "thoughtDots",
  string
> = {
  spawn: `${BASE}/fx/fx-spawn.png`,
  evict: `${BASE}/fx/fx-evict.png`,
  alertRing: `${BASE}/fx/fx-alert-ring.png`,
  confirmStamp: `${BASE}/fx/fx-confirm-stamp.png`,
  suppressStamp: `${BASE}/fx/fx-suppress-stamp.png`,
  thoughtBubble: `${BASE}/fx/fx-thought-bubble.png`,
  thoughtDots: `${BASE}/fx/fx-thought-dots.png`,
};

export const NODE_ASSETS: Record<
  "camera" | "gate" | "hysteresis" | "groqKey" | "eventBus" | "database" | "report" | "ramChip",
  string
> = {
  camera: `${BASE}/nodes/node-camera.png`,
  gate: `${BASE}/nodes/node-gate.png`,
  hysteresis: `${BASE}/nodes/node-hysteresis.png`,
  groqKey: `${BASE}/nodes/node-groq-key.png`,
  eventBus: `${BASE}/nodes/node-eventbus.png`,
  database: `${BASE}/nodes/node-database.png`,
  report: `${BASE}/nodes/node-report.png`,
  ramChip: `${BASE}/nodes/node-ram-chip.png`,
};

export const BG_ASSETS: Record<"arena" | "workflow" | "watermark", string> = {
  arena: `${BASE}/bg/arena-bg.jpg`,
  workflow: `${BASE}/bg/workflow-bg.jpg`,
  watermark: `${BASE}/bg/argus-eye-watermark.png`,
};
