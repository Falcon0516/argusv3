// ============================================================================
// Agent Pool choreography — PURE state machine (no React, no timers, no I/O).
//
//   deriveBayStates(view, now, recentEvents) -> BayState[]
//
// Truth comes from `view.slots` (1 Hz /ws/system snapshot) overlaid with the
// real-time pool events (WS /ws/agent-flow). Because the snapshot lags by up
// to a second, events are always allowed to *win*: a victim whose `lru_evicted`
// event has arrived is treated as gone even if a stale snapshot still lists it,
// and a model whose `spawn_complete` has arrived is shown even if the snapshot
// does not list it yet. Transient phases (disintegrating / materializing) are
// pure functions of (event timestamp, `now`), so the machine never blocks on an
// animation: whenever a newer state exists it simply snaps to it.
//
// Events may arrive in any order. Nothing here depends on the order of
// spawn_start / lru_evicting / lru_evicted / spawn_complete — each fact is
// derived independently and then reconciled bay-by-bay.
// ============================================================================
import type { AgentFlowEvent, PoolSlotEntry, PoolStatus, PoolTransition } from "@/lib/types";
import type { PoolView } from "@/hooks";

// ---------------------------------------------------------------- constants --
/** How long the victim "disintegrates" after `lru_evicted`. */
export const DISINTEGRATE_MS = 700;
/** How long the incoming model "materializes" after `spawn_complete`. */
export const MATERIALIZE_MS = 600;
/** Cosmetic beat during which a vacated bay shows as empty before the incoming model's loading art. */
export const EMPTY_BEAT_MS = 200;
/** Events whose timestamp is further in the future than this are treated as clock-skewed (no animation). */
export const MAX_CLOCK_SKEW_MS = 2000;
/** A stale snapshot is trusted again once an eviction is older than this. */
export const GHOST_SLOT_TTL_MS = 3000;
/** The container art has exactly three bays. */
export const MAX_BAYS = 3;

// ----------------------------------------------------------------- geometry --
// Measured from pool-container.png (1200 x 525): the neon arch of each bay spans
// x = 167..383, 491..708, 816..1032 and y ~ 36..458 (door interior starts at y~118).
export const CONTAINER_PX = { w: 1200, h: 525 } as const;
export const BAY_CENTERS_PX = [275, 599.5, 924] as const;
/** Opaque pod rectangle each bay overlay covers, in container pixels. */
export const BAY_RECT_PX = { top: 104, w: 210, h: 358 } as const;
/**
 * Opaque bounding box of the pod drawn in slot-*.png (512x768), excluding the
 * generator's corner sparkle that inflates the manifest bbox. Fractions of the art.
 */
export const SLOT_ART_BBOX = { x0: 0.117, y0: 0.065, x1: 0.883, y1: 0.935 } as const;

export interface Box { left: number; top: number; width: number; height: number } // all in %

/** Pod rectangle of bay `i` as a percentage of the 1200x525 container. */
export function bayRect(i: number): Box {
  const c = BAY_CENTERS_PX[Math.min(Math.max(i, 0), BAY_CENTERS_PX.length - 1)];
  return {
    left: ((c - BAY_RECT_PX.w / 2) / CONTAINER_PX.w) * 100,
    top: (BAY_RECT_PX.top / CONTAINER_PX.h) * 100,
    width: (BAY_RECT_PX.w / CONTAINER_PX.w) * 100,
    height: (BAY_RECT_PX.h / CONTAINER_PX.h) * 100,
  };
}

/** Where the 512x768 slot art must be drawn, relative to the bay rectangle, so its pod lines up with the rectangle (%). */
export const ART_IN_BAY: Box = (() => {
  const bw = SLOT_ART_BBOX.x1 - SLOT_ART_BBOX.x0;
  const bh = SLOT_ART_BBOX.y1 - SLOT_ART_BBOX.y0;
  return {
    left: (-SLOT_ART_BBOX.x0 / bw) * 100,
    top: (-SLOT_ART_BBOX.y0 / bh) * 100,
    width: (1 / bw) * 100,
    height: (1 / bh) * 100,
  };
})();

