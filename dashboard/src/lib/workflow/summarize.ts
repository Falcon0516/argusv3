import type { AgentFlowEvent } from "@/lib/types";

const pct = (v?: number | null) => (v == null ? "" : ` ${(v * 100).toFixed(0)}%`);
const clip = (s: string, n = 140) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
const ex = (e: AgentFlowEvent, k: string) => (e.extra ? (e.extra as Record<string, unknown>)[k] : undefined);

/** One-line, human-readable summary of a real backend event (never throws). */
export function summarize(e: AgentFlowEvent): string {
  try {
    switch (e.action) {
      case "edge_result": return `${e.counts?.person ?? 0} persons · ${e.counts?.vehicle ?? 0} vehicles`;
      case "gate_triggered": return clip(`${e.trigger ?? "trigger"}${e.reason ? ` — ${e.reason}` : ""}`);
      case "router_start": return `routing with ${e.vlm_model ?? "VLM"}`;
      case "router_decision": return clip(`picks ${(e.picks ?? []).join(", ") || "none"}${e.key_index != null ? ` · key #${String(e.key_index).padStart(2, "0")}` : ""}`);
      case "router_failed": return clip(`router failed${e.reason ? `: ${e.reason}` : ""}`);
      case "merge_active": {
        const add = (ex(e, "added") as string[] | undefined) ?? [], rem = (ex(e, "removed") as string[] | undefined) ?? [];
        return clip(`active ${(e.active_models ?? []).length} (+${add.length} −${rem.length})`);
      }
      case "acquire_wait": return clip(`waiting for slot: ${e.model ?? "?"}${e.reason ? ` — ${e.reason}` : ""}`);
      case "spawn_start": return `loading ${e.model ?? e.pool_key ?? "?"}`;
      case "spawn_complete": return `loaded ${e.model ?? "?"}`;
      case "spawn_failed": return clip(`spawn failed ${e.model ?? ""}${e.reason ? `: ${e.reason}` : ""}`);
      case "reuse": return `reused ${e.model ?? "?"}`;
      case "pinned": return `pinned ${e.model ?? "?"}`;
      case "unpinned": return `unpinned ${e.model ?? "?"}`;
      case "lru_evicting": return clip(`evicting ${e.victim_model ?? "?"} for ${e.model ?? "?"}`);
      case "lru_evicted": return clip(`evicted ${e.victim_model ?? e.model ?? "?"}${e.reason ? ` (${e.reason})` : ""}`);
      case "idle_reaped": return clip(`reaped idle ${e.model ?? "?"}`);
      case "lease_yielded": return clip(`lease yielded ${e.model ?? ""}${e.reason ? ` — ${e.reason}` : ""}`);
      case "pool_resized": return `max loaded ${String(ex(e, "previous") ?? "?")} → ${String(ex(e, "effective_max_loaded") ?? "?")}`;
      case "infer_result": {
        const d = (e.detections ?? []).slice(0, 3).map((x) => `${x.label} ${x.confidence.toFixed(2)}`).join(", ");
        return clip(`${e.model ?? e.agent_id ?? "model"}: ${d || "no detections"}`);
      }
      case "infer_error": return clip(`${e.model ?? "model"} error${e.reason ? `: ${e.reason}` : ""}`);
      case "verify_start": return `verifying ${e.model ?? "?"}${e.key_index != null ? ` · key #${String(e.key_index).padStart(2, "0")}` : ""}`;
      case "verify_result": return clip(`${e.confirmed ? "CONFIRMED" : "suppressed"}${pct(e.confidence)} ${e.model ?? ""}${e.reason ? ` — ${e.reason}` : ""}`);
      case "event_emitted": return clip(`${String(ex(e, "severity") ?? "info")} ${String(ex(e, "kind") ?? "event")}: ${String(ex(e, "label") ?? e.model ?? "")}`);
      case "search_started": return "investigation started";
      case "search_parsed": return clip(`target ${String(ex(e, "target") ?? "?")}${e.thinking ? ` — ${e.thinking}` : ""}`);
      case "search_check": return `${String(ex(e, "check") ?? "check")} ${ex(e, "passed") ? "passed" : "failed"}${pct(e.confidence)}`;
      case "search_confirm_start": return "VLM confirming candidate";
      case "search_confirm_result": return `${e.confirmed ? "confirmed" : "rejected"}${pct(e.confidence)}`;
      case "search_match": return `MATCH${pct(e.confidence)}`;
      case "search_stopped": return clip(`investigation stopped${e.reason ? `: ${e.reason}` : ""}`);
      default: return clip(e.reason || e.description || e.action);
    }
  } catch {
    return e.action;
  }
}
