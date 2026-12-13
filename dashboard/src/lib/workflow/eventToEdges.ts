import type { AgentFlowEvent } from "@/lib/types";
import { edgeId, nodeId } from "./graph";

const ex = (e: AgentFlowEvent, k: string): unknown => (e.extra ? (e.extra as Record<string, unknown>)[k] : undefined);

/**
 * Edge ids (see graph.ts `edgeId`) that a real backend event should light, in travel order.
 * Per-camera edges need `camera_id`; events without one only light shared edges.
 */
export function eventToEdges(e: AgentFlowEvent): string[] {
  const c = e.camera_id ?? null;
  const out: string[] = [];
  const pc = (from: Parameters<typeof edgeId>[0], to: Parameters<typeof edgeId>[1]) => { if (c) out.push(edgeId(from, to, c)); };
  const sh = (from: Parameters<typeof edgeId>[0], to: Parameters<typeof edgeId>[1]) => out.push(edgeId(from, to));
  switch (e.action) {
    case "edge_result": pc("camera", "edge"); break;
    case "gate_triggered": pc("edge", "gate"); pc("gate", "s1"); break;
    case "router_start": case "router_failed": pc("gate", "s1"); break;
    case "router_decision": pc("s1", "hyst"); pc("hyst", "pool"); break;
    case "merge_active": pc("hyst", "pool"); break;
    case "acquire_wait": case "spawn_start": case "spawn_failed": case "reuse": case "pinned": case "unpinned": case "lease_yielded":
      pc("hyst", "pool"); break;
    case "spawn_complete": sh("pool", "spec"); break;
    case "infer_result": sh("pool", "spec"); sh("spec", "s2"); break;
    case "infer_error": sh("pool", "spec"); break;
    case "verify_start": sh("spec", "s2"); break;
    case "verify_result": sh("s2", "bus"); break;
    case "event_emitted":
      sh("bus", "db"); if (ex(e, "severity") === "critical") sh("bus", "report"); break;
    case "search_check": case "search_confirm_start": sh("inv", "xmatch"); break;
    case "search_confirm_result": sh("inv", "xmatch"); if (e.confirmed) sh("xmatch", "bus"); break;
    case "search_match": sh("inv", "xmatch"); sh("xmatch", "bus"); break;
    default: break; // lru_*, idle_reaped, pool_resized, search_started/parsed/stopped: node-only (see eventToNodes)
  }
  return out;
}

/** Node ids an event is attributed to (badges, flashes, tooltips). */
export function eventToNodes(e: AgentFlowEvent): string[] {
  const c = e.camera_id ?? null; const out: string[] = [];
  switch (e.stage) {
    case "edge_yolo": if (c) out.push(nodeId("edge", c), nodeId("camera", c)); break;
    case "stage1_gate": if (c) out.push(nodeId("gate", c)); break;
    case "stage1_vlm": if (c) out.push(nodeId("s1", c)); break;
    case "hysteresis": if (c) out.push(nodeId("hyst", c)); break;
    case "pool": out.push("pool"); break;
    case "specialist": out.push("spec"); break;
    case "stage2_vlm": out.push("s2"); break;
    case "event_bus": out.push("bus", "db"); if (ex(e, "severity") === "critical") out.push("report"); break;
    case "live_search":
      out.push("inv");
      if (/^search_(check|confirm_start|confirm_result|match)$/.test(e.action)) out.push("xmatch");
      break;
  }
  return out;
}