/** Model avatar standing on the floor pad, relative to the bay rectangle (%). Square, anchored to the bottom. */
export const AVATAR_IN_BAY = { left: 5, width: 90, bottom: 0 } as const;

// -------------------------------------------------------------------- types --
export type BayPhase =
  | "empty"
  | "loading"
  | "warm"
  | "pinned"
  | "evicting"
  | "disintegrating"
  | "materializing";

export interface BayState {
  index: number;
  phase: BayPhase;
  model?: string;
  key?: string;
  cameraId?: string;
  lruRank?: number;
  /** epoch ms at which the current phase began (approximate for warm/pinned). */
  since: number;
  // ---- additive, optional for consumers ----
  /** Bay index >= effectiveMaxLoaded: rendered dimmed "memory-limited". */
  memoryLimited: boolean;
  /** True for the first unpinned, warm slot in LRU order. */
  nextVictim: boolean;
  /** Backing pool slot, if any (undefined for pure-event phases). */
  slot?: PoolSlotEntry;
  pins: string[];
  loadMs?: number | null;
  inferCount?: number;
  /** An incoming model is queued for this bay while its current occupant is being terminated. */
  reservedFor?: { model: string; cameraId: string | null };
}

export interface LruQueueEntry {
  slot: PoolSlotEntry;
  pinned: boolean;
  nextVictim: boolean;
}

// ------------------------------------------------------------------ helpers --
const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

function evTime(e: AgentFlowEvent): number {
  const t = Date.parse(e.ts);
  return Number.isFinite(t) ? t : Number.NaN;
}

/** Age of a timestamp. Unknown / far-future timestamps => Infinity so they never animate. */
export function ageOf(at: number, now: number): number {
  if (!Number.isFinite(at)) return Infinity;
  const d = now - at;
  if (d < -MAX_CLOCK_SKEW_MS) return Infinity;
  return Math.max(0, d);
}

function keyCamera(key: string): string | undefined {
  const i = key.indexOf("@");
  return i >= 0 && i < key.length - 1 ? key.slice(i + 1) : undefined;
}

function snapshotBay(snap: PoolStatus | null | undefined, key: string): number | null {
  const s = snap?.slots?.find((x) => x.key === key);
  return s ? s.slot_index : null;
}

function isPinnedSlot(s: PoolSlotEntry): boolean {
  return s.state === "pinned" || (Array.isArray(s.pins) && s.pins.length > 0);
}

/** LRU -> MRU order with the "next victim" (first unpinned, warm slot) marked. */
export function lruQueue(view: Pick<PoolView, "slots">): LruQueueEntry[] {
  const slots = [...(view.slots ?? [])].sort((a, b) => a.lru_rank - b.lru_rank);
  let marked = false;
  return slots.map((slot) => {
    const pinned = isPinnedSlot(slot);
    const eligible = !marked && !pinned && slot.state === "warm";
    if (eligible) marked = true;
    return { slot, pinned, nextVictim: eligible };
  });
}

// ----------------------------------------------------------- event indexing --
interface EvictingRec { seq: number; at: number; model: string; cameraId?: string; bay: number | null }
interface EvictedRec { seq: number; at: number; model: string; cameraId?: string; anim: boolean }
interface CompleteRec { seq: number; at: number; model: string; cameraId?: string; loadMs: number | null; bay: number | null }
interface StartRec { seq: number; at: number; model: string; cameraId?: string }

interface Idx {
  events: AgentFlowEvent[]; // pool events, seq ascending
  evicting: Map<string, EvictingRec>;
  evicted: Map<string, EvictedRec>;
  complete: Map<string, CompleteRec>;
  start: Map<string, StartRec>;
}

