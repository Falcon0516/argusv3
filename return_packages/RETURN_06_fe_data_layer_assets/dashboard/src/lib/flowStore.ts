/**
 * Agent-flow store: framework-free external store (useSyncExternalStore-compatible).
 *
 *  - Pure reducers (applyEvent(s), derivePoolView, deriveCameraViews, latestThinking)
 *    are React-free and exported so they can be verified without a browser.
 *  - Transport (REST hydrate + WS /ws/agent-flow + GET /api/models) lives only here.
 *    /ws/system is NOT opened here: EventStreamProvider owns that socket and feeds
 *    the store through setSystem().
 *  - Ingest is buffered and published at most 10x per second.
 */
import {
  getApiBase,
  getWsBase,
  type AgentFlowEvent,
  type AgentFlowHistory,
  type CameraAgentState,
  type CameraStatus,
  type GateTrigger,
  type ModelCatalogEntry,
  type PipelineStage,
  type PoolSlotEntry,
  type PoolStatus,
  type PoolTransition,
  type SystemSnapshot,
} from "@/lib/types";
import { parsePoolKey } from "@/lib/avatars";

// ---------------------------------------------------------------------------
// View types (CONTRACT §4.1) — defined here, re-exported from hooks/index.ts
// ---------------------------------------------------------------------------
export interface CameraAgentView {
  cameraId: string;
  name: string;
  connected: boolean;
  pipelineStage: PipelineStage;
  lastGateTrigger: GateTrigger | null;
  stage1Thinking: string | null;
  stage2Thinking: string | null;
  activeModels: string[];
  agentStates: Record<string, CameraAgentState>;
  lastVlmKeyIndex: number | null;
  lastVlmLatencyMs: number | null;
  counts: { person: number; vehicle: number };
  fps: number;
}

export interface PoolView {
  maxLoaded: number;
  effectiveMaxLoaded: number;
  slots: PoolSlotEntry[];
  transitions: PoolTransition[];
  spawnedTotal: number;
  evictedTotal: number;
  pendingSpawns: { model: string; cameraId: string | null; since: number }[];
  evicting: { model: string; key: string; since: number }[];
  connected: boolean;
}

export type ThinkingKind = "vlm" | "verify" | "search" | "infer" | "idle";

export interface FlowSnapshot {
  events: AgentFlowEvent[];
  lastSeq: number;
  connected: boolean;
  pool: PoolView;
  cameras: Record<string, CameraAgentView>;
  catalog: ModelCatalogEntry[];
  nowMs: number;
}

export interface FlowState {
  events: AgentFlowEvent[]; // ascending by seq
  lastSeq: number;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------
export const RING_SIZE = 500;
export const PUBLISH_INTERVAL_MS = 100; // <= 10 publishes/s
export const EVICT_LINGER_MS = 1500;
export const PENDING_EXPIRY_MS = 15000;
export const THINKING_IDLE_MS = 20000;

const EMPTY_STATE: FlowState = { events: [], lastSeq: 0 };

function tsMs(ev: { ts?: string } | undefined | null): number {
  if (!ev || !ev.ts) return 0;
  const t = Date.parse(ev.ts);
  return Number.isFinite(t) ? t : 0;
}

function isValidEvent(x: unknown): x is AgentFlowEvent {
  if (!x || typeof x !== "object") return false;
  const e = x as Record<string, unknown>;
  return typeof e.seq === "number" && Number.isFinite(e.seq) && typeof e.stage === "string" && typeof e.action === "string";
}

// ---------------------------------------------------------------------------
// Pure reducer: ring with seq de-dup, out-of-order insert, restart detection
// ---------------------------------------------------------------------------
function findSeq(arr: AgentFlowEvent[], seq: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid].seq < seq) lo = mid + 1;
    else hi = mid;
  }
  return lo; // first index with arr[i].seq >= seq
}

