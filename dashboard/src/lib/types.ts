export type EventKind =
  | "threat"
  | "search_match"
  | "identity_sighting"
  | "system"
  | "suppressed";

export type EventSeverity = "info" | "warning" | "critical";

export interface ArgusEvent {
  id: string;
  ts: string;
  camera_id: string;
  kind: EventKind;
  type: string;
  severity: EventSeverity;
  confidence: number;
  description: string;
  model: string;
  evidence: {
    frame: string | null;
    crop: string | null;
  };
  bbox: [number, number, number, number] | null;
  investigation_id: string | null;
  track_id: string | null;
  vlm: {
    stage: number;
    model: string;
    latency_ms: number;
    key_index: number;
  };
  count?: number;
}

export interface CameraStatus extends CameraFlowStatus {
  id: string;
  name: string;
  url: string;
  connected: boolean;
  error: string | null;
  fps: number;
  person_count: number;
  vehicle_count: number;
  active_models: string[];
  description: string;
}

export interface PoolModelEntry {
  name: string;
  kind: string;
  severity: string;
  stateful: boolean;
  loaded: boolean;
  status: "loaded" | "ready";
}

export interface KeyStat {
  key_index: number;
  masked_key: string;
  pool: string;
  status: "healthy" | "cooldown" | "dead";
  calls_1m: number;
  cooldown_remaining_s: number;
  tokens_today: number;
  fails: number;
  dead: boolean;
  dead_reason: string | null;
  remaining_requests: number | null;
  remaining_tokens: number | null;
}

export interface RouterPoolStats {
  pool: string;
  size: number;
  healthy: number;
  cooldown: number;
  dead: number;
  calls_1m: number;
  total_calls: number;
  p50_latency_ms: number;
  p95_latency_ms: number;
  keys: KeyStat[];
}

export interface VLMStats {
  mock: boolean;
  primary_model: string;
  fallback_model: string;
  active_model: string;
  parser_model: string;
  fallback_active: boolean;
  fallback_reason: string | null;
  placeholder_keys_remaining: number;
  calls_per_min: number;
  total_calls: number;
  p50_latency_ms: number;
  p95_latency_ms: number;
  router_pool: RouterPoolStats;
  verify_pool: RouterPoolStats;
  keys: KeyStat[];
}

export interface ParsedTarget {
  kind: "vehicle" | "person" | "object";
  color: string | null;
  type: string | null;
  clothing: string | null;
  plate: string | null;
  extra: string | null;
}

export interface InvestigationClue {
  id: string;
  ts: string;
  source: string;
  text: string;
  images: string[];
  added_faces?: number;
  added_reid?: number;
}

export interface InvestigationSummary {
  id: string;
  created: string;
  status: "active" | "stopped";
  query_text: string;
  parsed_targets: {
    targets: ParsedTarget[];
    needs_face_match: boolean;
  };
  reference_images: string[];
  clues?: InvestigationClue[];
  face_count?: number;
  reid_count?: number;
  match_count?: number;
}

export interface IdentitySighting {
  ts: string;
  last_ts?: string;
  camera_id: string;
  confidence: number;
  evidence?: {
    frame: string | null;
    crop: string | null;
  };
  crop?: string | null;
  frame?: string | null;
}

export interface IdentityRecord {
  identity_id: string;
  investigation_id: string | null;
  label: string;
  first_seen: string;
  last_seen: string;
  last_camera: string;
  sightings: IdentitySighting[];
}

export interface InvestigationDetail extends InvestigationSummary {
  matches: ArgusEvent[];
  identities: IdentityRecord[];
}

export interface WhatsAppAlertRecord {
  ts: string;
  investigation_id: string;
  camera_id: string;
  recipients: (string | null)[];
  delivered: number;
  has_image: boolean;
  has_tts: boolean;
  description: string;
}

export interface WhatsAppStatus {
  twilio_configured: boolean;
  sarvam_configured: boolean;
  office_to: string | null;
  last_sender: string | null;
  from_number: string | null;
  public_url: string | null;
  cooldown_s: number;
  alerts_sent: number;
  recent_alerts: WhatsAppAlertRecord[];
}

export interface SystemSnapshot {
  ts: string;
  uptime_s: number;
  mock: boolean;
  fallback_active: boolean;
  fallback_reason: string | null;
  active_model: string;
  cameras: CameraStatus[];
  pool: {
    max_loaded: number;
    loaded_count: number;
    loaded_keys: string[];
    loaded: Record<string, string[]>;
    ready_count: number;
    spawned_total: number;
    evicted_total: number;
    models: PoolModelEntry[];
  } & Pick<PoolStatus, "effective_max_loaded" | "slots" | "recent_transitions">;
  memory: {
    process_rss_mb: number;
    total_mb: number;
    used_mb: number;
    free_mb: number;
    pressure: string;
    device: string;
  };
  vlm: VLMStats;
  active_investigation: InvestigationSummary | null;
  whatsapp?: WhatsAppStatus | null;
}

export function getApiBase(): string {
  if (process.env.NEXT_PUBLIC_API_BASE) {
    return process.env.NEXT_PUBLIC_API_BASE.replace(/\/+$/, "");
  }
  if (typeof window !== "undefined") {
    return `${window.location.protocol}//${window.location.hostname}:8000`;
  }
  return "http://localhost:8000";
}

export function getWsBase(): string {
  const api = getApiBase();
  return api.replace(/^http/, "ws");
}

