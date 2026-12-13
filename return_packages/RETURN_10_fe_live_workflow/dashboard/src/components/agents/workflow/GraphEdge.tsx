"use client";
import React, { memo } from "react";
import type { GEdge } from "@/lib/workflow/graph";

export interface GraphEdgeProps { edge: GEdge; flowing: boolean; hot: string | null; dim: boolean }

/** Static edge; dashes flow (argus-anim-flow-dash) while the camera is in that pipeline stage. */
function GraphEdgeImpl({ edge, flowing, hot, dim }: GraphEdgeProps) {
  return (
    <g opacity={dim ? 0.3 : 1}>
      <path d={edge.d} fill="none" stroke="#1E2B47" strokeWidth={2} />
      {(flowing || hot) && (
        <path
          d={edge.d} fill="none" stroke={hot ?? "#22D3EE"} strokeWidth={hot ? 2.5 : 1.75} strokeOpacity={hot ? 0.9 : 0.7}
          strokeDasharray="6 6" className={flowing ? "argus-anim-flow-dash wf-dash" : undefined}
        />
      )}
    </g>
  );
}
export default memo(GraphEdgeImpl);

export interface Packet { key: string; edge: string; color: string; born: number }

/** One pulse packet travelling along an edge path (SMIL, so no per-frame JS). */
export const PulsePacket = memo(function PulsePacket({ d, mx, my, color, still }: { d: string; mx: number; my: number; color: string; still: boolean }) {
  if (still) return <circle cx={mx} cy={my} r={4} fill={color} opacity={0.9} />;
  return (
    <g>
      <circle r={4.5} fill={color}>
        <animateMotion dur="0.8s" repeatCount="1" fill="freeze" path={d} />
        <animate attributeName="opacity" values="1;1;0" keyTimes="0;0.8;1" dur="0.8s" fill="freeze" />
      </circle>
      <circle r={9} fill={color} opacity={0.25} className="argus-anim-pulse-packet">
        <animateMotion dur="0.8s" repeatCount="1" fill="freeze" path={d} />
      </circle>
    </g>
  );
});
