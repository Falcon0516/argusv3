// DEV FIXTURES — never imported by app code. Used by check.ts (npx tsx) and for rendering without a backend.
// A tiny re-implementation of what the flow store (Agent 06) does to build a PoolView from events,
// so deriveBayStates can be exercised against scripted event sequences.
import type { AgentFlowEvent, PoolSlotEntry, PoolStatus } from "@/lib/types";
import type { PoolView } from "@/hooks";

export const T0 = 1_800_000_000_000;
const iso = (ms: number) => new Date(ms).toISOString();

export function slot(i: number, model: string, cam: string, over: Partial<PoolSlotEntry> = {}): PoolSlotEntry {
  return {
    slot_index: i, lru_rank: i, is_lru_victim: i === 0, key: `${model}@${cam}`, model, camera_id: cam,
    state: "warm", pins: [], age_s: 30, last_used_ago_s: 5, load_ms: 700, infer_count: 12, ...over,
  };
}

export const INITIAL_SLOTS = (): PoolSlotEntry[] => [
  slot(0, "Crowd_Density_Estimator", "cam1"),
  slot(1, "Vehicle-Speed-Estimation-System", "cam2"),
  slot(2, "pose-anomaly-live", "cam3"),
];
export const VICTIM_KEY = "Crowd_Density_Estimator@cam1";
export const INCOMING_KEY = "realtime-weapon-detection@cam6";

function snap(slots: PoolSlotEntry[]): PoolStatus {
  return { max_loaded: 3, loaded_count: slots.length, spawned_total: 14, evicted_total: 11, slots, recent_transitions: [] };
}

let seqCounter = 0;
export function resetSeq(): void { seqCounter = 0; }
function ev(at: number, action: string, f: Partial<AgentFlowEvent>): AgentFlowEvent {
  seqCounter += 1;
  return { id: `e${seqCounter}`, seq: seqCounter, ts: iso(at), stage: "pool", action, ...f };
}

export const evSpawnStart = (at: number) =>
  ev(at, "spawn_start", { model: "realtime-weapon-detection", pool_key: INCOMING_KEY, camera_id: "cam6" });
export const evEvicting = (at: number) =>
  ev(at, "lru_evicting", {
    model: "realtime-weapon-detection", pool_key: INCOMING_KEY, victim_key: VICTIM_KEY,
    victim_model: "Crowd_Density_Estimator", reason: "pool full (3/3); LRU unpinned victim", camera_id: "cam6",
    pool_snapshot: snap(INITIAL_SLOTS()),
  });
export const evEvicted = (at: number) =>
  ev(at, "lru_evicted", {
    model: "Crowd_Density_Estimator", pool_key: VICTIM_KEY, victim_key: VICTIM_KEY,
    victim_model: "Crowd_Density_Estimator", reason: "lru", camera_id: "cam1",
    pool_snapshot: snap(INITIAL_SLOTS().slice(1)),
  });
export const evComplete = (at: number, bay = 0) =>
  ev(at, "spawn_complete", {
    model: "realtime-weapon-detection", pool_key: INCOMING_KEY, camera_id: "cam6", latency_ms: 408,
    pool_snapshot: snap([slot(bay, "realtime-weapon-detection", "cam6", { lru_rank: 2, load_ms: 408, age_s: 0 }), ...INITIAL_SLOTS().slice(1)]),
  });
export const evPinned = (at: number) =>
  ev(at, "pinned", { model: "realtime-weapon-detection", pool_key: INCOMING_KEY, camera_id: "cam6", extra: { lease_s: 5 } });

/** Canonical eviction: spawn_start -> lru_evicting -> lru_evicted -> spawn_complete, with a realistic ~1.4 s model load. */
export function canonicalSequence(t0 = T0, loadMs = 1400): AgentFlowEvent[] {
  resetSeq();
  return [evSpawnStart(t0), evEvicting(t0 + 2), evEvicted(t0 + 100), evComplete(t0 + 100 + loadMs)];
}

export type SlotMode = "exact" | "loading-slot" | "lagged-1hz";

/** Mini flow-store: fold events (<= now) into a PoolView. */
export function reduceView(events: AgentFlowEvent[], now: number, mode: SlotMode = "exact"): PoolView {
  const seen = events.filter((e) => Date.parse(e.ts) <= now).sort((a, b) => a.seq - b.seq);
  let slots = INITIAL_SLOTS();
  let pending: PoolView["pendingSpawns"] = [];
  let evicting: PoolView["evicting"] = [];
  let spawned = 14;
  let evicted = 11;
  const renumber = () => {
    slots.sort((a, b) => a.lru_rank - b.lru_rank).forEach((s, i) => { s.lru_rank = i; s.is_lru_victim = i === 0; });
  };
  for (const e of seen) {
    const at = Date.parse(e.ts);
    if (e.action === "spawn_start") {
      pending.push({ model: e.model!, cameraId: e.camera_id ?? null, since: at });
      if (mode === "loading-slot") {
        const used = new Set(slots.map((s) => s.slot_index));
        const free = [0, 1, 2].find((i) => !used.has(i));
        if (free != null) slots.push(slot(free, e.model!, e.camera_id!, { state: "loading", lru_rank: 99, load_ms: null, age_s: 0 }));
      }
    } else if (e.action === "lru_evicting") {
      evicting.push({ model: e.victim_model!, key: e.victim_key!, since: at });
    } else if (e.action === "lru_evicted") {
      slots = slots.filter((s) => s.key !== e.victim_key);
      evicted += 1;
    } else if (e.action === "spawn_complete") {
      pending = pending.filter((p) => !(p.model === e.model && p.cameraId === (e.camera_id ?? null)));
      slots = slots.filter((s) => s.key !== e.pool_key);
      const used = new Set(slots.map((s) => s.slot_index));
      const free = [0, 1, 2].find((i) => !used.has(i)) ?? 3;
      slots.push(slot(free, e.model!, e.camera_id!, { lru_rank: 99, load_ms: e.latency_ms ?? null, age_s: 0 }));
      spawned += 1;
    } else if (e.action === "pinned") {
      const s = slots.find((x) => x.key === e.pool_key);
      if (s) { s.state = "pinned"; s.pins = [e.camera_id!]; }
    }
    renumber();
  }
  evicting = evicting.filter((x) => {
    const done = seen.find((e) => e.action === "lru_evicted" && e.victim_key === x.key);
    return !done || now - Date.parse(done.ts) < 1500;
  });
  return {
    maxLoaded: 3, effectiveMaxLoaded: 3, slots, transitions: [], spawnedTotal: spawned, evictedTotal: evicted,
    pendingSpawns: pending, evicting, connected: true,
  };
}

/** View as the 1 Hz /ws/system snapshot would show it: sampled at the last whole second since T0, events stay real-time. */
export function viewFor(events: AgentFlowEvent[], now: number, mode: SlotMode): PoolView {
  if (mode !== "lagged-1hz") return reduceView(events, now, mode);
  const sampleAt = T0 + Math.floor((now - T0) / 1000) * 1000;
  const sampled = reduceView(events, sampleAt, "exact");
  const live = reduceView(events, now, "exact");
  return { ...live, slots: sampled.slots }; // slots lag; pending/evicting come from the live event stream
}