export function resolveEvidenceUrl(path: string | null | undefined): string | null {
  if (!path) return null;
  if (path.startsWith("http://") || path.startsWith("https://") || path.startsWith("data:")) {
    return path;
  }
  const base = getApiBase();
  return `${base}${path.startsWith("/") ? "" : "/"}${path}`;
}

export function formatTimeShort(iso: string): string {
  try {
    const d = new Date(iso);
    return d.toLocaleTimeString([], {
      hour12: false,
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return iso;
  }
}


// ============================================================================
// ARGUS V2 — AGENT FLOW: SHARED TYPE CONTRACT  (source of truth)
// Owner of the real file: Agent 06 merges this VERBATIM into
//   dashboard/src/lib/types.ts   (append; do not alter existing exports)
// Every other frontend agent copies this into a local, un-returned stub
// (_stubs_do_not_return/) only if the real types.ts is not yet available.
// ============================================================================

export type FlowStage =
  | "edge_yolo"
  | "stage1_gate"
  | "stage1_vlm"
  | "hysteresis"
  | "pool"
  | "specialist"
  | "stage2_vlm"
  | "live_search"
  | "event_bus";

export type CoreAgentId =
  | "edge-yolo"
  | "stage1-router"
  | "stage2-verifier"
  | "live-search-investigator";

export type GateTrigger = "heartbeat" | "count_delta" | "scene_change" | "search_candidate";

export type PipelineStage =
  | "standby"
  | "observing"
  | "stage1_routing"
  | "running_specialists"
  | "stage2_verifying";

export type Severity = "info" | "warning" | "critical";

export interface FlowDetection {
  label: string;
  confidence: number;
}

/** One real-time backend event. Delivered by WS /ws/agent-flow and GET /api/agent-flow. */
export interface AgentFlowEvent {
  id: string;                    // uuid4
  seq: number;                   // monotonically increasing per backend process
  ts: string;                    // ISO-8601 with offset
  camera_id?: string | null;
  stage: FlowStage;
  action: string;                // see CONTRACT.md §2 action table
  agent_id?: string | null;      // CoreAgentId OR a model name
  model?: string | null;         // registry model name (never includes "@cam")
  pool_key?: string | null;      // raw AgentPool key
  victim_key?: string | null;
  victim_model?: string | null;
  thinking?: string | null;      // VLM / search reasoning, <= 600 chars
  description?: string | null;
  reason?: string | null;
  trigger?: GateTrigger | null;
  vlm_model?: string | null;
  key_index?: number | null;     // 0..19 Groq key slot
  latency_ms?: number | null;
  confidence?: number | null;
  confirmed?: boolean | null;
  picks?: string[] | null;
  active_models?: string[] | null;
  misses?: Record<string, number> | null;
  detections?: FlowDetection[] | null;
  counts?: { person?: number; vehicle?: number } | null;
  pool_snapshot?: PoolStatus | null;
  extra?: Record<string, unknown> | null; // stage-specific payload, e.g. live_search steps
}

export type PoolSlotState = "warm" | "pinned" | "loading" | "evicting";

export interface PoolSlotEntry {
  slot_index: number;
  lru_rank: number;              // 0 = least recently used (next victim) .. n-1 = MRU
  is_lru_victim: boolean;
  key: string;                   // raw pool key
  model: string;
  camera_id: string | null;
  state: PoolSlotState;
  pins: string[];                // camera ids currently holding a lease
  age_s: number;
  last_used_ago_s: number;
  load_ms: number | null;
  infer_count: number;
}

export interface PoolTransition {
  id: string;
  ts: string;
  kind: "spawn" | "lru_evicted" | "idle_reaped" | "spawn_failed";
  model: string;                 // model affected (spawned / evicted)
  key: string;
  camera_id: string | null;
  victim_model?: string | null;  // for a spawn that caused an eviction
  victim_key?: string | null;
  reason?: string | null;
  load_ms?: number | null;
}

export interface PoolStatus {
  // existing keys — MUST be preserved
  max_loaded: number;
  loaded_count?: number;
  loaded_keys?: string[];
  loaded?: string[];
  ready_count?: number;
  spawned_total: number;
  evicted_total: number;
  models?: unknown;
  // new keys
  effective_max_loaded?: number;
  slots?: PoolSlotEntry[];
  recent_transitions?: PoolTransition[];
}

export interface CameraAgentState {
  status: "idle" | "loading" | "running" | "pinned" | "standby_for_bolo" | "error";
  misses?: number;
  verify_prompt?: string | null;
  last_infer_ms?: number | null;
  last_label?: string | null;
  last_confidence?: number | null;
  pin_remaining_s?: number | null;
}

/** Extra fields added to each camera object in GET /api/system and WS /ws/system. */
export interface CameraFlowStatus {
  pipeline_stage?: PipelineStage;
  last_gate_trigger?: GateTrigger | null;
  stage1_thinking?: string | null;
  stage2_thinking?: string | null;
  last_vlm_key_index?: number | null;
  last_vlm_latency_ms?: number | null;
  agent_states?: Record<string, CameraAgentState>;
}

export interface ModelCatalogEntry {
  name: string;
  kind: "ultralytics" | "python" | string;
  severity: Severity;
  stateful: boolean;
  router_hint: string;
  alert_labels: string[];
  identity_only: boolean;        // true for IDENTITY_ONLY_MODELS
  avatar_path: string;           // "/avatars/models/<name>.png"
}

export interface AgentFlowHistory {
  events: AgentFlowEvent[];
  transitions: PoolTransition[];
  count: number;
}