/** Mutating core — only ever called on a private copy. Returns true if changed. */
function insertInto(work: FlowState, ev: AgentFlowEvent): boolean {
  const arr = work.events;
  const last = arr[arr.length - 1];
  // Backend restart: seq went backwards but wall-clock moved forward.
  if (last && ev.seq < work.lastSeq && tsMs(ev) > tsMs(last)) {
    const sameSeq = arr[findSeq(arr, ev.seq)];
    if (!sameSeq || sameSeq.seq !== ev.seq || sameSeq.id !== ev.id) {
      work.events = [ev];
      work.lastSeq = ev.seq;
      return true;
    }
  }
  const i = findSeq(arr, ev.seq);
  if (i < arr.length && arr[i].seq === ev.seq) {
    return false; // duplicate (REST hydrate overlapping WS)
  }
  if (arr.length >= RING_SIZE && i === 0) {
    return false; // older than everything we keep
  }
  arr.splice(i, 0, ev);
  if (arr.length > RING_SIZE) arr.splice(0, arr.length - RING_SIZE);
  if (ev.seq > work.lastSeq) work.lastSeq = ev.seq;
  return true;
}

export function applyEvents(state: FlowState, incoming: unknown[]): FlowState {
  let work: FlowState | null = null;
  for (const raw of incoming) {
    if (!isValidEvent(raw)) continue;
    if (!work) work = { events: state.events.slice(), lastSeq: state.lastSeq };
    insertInto(work, raw);
  }
  if (!work) return state;
  if (work.events.length === state.events.length && work.lastSeq === state.lastSeq) {
    // possibly nothing changed (all duplicates)
    let same = true;
    for (let i = 0; i < work.events.length; i++) {
      if (work.events[i] !== state.events[i]) {
        same = false;
        break;
      }
    }
    if (same) return state;
  }
  return work;
}

export function applyEvent(state: FlowState, ev: unknown): FlowState {
  return applyEvents(state, [ev]);
}

export function emptyFlowState(): FlowState {
  return EMPTY_STATE;
}

// ---------------------------------------------------------------------------
// derivePoolView
// ---------------------------------------------------------------------------
function slotsFromLoadedKeys(keys: string[]): PoolSlotEntry[] {
  return keys.map((key, i) => {
    const { model, cameraId } = parsePoolKey(key);
    return {
      slot_index: i,
      lru_rank: i,
      is_lru_victim: i === 0,
      key,
      model,
      camera_id: cameraId,
      state: "warm",
      pins: [],
      age_s: 0,
      last_used_ago_s: 0,
      load_ms: null,
      infer_count: 0,
    } as PoolSlotEntry;
  });
}