function indexEvents(recent: AgentFlowEvent[]): Idx {
  const events = (recent ?? [])
    .filter((e) => e && e.stage === "pool")
    .sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
  const idx: Idx = { events, evicting: new Map(), evicted: new Map(), complete: new Map(), start: new Map() };
  for (const e of events) {
    const seq = e.seq ?? 0;
    const at = evTime(e);
    switch (e.action) {
      case "lru_evicting": {
        const key = e.victim_key ?? "";
        if (!key) break;
        const model = e.victim_model ?? key.split("@")[0];
        idx.evicting.set(key, { seq, at, model, cameraId: keyCamera(key), bay: snapshotBay(e.pool_snapshot, key) });
        break;
      }
      case "lru_evicted": {
        const key = e.victim_key ?? e.pool_key ?? "";
        if (!key) break;
        const model = e.victim_model ?? e.model ?? key.split("@")[0];
        idx.evicted.set(key, { seq, at, model, cameraId: keyCamera(key) ?? e.camera_id ?? undefined, anim: true });
        break;
      }
      case "idle_reaped": {
        const key = e.pool_key ?? "";
        if (!key) break;
        idx.evicted.set(key, { seq, at, model: e.model ?? key.split("@")[0], cameraId: keyCamera(key), anim: false });
        break;
      }
      case "spawn_complete": {
        const key = e.pool_key ?? "";
        if (!key) break;
        idx.complete.set(key, {
          seq, at, model: e.model ?? key.split("@")[0], cameraId: e.camera_id ?? keyCamera(key),
          loadMs: typeof e.latency_ms === "number" ? e.latency_ms : null,
          bay: snapshotBay(e.pool_snapshot, key),
        });
        break;
      }
      case "spawn_start": {
        const key = e.pool_key ?? "";
        if (!key) break;
        idx.start.set(key, { seq, at, model: e.model ?? key.split("@")[0], cameraId: e.camera_id ?? keyCamera(key) });
        break;
      }
      default:
        break;
    }
  }
  return idx;
}

/** Most recent bay index any event snapshot ever reported for `key`. */
function knownBay(idx: Idx, key: string): number | null {
  for (let i = idx.events.length - 1; i >= 0; i--) {
    const b = snapshotBay(idx.events[i].pool_snapshot, key);
    if (b != null) return b;
  }
  return null;
}

/** 'evicted' if the newest word on `key` is an eviction; 'evicting' if it is lru_evicting; null otherwise. */
function evictState(idx: Idx, key: string): "evicted" | "evicting" | null {
  const ed = idx.evicted.get(key);
  const ev = idx.evicting.get(key);
  const cm = idx.complete.get(key);
  if (ed && (!cm || cm.seq < ed.seq) && (!ev || ed.seq >= ev.seq)) return "evicted";
  if (ev && (!ed || ev.seq > ed.seq) && (!cm || cm.seq < ev.seq)) return "evicting";
  return null;
}

// ----------------------------------------------------------------- the core --
interface Cand {
  key: string;
  model: string;
  cameraId?: string;
  desired: number | null;
  phase: BayPhase;
  since: number;
  slot?: PoolSlotEntry;
  loadMs?: number | null;
}

function emptyBay(index: number, now: number, memoryLimited: boolean): BayState {
  return { index, phase: "empty", since: now, memoryLimited, nextVictim: false, pins: [] };
}

function fill(bay: BayState, c: Cand, nextVictimKey: string | null): void {
  bay.phase = c.phase;
  bay.model = c.model;
  bay.key = c.key;
  bay.cameraId = c.cameraId;
  bay.since = c.since;
  bay.slot = c.slot;
  bay.pins = c.slot?.pins ? [...c.slot.pins] : [];
  bay.loadMs = c.loadMs ?? c.slot?.load_ms ?? null;
  bay.inferCount = c.slot?.infer_count;
  bay.lruRank = c.phase === "evicting" || c.phase === "disintegrating" ? 0 : c.slot?.lru_rank;
  bay.nextVictim = c.phase === "warm" && nextVictimKey === c.key;
}

