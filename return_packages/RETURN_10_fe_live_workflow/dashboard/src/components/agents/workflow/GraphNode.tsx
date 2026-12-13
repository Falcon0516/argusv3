"use client";
import React, { memo, useState } from "react";
import { GRAPH_LAYOUT, type GNode } from "@/lib/workflow/graph";

export interface GraphNodeProps {
  node: GNode; iconSrc: string | null; color: string; count: number; line1: string; line2: string;
  selected: boolean; dim: boolean; flashing: boolean; onClick?: (n: GNode) => void; onHover?: (id: string | null) => void;
}
const clip = (s: string, n = 21) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

function Glyph({ label, color }: { label: string; color: string }) {
  return (
    <g>
      <rect x={-15} y={-15} width={30} height={30} rx={7} fill="#0F1729" stroke={color} strokeWidth={1.5} />
      <text y={5} textAnchor="middle" fontSize={14} fontWeight={700} fill={color}>{label.charAt(0)}</text>
    </g>
  );
}

function GraphNodeImpl({ node, iconSrc, color, count, line1, line2, selected, dim, flashing, onClick, onHover }: GraphNodeProps) {
  const { nodeW: w, nodeH: h } = GRAPH_LAYOUT;
  const [imgOk, setImgOk] = useState(true);
  return (
    <g
      transform={`translate(${node.x} ${node.y})`}
      opacity={dim ? 0.4 : 1}
      style={{ cursor: onClick ? "pointer" : "default" }}
      onClick={() => onClick?.(node)}
      onMouseEnter={() => onHover?.(node.id)}
      onMouseLeave={() => onHover?.(null)}
      role="button" tabIndex={0} aria-label={`${node.label}${node.cameraId ? ` ${node.cameraId}` : ""}`}
      onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") onClick?.(node); }}
    >
      <title>{`${node.label}${node.cameraId ? ` (${node.cameraId})` : ""}`}</title>
      <rect x={-w / 2} y={-h / 2} width={w} height={h} rx={12} fill="#111A2E"
        stroke={selected ? "#22D3EE" : flashing ? color : "#1E2B47"} strokeWidth={selected || flashing ? 2 : 1}
        style={flashing ? { filter: `drop-shadow(0 0 6px ${color})` } : undefined} />
      <g transform={`translate(0 ${-h / 2 + 24})`}>
        {iconSrc && imgOk ? (
          <image href={iconSrc} x={-16} y={-16} width={32} height={32} preserveAspectRatio="xMidYMid meet" onError={() => setImgOk(false)} />
        ) : (
          <Glyph label={node.label} color={color} />
        )}
      </g>
      <text y={-h / 2 + 52} textAnchor="middle" fontSize={11} fontWeight={600} fill="#E6F1FF">
        {clip(node.cameraId && node.kind === "camera" ? node.cameraId : node.label)}
      </text>
      <text y={-h / 2 + 65} textAnchor="middle" fontSize={9.5} fill="#8AA0C0" fontFamily="ui-monospace, monospace">{clip(line1)}</text>
      <text y={-h / 2 + 77} textAnchor="middle" fontSize={9.5} fill={color} fontFamily="ui-monospace, monospace">{clip(line2)}</text>
      {count > 0 && (
        <g transform={`translate(${w / 2 - 6} ${-h / 2 + 2})`}>
          <rect x={-22} y={-8} width={28} height={16} rx={8} fill="#0B1020" stroke={color} strokeWidth={1} />
          <text x={-8} y={3.5} textAnchor="middle" fontSize={9.5} fontWeight={700} fill={color}>{count > 999 ? "999+" : count}</text>
        </g>
      )}
    </g>
  );
}
const GraphNode = memo(GraphNodeImpl);
export default GraphNode;