export function derivePoolView(
  events: AgentFlowEvent[],
  pool: (Partial<Omit<PoolStatus, "loaded">> & { loaded?: unknown }) | null | undefined,
  nowMs: number,
  connected: boolean
): PoolView {
  const maxLoaded = pool?.max_loaded ?? 3;
  const effective = pool?.effective_max_loaded ?? maxLoaded;

  let slots: PoolSlotEntry[] = [];
  if (pool) {
    if (Array.isArray(pool.slots)) slots = pool.slots;
    else if (Array.isArray(pool.loaded_keys)) slots = slotsFromLoadedKeys(pool.loaded_keys);
  }
  if (slots.length > maxLoaded) slots = slots.slice(0, maxLoaded);

  const pending = new Map<string, { model: string; cameraId: string | null; since: number }>();
  const evicting = new Map<
    string,
    { model: string; key: string; since: number; evictedAt: number | null; seq: number }
  >();
  const evictedAt = new Map<string, { ts: number; seq: number }[]>();

  for (const ev of events) {
    if (ev.stage !== "pool") continue;
    const t = tsMs(ev);
    if (nowMs - t > PENDING_EXPIRY_MS + EVICT_LINGER_MS) continue;
    const pk = ev.pool_key ?? `${ev.model ?? ""}@${ev.camera_id ?? ""}`;
    switch (ev.action) {
      case "spawn_start":
        pending.set(pk, { model: ev.model ?? parsePoolKey(pk).model, cameraId: ev.camera_id ?? parsePoolKey(pk).cameraId, since: t });
        break;
      case "spawn_complete":
      case "spawn_failed":
        pending.delete(pk);
        break;
      case "lru_evicting": {
        const key = ev.victim_key ?? ev.pool_key ?? "";
        if (!key) break;
        evicting.set(key, {
          model: ev.victim_model ?? parsePoolKey(key).model,
          key,
          since: t,
          evictedAt: null,
          seq: ev.seq,
        });
        break;
      }
      case "lru_evicted": {
        const key = ev.victim_key ?? ev.pool_key ?? "";
        if (!key) break;
        const list = evictedAt.get(key) ?? [];
        list.push({ ts: t, seq: ev.seq });
        evictedAt.set(key, list);
        break;
      }
      default:
        break;
    }
  }
  // Resolve eviction completion (tolerates lru_evicted arriving before lru_evicting).
  for (const e of Array.from(evicting.values())) {
    const done = (evictedAt.get(e.key) ?? []).find((d) => d.seq > e.seq || d.ts >= e.since - 2000);
    if (done) e.evictedAt = done.ts;
  }

  const pendingSpawns = Array.from(pending.values()).filter((p) => nowMs - p.since <= PENDING_EXPIRY_MS);
  const evictingOut = Array.from(evicting.values())
    .filter((e) => nowMs - e.since <= PENDING_EXPIRY_MS && (e.evictedAt === null || nowMs - e.evictedAt < EVICT_LINGER_MS))
    .map((e) => ({ model: e.model, key: e.key, since: e.since }));

  return {
    maxLoaded,
    effectiveMaxLoaded: effective,
    slots,
    transitions: pool?.recent_transitions ?? [],
    spawnedTotal: pool?.spawned_total ?? 0,
    evictedTotal: pool?.evicted_total ?? 0,
    pendingSpawns,
    evicting: evictingOut,
    connected,
  };
}

// ---------------------------------------------------------------------------
// deriveCameraViews
// ---------------------------------------------------------------------------
function stageFromEvent(ev: AgentFlowEvent | undefined): PipelineStage | null {
  if (!ev) return null;
  switch (ev.action) {
    case "router_start":
      return "stage1_routing";
    case "router_decision":
      return "running_specialists";
    case "verify_start":
      return "stage2_verifying";
    case "verify_result":
    case "edge_result":
      return "observing";
    default:
      return null;
  }
}