export function deriveBayStates(view: PoolView, now: number, recentEvents: AgentFlowEvent[] = []): BayState[] {
  const idx = indexEvents(recentEvents);

  const total = clamp(view.maxLoaded > 0 ? Math.floor(view.maxLoaded) : MAX_BAYS, 1, MAX_BAYS);
  const effective = clamp(
    view.effectiveMaxLoaded > 0 ? Math.floor(view.effectiveMaxLoaded) : total, 1, total,
  );
  const bays: BayState[] = Array.from({ length: total }, (_, i) => emptyBay(i, now, i >= effective));
  const taken: boolean[] = new Array(total).fill(false);

  const slots = [...(view.slots ?? [])].sort((a, b) => a.slot_index - b.slot_index || a.lru_rank - b.lru_rank);
  const queue = lruQueue(view);
  const nextVictimKey = queue.find((q) => q.nextVictim)?.slot.key ?? null;
  const evictingView = new Map((view.evicting ?? []).map((e) => [e.key, e] as const));
  const slotByKey = new Map(slots.map((s) => [s.key, s] as const));

  // ---- 1. classify every key we know about -------------------------------
  const victims = new Map<string, Cand>();
  const ghosts = new Set<string>(); // stale snapshot entries already evicted by a newer event
  const keys = Array.from(
    new Set<string>(
      slots.map((s) => s.key)
        .concat(Array.from(evictingView.keys()), Array.from(idx.evicting.keys()), Array.from(idx.evicted.keys())),
    ),
  );
  for (const key of keys) {
    const slot = slotByKey.get(key);
    const es = evictState(idx, key);
    const ed = idx.evicted.get(key);
    const ev = idx.evicting.get(key);
    const slotEvicting = slot?.state === "evicting" || evictingView.has(key);
    const model = slot?.model ?? ed?.model ?? ev?.model ?? evictingView.get(key)?.model ?? key.split("@")[0];
    const cameraId = slot?.camera_id ?? keyCamera(key) ?? undefined;

    if (es === "evicted" && ed) {
      const age = ageOf(ed.at, now);
      if (age < DISINTEGRATE_MS && ed.anim) {
        victims.set(key, {
          key, model, cameraId: cameraId ?? undefined, phase: "disintegrating", since: ed.at,
          desired: slot?.slot_index ?? ev?.bay ?? knownBay(idx, key), slot,
        });
      } else if (slot && age < GHOST_SLOT_TTL_MS) {
        ghosts.add(key); // snapshot has not caught up yet — the event wins
      }
      continue;
    }
    if (es === "evicting" || slotEvicting) {
      victims.set(key, {
        key, model, cameraId: cameraId ?? undefined, phase: "evicting",
        since: evictingView.get(key)?.since ?? (ev && Number.isFinite(ev.at) ? ev.at : now),
        desired: slot?.slot_index ?? ev?.bay ?? knownBay(idx, key), slot,
      });
    }
  }

  // ---- 2. final-state candidates (warm / pinned / materializing) ---------
  const finals: Cand[] = [];
  const loadings: Cand[] = [];
  const finalKeys = new Set<string>();
  for (const s of slots) {
    if (victims.has(s.key) || ghosts.has(s.key)) continue;
    const cm = idx.complete.get(s.key);
    const st = idx.start.get(s.key);
    const completeIsNewest = !!cm && (!st || cm.seq > st.seq);
    const completeAge = cm ? ageOf(cm.at, now) : Infinity;
    const base: Cand = {
      key: s.key, model: s.model, cameraId: s.camera_id ?? undefined,
      desired: Number.isFinite(s.slot_index) ? s.slot_index : null, slot: s, phase: "warm",
      since: now - Math.max(0, s.age_s || 0) * 1000, loadMs: s.load_ms,
    };
    if (s.state === "loading" && !completeIsNewest) {
      loadings.push({ ...base, phase: "loading", since: st?.at && Number.isFinite(st.at) ? st.at : now });
      continue;
    }
    if (completeAge < MATERIALIZE_MS) {
      finals.push({ ...base, phase: "materializing", since: cm!.at, loadMs: cm!.loadMs ?? s.load_ms });
    } else {
      finals.push({ ...base, phase: isPinnedSlot(s) ? "pinned" : "warm" });
    }
    finalKeys.add(s.key);
  }
  // spawn_complete seen but snapshot not caught up yet: synthesize the bay from the event
  for (const [key, cm] of Array.from(idx.complete.entries())) {
    if (finalKeys.has(key) || victims.has(key) || ghosts.has(key) || slotByKey.has(key)) continue;
    if (evictState(idx, key) === "evicted") continue;
    if (ageOf(cm.at, now) >= MATERIALIZE_MS) continue;
    finals.push({
      key, model: cm.model, cameraId: cm.cameraId, desired: cm.bay ?? knownBay(idx, key),
      phase: "materializing", since: cm.at, loadMs: cm.loadMs,
    });
    finalKeys.add(key);
  }

  // ---- 3. placement -------------------------------------------------------
  const firstFree = (preferUsable: boolean): number => {
    if (preferUsable) {
      for (let i = 0; i < effective; i++) if (!taken[i]) return i;
      return -1;
    }
    for (let i = 0; i < total; i++) if (!taken[i]) return i;
    return -1;
  };
  const put = (c: Cand, bay: number) => {
    taken[bay] = true;
    fill(bays[bay], c, nextVictimKey);
  };
  const validDesired = (d: number | null): number | null => (d != null && d >= 0 && d < total ? d : null);

  // 3a. final states win (they are the newest truth)
  for (const c of finals) {
    const d = validDesired(c.desired);
    if (d != null && !taken[d]) put(c, d);
    else {
      const f = firstFree(false);
      if (f >= 0) put(c, f);
    }
  }
  // 3b. victims — unless a final state already took their bay (then snap: the animation is cancelled)
  const victimBays = new Map<string, number>();
  const victimList = Array.from(victims.values());
  for (const v of victimList) {
    const d = validDesired(v.desired);
    if (d != null) {
      if (taken[d]) continue; // a newer final state took this bay: the animation is cancelled (snap)
      put(v, d);
      victimBays.set(v.key, d);
    }
  }
  for (const v of victimList) {
    if (victimBays.has(v.key) || validDesired(v.desired) != null) continue;
    const f = firstFree(false);
    if (f >= 0) { put(v, f); victimBays.set(v.key, f); }
  }

  // 3c. incoming models still in flight: loading slots from the snapshot + unmatched pending spawns
  const pending = [...(view.pendingSpawns ?? [])]
    .filter((p) => !slots.some((s) => s.model === p.model && (s.camera_id ?? null) === (p.cameraId ?? null)))
    .filter((p) => !finals.some((f) => f.model === p.model && (f.cameraId ?? null) === (p.cameraId ?? null)))
    .sort((a, b) => a.since - b.since);
  const incoming: Cand[] = [
    ...loadings,
    ...pending.map<Cand>((p) => ({
      key: `${p.model}${p.cameraId ? "@" + p.cameraId : ""}`, model: p.model, cameraId: p.cameraId ?? undefined,
      desired: null, phase: "loading", since: p.since,
    })),
  ];

  // A just-vacated bay stays visibly empty for one beat before the incoming model's loading art.
  if (incoming.length > 0) {
    for (const [key, ed] of Array.from(idx.evicted.entries())) {
      if (!ed.anim || evictState(idx, key) !== "evicted") continue;
      const age = ageOf(ed.at, now);
      if (age >= DISINTEGRATE_MS && age < DISINTEGRATE_MS + EMPTY_BEAT_MS) {
        const b = validDesired(slotByKey.get(key)?.slot_index ?? knownBay(idx, key));
        if (b != null && !taken[b]) taken[b] = true; // held empty, no BayState fill
      }
    }
  }

  const deferred: Cand[] = [];
  for (const c of incoming) {
    const d = validDesired(c.desired);
    if (d != null && d < effective && !taken[d]) put(c, d);
    else {
      const f = firstFree(true);
      if (f >= 0) put(c, f);
      else deferred.push(c);
    }
  }

  // 3d. reserved bay: the pool is full and the victim has not left yet (or the vacated bay is in its empty beat)
  if (deferred.length > 0) {
    const reservable: number[] = [];
    for (const b of bays) if (b.phase === "evicting" || b.phase === "disintegrating") reservable.push(b.index);
    for (const b of bays) if (b.phase === "empty" && taken[b.index]) reservable.push(b.index); // empty beat
    const nvBay = bays.find((b) => b.key && b.key === nextVictimKey)?.index;
    if (reservable.length === 0 && nvBay != null) reservable.push(nvBay); // spawn_start before lru_evicting
    deferred.forEach((c, i) => {
      const bi = reservable[i];
      if (bi != null) bays[bi].reservedFor = { model: c.model, cameraId: c.cameraId ?? null };
    });
  }

  return bays;
}

