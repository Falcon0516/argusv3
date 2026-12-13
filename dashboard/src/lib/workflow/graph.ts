import type { FlowStage } from "@/lib/types";

export type NodeKind = "camera" | "edge" | "gate" | "s1" | "hyst" | "pool" | "spec" | "s2" | "bus" | "db" | "report" | "inv" | "xmatch";
export type IconKey = "camera" | "gate" | "groqKey" | "hysteresis" | "ramChip" | "eventBus" | "database" | "report" | "edgeAgent" | "specialist" | "investigator" | "match";

export const PER_CAMERA_KINDS: NodeKind[] = ["camera", "edge", "gate", "s1", "hyst"];

/** Fixed layout constants (SVG user units). Columns left→right per UX §5. */
export const GRAPH_LAYOUT = {
  nodeW: 124, nodeH: 84, colGap: 164, left: 20, top: 16, rowH: 100, bottomPad: 16,
  col: { camera: 0, edge: 1, gate: 2, s1: 3, hyst: 4, pool: 5, spec: 6, s2: 7, bus: 8, db: 9, report: 9, inv: 3, xmatch: 5 } as Record<NodeKind, number>,
  meta: {
    camera: { label: "Camera", stage: null, icon: "camera" },
    edge: { label: "Edge YOLO", stage: "edge_yolo", icon: "edgeAgent" },
    gate: { label: "Stage-1 Gate", stage: "stage1_gate", icon: "gate" },
    s1: { label: "Stage-1 VLM", stage: "stage1_vlm", icon: "groqKey" },
    hyst: { label: "Hysteresis", stage: "hysteresis", icon: "hysteresis" },
    pool: { label: "AgentPool", stage: "pool", icon: "ramChip" },
    spec: { label: "Specialists", stage: "specialist", icon: "specialist" },
    s2: { label: "Stage-2 VLM", stage: "stage2_vlm", icon: "groqKey" },
    bus: { label: "EventBus", stage: "event_bus", icon: "eventBus" },
    db: { label: "Database", stage: "event_bus", icon: "database" },
    report: { label: "Report", stage: "event_bus", icon: "report" },
    inv: { label: "Investigator", stage: "live_search", icon: "investigator" },
    xmatch: { label: "Cross-cam match", stage: "live_search", icon: "match" },
  } as Record<NodeKind, { label: string; stage: FlowStage | null; icon: IconKey }>,
};

/** Static edge topology. `perCamera` edges are replicated for each camera row. */
export const EDGE_DEFS: { from: NodeKind; to: NodeKind }[] = [
  { from: "camera", to: "edge" }, { from: "edge", to: "gate" }, { from: "gate", to: "s1" }, { from: "s1", to: "hyst" },
  { from: "hyst", to: "pool" }, { from: "pool", to: "spec" }, { from: "spec", to: "s2" }, { from: "s2", to: "bus" },
  { from: "bus", to: "db" }, { from: "bus", to: "report" }, { from: "inv", to: "xmatch" }, { from: "xmatch", to: "bus" },
];

export const nodeId = (kind: NodeKind, cam?: string | null): string =>
  PER_CAMERA_KINDS.includes(kind) && cam ? `${kind}:${cam}` : kind;
export const edgeId = (from: NodeKind, to: NodeKind, cam?: string | null): string =>
  `${nodeId(from, cam)}>${nodeId(to, cam)}`;

export interface GNode { id: string; kind: NodeKind; cameraId: string | null; x: number; y: number; label: string; stage: FlowStage | null; icon: IconKey }
export interface GEdge { id: string; from: string; to: string; cameraId: string | null; d: string; mx: number; my: number }
export interface Graph { nodes: GNode[]; edges: GEdge[]; width: number; height: number; cameraIds: string[] }

export function buildGraph(cameraIds: string[]): Graph {
  const L = GRAPH_LAYOUT; const rows = Math.max(1, cameraIds.length);
  const cx = (c: number) => L.left + L.nodeW / 2 + c * L.colGap;
  const rowY = (i: number) => L.top + i * L.rowH + L.rowH / 2;
  const sharedY = L.top + (rows * L.rowH) / 2;
  const searchY = L.top + rows * L.rowH + L.rowH / 2;
  const nodes: GNode[] = [];
  const add = (kind: NodeKind, y: number, cam: string | null) => {
    const m = L.meta[kind];
    nodes.push({ id: nodeId(kind, cam), kind, cameraId: cam, x: cx(L.col[kind]), y, label: m.label, stage: m.stage, icon: m.icon });
  };
  cameraIds.forEach((c, i) => PER_CAMERA_KINDS.forEach((k) => add(k, rowY(i), c)));
  (["pool", "spec", "s2", "bus"] as NodeKind[]).forEach((k) => add(k, sharedY, null));
  add("db", sharedY - 48, null); add("report", sharedY + 48, null);
  add("inv", searchY, null); add("xmatch", searchY, null);

  const byId = new Map(nodes.map((n) => [n.id, n]));
  const edges: GEdge[] = [];
  const mk = (from: string, to: string, cam: string | null) => {
    const a = byId.get(from), b = byId.get(to); if (!a || !b) return;
    const x1 = a.x + L.nodeW / 2, x2 = b.x - L.nodeW / 2, y1 = a.y, y2 = b.y, mxx = (x1 + x2) / 2;
    const d = y1 === y2 ? `M ${x1} ${y1} L ${x2} ${y2}` : `M ${x1} ${y1} C ${mxx} ${y1}, ${mxx} ${y2}, ${x2} ${y2}`;
    edges.push({ id: `${from}>${to}`, from, to, cameraId: cam, d, mx: mxx, my: (y1 + y2) / 2 });
  };
  for (const def of EDGE_DEFS) {
    const pc = PER_CAMERA_KINDS.includes(def.from) && PER_CAMERA_KINDS.includes(def.to);
    if (pc) cameraIds.forEach((c) => mk(nodeId(def.from, c), nodeId(def.to, c), c));
    else if (def.from === "hyst") cameraIds.forEach((c) => mk(nodeId("hyst", c), "pool", c));
    else mk(nodeId(def.from), nodeId(def.to), null);
  }
  const width = L.left * 2 + L.nodeW + 9 * L.colGap;
  const height = L.top + (rows + 1) * L.rowH + L.bottomPad;
  return { nodes, edges, width, height, cameraIds };
}

/** Camera ids for the rows: union of live camera views and ids seen in events, natural-sorted. */
export function mergeCameraIds(fromViews: string[], fromEvents: (string | null | undefined)[], max = 8): string[] {
  const s = new Set<string>(fromViews);
  for (const c of fromEvents) if (c) s.add(c);
  return Array.from(s).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).slice(0, max);
}
