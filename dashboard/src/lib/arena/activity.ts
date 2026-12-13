import type { AgentFlowEvent } from "@/lib/types";
import { SEARCH_FRESH_MS, STAMP_MS } from "./characters";

export interface Verdict {
  confirmed: boolean;
  tsMs: number;
}

export interface LaneActivity {
  routerWorking: boolean;
  /** models whose verify_start has no verify_result yet (verifier is working on them) */
  verifying: string[];
  verdicts: Record<string, Verdict>;
}

function ms(ts: string | undefined): number {
  const n = ts ? Date.parse(ts) : NaN;
  return Number.isFinite(n) ? n : 0;
}

/**
 * Derive "working" / verdict state for one camera from its events (oldest -> newest).
 * Pure; the caller passes `events` already filtered by camera.
 */
export function deriveLaneActivity(events: AgentFlowEvent[]): LaneActivity {
  let routerWorking = false;
  const verifying = new Set<string>();
  const verdicts: Record<string, Verdict> = {};
  for (const e of events) {
    if (e.stage === "stage1_vlm") {
      if (e.action === "router_start") routerWorking = true;
      else if (e.action === "router_decision" || e.action === "router_failed") routerWorking = false;
    } else if (e.stage === "stage2_vlm" && e.model) {
      if (e.action === "verify_start") verifying.add(e.model);
      else if (e.action === "verify_result") {
        verifying.delete(e.model);
        verdicts[e.model] = { confirmed: e.confirmed === true, tsMs: ms(e.ts) };
      }
    }
  }
  return { routerWorking, verifying: Array.from(verifying), verdicts };
}

/** Which stamp (if any) is currently visible for a model. */
export function activeStamp(v: Verdict | undefined, nowMs: number): "confirmed" | "suppressed" | null {
  if (!v || nowMs - v.tsMs > STAMP_MS) return null;
  return v.confirmed ? "confirmed" : "suppressed";
}

/**
 * Search is active while any investigation has a live_search event younger than 60 s
 * and its latest event is not `search_stopped`. Events are oldest -> newest.
 */
export function isSearchActive(events: AgentFlowEvent[], nowMs: number): boolean {
  const last = new Map<string, AgentFlowEvent>();
  for (const e of events) {
    if (e.stage !== "live_search") continue;
    const id = (e.extra && typeof e.extra.investigation_id === "string" ? e.extra.investigation_id : "_") as string;
    last.set(id, e);
  }
  for (const e of Array.from(last.values())) {
    if (e.action === "search_stopped") continue;
    if (nowMs - ms(e.ts) < SEARCH_FRESH_MS) return true;
  }
  return false;
}

export function lastKeyChip(index: number | null, latencyMs: number | null): string | null {
  if (index == null) return null;
  const k = `#${String(index).padStart(2, "0")}`;
  return latencyMs != null ? `${k} · ${Math.round(latencyMs)} ms` : k;
}