// ------------------------------------------------------------------ helpers --
/** Which static art a phase uses. */
export const ART_FOR_PHASE: Record<BayPhase, "empty" | "active" | "pinned" | "loading" | "evicting"> = {
  empty: "empty",
  warm: "active",
  pinned: "pinned",
  loading: "loading",
  evicting: "evicting",
  disintegrating: "empty",
  materializing: "active",
};

/** Seconds left on the camera lease for `key`, from the latest `pinned` event (null when unknown / released). */
export function leaseRemainingS(key: string, events: AgentFlowEvent[], now: number): number | null {
  const pool = (events ?? []).filter((e) => e.stage === "pool").sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
  for (let i = pool.length - 1; i >= 0; i--) {
    const e = pool[i];
    if (e.pool_key !== key) continue;
    if (e.action === "unpinned" || e.action === "lru_evicted" || e.action === "idle_reaped") return null;
    if (e.action === "pinned") {
      const lease = e.extra && typeof e.extra["lease_s"] === "number" ? (e.extra["lease_s"] as number) : null;
      if (lease == null) return null;
      const at = evTime(e);
      if (!Number.isFinite(at)) return null;
      return Math.max(0, lease - Math.max(0, now - at) / 1000);
    }
  }
  return null;
}

/** True while something time-based still has to change on screen (drives the single shared ticker). */
export function needsTicker(bays: BayState[], events: AgentFlowEvent[], now: number): boolean {
  if (bays.some((b) => (b.phase !== "empty" && b.phase !== "warm") || b.reservedFor)) return true;
  const horizon = DISINTEGRATE_MS + EMPTY_BEAT_MS + MATERIALIZE_MS + 100;
  return (events ?? []).some(
    (e) => e.stage === "pool" && (e.action === "lru_evicted" || e.action === "spawn_complete") && ageOf(evTime(e), now) < horizon,
  );
}

/** Caption shown under/in a bay. */
export function bayCaption(b: BayState): string {
  if (b.memoryLimited && b.phase === "empty") return "memory-limited";
  switch (b.phase) {
    case "evicting": return `Terminating ${b.model ?? "model"} (LRU)`;
    case "disintegrating": return `${b.model ?? "Model"} terminated`;
    case "loading": return `Loading ${b.model ?? "model"}${b.cameraId ? ` for ${b.cameraId}` : ""}…`;
    case "materializing": return `${b.model ?? "Model"} online`;
    case "pinned": return b.model ?? "pinned";
    case "warm": return b.model ?? "warm";
    default: return b.reservedFor ? `Reserved for ${b.reservedFor.model}` : "Empty bay";
  }
}

export function formatRelative(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 3) return "just now";
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  return `${Math.floor(m / 60)}h ago`;
}

export function transitionAt(t: PoolTransition): number {
  const v = Date.parse(t.ts);
  return Number.isFinite(v) ? v : Number.NaN;
}