export function deriveCameraViews(
  cameras: CameraStatus[] | null | undefined,
  events: AgentFlowEvent[],
  snapshotTs?: string | null
): Record<string, CameraAgentView> {
  const snapMs = snapshotTs ? Date.parse(snapshotTs) || 0 : 0;

  // latest flow event per (camera, action) — events are ascending so last write wins
  const latest = new Map<string, Map<string, AgentFlowEvent>>();
  const latestAny = new Map<string, AgentFlowEvent>();
  for (const ev of events) {
    if (!ev.camera_id) continue;
    let m = latest.get(ev.camera_id);
    if (!m) {
      m = new Map();
      latest.set(ev.camera_id, m);
    }
    m.set(ev.action, ev);
    latestAny.set(ev.camera_id, ev);
  }

  const list: CameraStatus[] =
    cameras && cameras.length > 0
      ? cameras
      : Array.from(latest.keys()).map(
          (id) => ({ id, name: id, connected: false } as unknown as CameraStatus)
        );

  const out: Record<string, CameraAgentView> = {};
  for (const cam of list) {
    if (!cam || !cam.id) continue;
    const m = latest.get(cam.id);
    const newer = (ev: AgentFlowEvent | undefined): AgentFlowEvent | undefined =>
      ev && tsMs(ev) > snapMs ? ev : undefined;

    const decision = m?.get("router_decision");
    const verify = m?.get("verify_result");
    const gate = m?.get("gate_triggered");
    const edge = m?.get("edge_result");
    const merge = m?.get("merge_active");

    const dNew = newer(decision);
    const vNew = newer(verify);
    const gNew = newer(gate);
    const eNew = newer(edge);
    const mNew = newer(merge);

    // key/latency: whichever of router_decision / verify_result is the latest and newer than snapshot
    let keyEv: AgentFlowEvent | undefined;
    for (const c of [dNew, vNew]) if (c && (!keyEv || tsMs(c) >= tsMs(keyEv))) keyEv = c;

    const pipelineStage: PipelineStage =
      cam.pipeline_stage ??
      stageFromEvent(latestAny.get(cam.id)) ??
      (cam.connected ? "observing" : "standby");

    // A flow event newer than the snapshot can advance the stage too.
    const latestEv = latestAny.get(cam.id);
    const stageNow =
      latestEv && tsMs(latestEv) > snapMs ? stageFromEvent(latestEv) ?? pipelineStage : pipelineStage;

    const activeFlow = mNew?.active_models ?? dNew?.active_models ?? null;

    out[cam.id] = {
      cameraId: cam.id,
      name: cam.name || cam.id,
      connected: !!cam.connected,
      pipelineStage: stageNow,
      lastGateTrigger: gNew?.trigger ?? cam.last_gate_trigger ?? gate?.trigger ?? null,
      stage1Thinking: dNew?.thinking ?? cam.stage1_thinking ?? decision?.thinking ?? null,
      stage2Thinking: vNew?.thinking ?? cam.stage2_thinking ?? verify?.thinking ?? null,
      activeModels: activeFlow ?? cam.active_models ?? [],
      agentStates: cam.agent_states ?? {},
      lastVlmKeyIndex: keyEv?.key_index ?? cam.last_vlm_key_index ?? null,
      lastVlmLatencyMs: keyEv?.latency_ms ?? cam.last_vlm_latency_ms ?? null,
      counts: {
        person: eNew?.counts?.person ?? cam.person_count ?? edge?.counts?.person ?? 0,
        vehicle: eNew?.counts?.vehicle ?? cam.vehicle_count ?? edge?.counts?.vehicle ?? 0,
      },
      fps: cam.fps ?? 0,
    };
  }
  return out;
}

// ---------------------------------------------------------------------------
// latestThinking (used by useLatestThinking)
// ---------------------------------------------------------------------------
function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

