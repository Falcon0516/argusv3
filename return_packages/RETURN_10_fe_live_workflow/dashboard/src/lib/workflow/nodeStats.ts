import type { AgentFlowEvent } from "@/lib/types";
import { eventToNodes } from "./eventToEdges";

export interface NodeStat {
  count: number; lastLatencyMs: number | null; keyIndex: number | null; lastEvent: AgentFlowEvent | null;
  triggers: Record<string, number>; evictions: number; confirmed: number; suppressed: number; passed: number; failed: number;
  loaded: number | null; maxLoaded: number | null;
}
const blank = (): NodeStat => ({ count: 0, lastLatencyMs: null, keyIndex: null, lastEvent: null, triggers: {}, evictions: 0,
  confirmed: 0, suppressed: 0, passed: 0, failed: 0, loaded: null, maxLoaded: null });

export const eventTime = (e: AgentFlowEvent): number => { const t = Date.parse(e.ts); return Number.isNaN(t) ? 0 : t; };

/** Per-node aggregates over the last `windowMs` (pure; `now` injectable for tests). Pool n/max comes from the newest pool_snapshot. */
export function nodeStats(events: AgentFlowEvent[], windowMs = 60_000, now: number = Date.now()): Record<string, NodeStat> {
  const out: Record<string, NodeStat> = {};
  const get = (id: string) => (out[id] ??= blank());
  let snapSeq = -1;
  for (const e of events) {
    if (e.pool_snapshot && e.seq > snapSeq) {
      const s = e.pool_snapshot; snapSeq = e.seq; const p = get("pool");
      p.loaded = s.loaded_count ?? s.loaded_keys?.length ?? s.loaded?.length ?? s.slots?.length ?? null;
      p.maxLoaded = s.effective_max_loaded ?? s.max_loaded ?? null;
    }
    if (now - eventTime(e) > windowMs) continue;
    for (const id of eventToNodes(e)) {
      const s = get(id); s.count++;
      if (!s.lastEvent || e.seq >= s.lastEvent.seq) {
        s.lastEvent = e;
        if (e.latency_ms != null) s.lastLatencyMs = e.latency_ms;
        if (e.key_index != null) s.keyIndex = e.key_index;
      }
      if (e.action === "gate_triggered" && e.trigger) s.triggers[e.trigger] = (s.triggers[e.trigger] ?? 0) + 1;
      if (e.action === "lru_evicted") s.evictions++;
      if (e.action === "verify_result") e.confirmed ? s.confirmed++ : s.suppressed++;
      if (e.action === "search_check") (e.extra as Record<string, unknown> | null)?.passed ? s.passed++ : s.failed++;
    }
  }
  return out;
}