export function latestThinking(
  events: AgentFlowEvent[],
  scope: { camera?: string | null; agentId: string },
  nowMs: number,
  cameraViews?: Record<string, CameraAgentView>
): { text: string | null; ts: string | null; kind: ThinkingKind } {
  const { camera, agentId } = scope;
  const camOk = (ev: AgentFlowEvent) => !camera || ev.camera_id === camera;
  const idle = (ts: string | null) => ({ text: null, ts, kind: "idle" as ThinkingKind });

  let found: { text: string; ts: string; kind: ThinkingKind } | null = null;
  for (let i = events.length - 1; i >= 0 && !found; i--) {
    const ev = events[i];
    switch (agentId) {
      case "stage1-router":
        if (ev.action === "router_decision" && camOk(ev) && ev.thinking)
          found = { text: ev.thinking, ts: ev.ts, kind: "vlm" };
        break;
      case "stage2-verifier":
        if (ev.action === "verify_result" && camOk(ev) && ev.thinking)
          found = { text: ev.thinking, ts: ev.ts, kind: "verify" };
        break;
      case "live-search-investigator":
        if (ev.stage === "live_search" && ev.thinking && (!camera || !ev.camera_id || ev.camera_id === camera))
          found = { text: ev.thinking, ts: ev.ts, kind: "search" };
        break;
      case "edge-yolo":
        if (ev.action === "edge_result" && camOk(ev) && ev.counts) {
          const p = ev.counts.person ?? 0;
          const v = ev.counts.vehicle ?? 0;
          found = { text: `${plural(p, "person", "persons")} · ${plural(v, "vehicle", "vehicles")}`, ts: ev.ts, kind: "infer" };
        }
        break;
      default:
        if (
          ev.action === "infer_result" &&
          camOk(ev) &&
          (ev.agent_id === agentId || ev.model === agentId)
        ) {
          const top = (ev.detections ?? []).slice().sort((a, b) => b.confidence - a.confidence)[0];
          const lat = typeof ev.latency_ms === "number" ? ` · ${Math.round(ev.latency_ms)} ms` : "";
          found = {
            text: `${top ? `${top.label} ${top.confidence.toFixed(2)}` : "no detections"}${lat}`,
            ts: ev.ts,
            kind: "infer",
          };
        }
    }
  }

  // Fall back to the 1 Hz camera snapshot for router/verifier when no flow event is in the ring.
  if (!found && camera && cameraViews?.[camera]) {
    const v = cameraViews[camera];
    if (agentId === "stage1-router" && v.stage1Thinking)
      found = { text: v.stage1Thinking, ts: "", kind: "vlm" };
    if (agentId === "stage2-verifier" && v.stage2Thinking)
      found = { text: v.stage2Thinking, ts: "", kind: "verify" };
    if (found) return { text: found.text, ts: null, kind: found.kind };
  }

  if (!found) return idle(null);
  if (nowMs - tsMs({ ts: found.ts }) > THINKING_IDLE_MS) return idle(found.ts);
  return found;
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------
const EMPTY_POOL: PoolView = {
  maxLoaded: 3,
  effectiveMaxLoaded: 3,
  slots: [],
  transitions: [],
  spawnedTotal: 0,
  evictedTotal: 0,
  pendingSpawns: [],
  evicting: [],
  connected: false,
};

const EMPTY_SNAPSHOT: FlowSnapshot = {
  events: [],
  lastSeq: 0,
  connected: false,
  pool: EMPTY_POOL,
  cameras: {},
  catalog: [],
  nowMs: 0,
};

export interface FlowStore {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => FlowSnapshot;
  getServerSnapshot: () => FlowSnapshot;
  start: () => void;
  stop: () => void;
  ingest: (ev: unknown) => void;
  setSystem: (sys: SystemSnapshot | null) => void;
}

export function createFlowStore(): FlowStore {
  let state: FlowState = EMPTY_STATE;
  let system: SystemSnapshot | null = null;
  let catalog: ModelCatalogEntry[] = [];
  let connected = false;
  let snapshot: FlowSnapshot = EMPTY_SNAPSHOT;
  let dirty = false;
  let lastPublish = 0;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  const buffer: unknown[] = [];
  const listeners = new Set<() => void>();

  // transport
  let running = false;
  let ws: WebSocket | null = null;
  let wsRetry: ReturnType<typeof setTimeout> | null = null;
  let wsAttempt = 0;
  let hydrateRetry: ReturnType<typeof setTimeout> | null = null;
  let hydrateAttempt = 0;
  let catalogRetry: ReturnType<typeof setTimeout> | null = null;
  let catalogAttempt = 0;
  let epoch = 0; // invalidates in-flight async work after stop()

  const backoff = (attempt: number) => Math.min(10000, 1000 * Math.pow(2, attempt));

  function publish() {
    flushTimer = null;
    if (buffer.length) {
      state = applyEvents(state, buffer.splice(0, buffer.length));
    }
    dirty = false;
    lastPublish = Date.now();
    const nowMs = lastPublish;
    const pool = derivePoolView(state.events, system?.pool ?? null, nowMs, connected);
    const cameras = deriveCameraViews(system?.cameras ?? null, state.events, system?.ts ?? null);
    snapshot = {
      events: state.events,
      lastSeq: state.lastSeq,
      connected,
      pool,
      cameras,
      catalog,
      nowMs,
    };
    listeners.forEach((l) => {
      try {
        l();
      } catch {
        /* listener errors must not break the store */
      }
    });
    // keep animating windows alive until they expire
    if (pool.evicting.length || pool.pendingSpawns.length) markDirty();
  }

  function markDirty() {
    dirty = true;
    if (flushTimer !== null) return;
    const wait = Math.max(0, lastPublish + PUBLISH_INTERVAL_MS - Date.now());
    flushTimer = setTimeout(publish, Math.max(wait, 0));
  }

  function ingest(ev: unknown) {
    buffer.push(ev);
    markDirty();
  }

  function ingestMany(evs: unknown[]) {
    if (!evs.length) return;
    for (const e of evs) buffer.push(e);
    markDirty();
  }

  function setSystem(sys: SystemSnapshot | null) {
    system = sys;
    markDirty();
  }

  async function hydrate(myEpoch: number) {
    try {
      const res = await fetch(`${getApiBase()}/api/agent-flow?limit=300`, { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data: AgentFlowHistory = await res.json();
      if (myEpoch !== epoch) return;
      hydrateAttempt = 0;
      if (Array.isArray(data?.events)) ingestMany(data.events);
    } catch {
      if (myEpoch !== epoch || !running) return;
      hydrateRetry = setTimeout(() => hydrate(myEpoch), backoff(hydrateAttempt++));
    }
  }

  async function loadCatalog(myEpoch: number) {
    try {
      const res = await fetch(`${getApiBase()}/api/models`, { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (myEpoch !== epoch) return;
      if (Array.isArray(data)) {
        catalog = data as ModelCatalogEntry[];
        markDirty();
      }
    } catch {
      if (myEpoch !== epoch || !running) return;
      if (catalogAttempt++ < 8) {
        catalogRetry = setTimeout(() => loadCatalog(myEpoch), backoff(catalogAttempt));
      }
    }
  }

  function connectWs(myEpoch: number) {
    if (!running || myEpoch !== epoch) return;
    let sock: WebSocket;
    try {
      sock = new WebSocket(`${getWsBase()}/ws/agent-flow`);
    } catch {
      wsRetry = setTimeout(() => connectWs(myEpoch), backoff(wsAttempt++));
      return;
    }
    ws = sock;
    sock.onopen = () => {
      if (myEpoch !== epoch) return;
      wsAttempt = 0;
      connected = true;
      markDirty();
      // re-hydrate to fill any gap while disconnected (seq de-dup handles overlap)
      hydrate(myEpoch);
      if (catalog.length === 0) {
        catalogAttempt = 0;
        loadCatalog(myEpoch);
      }
    };
    sock.onmessage = (msg) => {
      if (myEpoch !== epoch) return;
      try {
        const parsed = JSON.parse(msg.data);
        if (Array.isArray(parsed)) ingestMany(parsed);
        else ingest(parsed);
      } catch {
        /* ignore malformed frame */
      }
    };
    sock.onclose = () => {
      if (myEpoch !== epoch) return;
      connected = false;
      markDirty();
      wsRetry = setTimeout(() => connectWs(myEpoch), backoff(wsAttempt++));
    };
    sock.onerror = () => {
      try {
        sock.close();
      } catch {
        /* noop */
      }
    };
  }

  function start() {
    if (running || typeof window === "undefined") return;
    running = true;
    epoch++;
    const myEpoch = epoch;
    wsAttempt = hydrateAttempt = catalogAttempt = 0;
    hydrate(myEpoch);
    loadCatalog(myEpoch);
    connectWs(myEpoch);
    heartbeat = setInterval(() => {
      if (listeners.size > 0 && Date.now() - lastPublish >= 1000) markDirty();
    }, 1000);
    markDirty();
  }

  function stop() {
    if (!running) return;
    running = false;
    epoch++;
    for (const t of [wsRetry, hydrateRetry, catalogRetry, flushTimer]) if (t) clearTimeout(t);
    wsRetry = hydrateRetry = catalogRetry = flushTimer = null;
    if (heartbeat) clearInterval(heartbeat);
    heartbeat = null;
    try {
      ws?.close();
    } catch {
      /* noop */
    }
    ws = null;
    connected = false;
    buffer.length = 0;
    dirty = false;
  }

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => snapshot,
    getServerSnapshot: () => EMPTY_SNAPSHOT,
    start,
    stop,
    ingest,
    setSystem,
  };
}

/** Singleton used by the hooks; started/stopped by EventStreamProvider. */
export const flowStore: FlowStore = createFlowStore();
