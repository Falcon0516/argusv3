import type { CameraAgentView } from "@/hooks";
import type { CharacterKind } from "./characters";
import { THOUGHT_IDLE_MS } from "./characters";

export type ThoughtKind = "vlm" | "verify" | "search" | "infer" | "idle";
export interface Thought { text: string | null; kind: ThoughtKind; streaming: boolean }

export interface ThoughtInput {
  kind: CharacterKind;
  /** Real per-camera text for this character (see viewTextFor); null when the backend has sent none. */
  viewText: string | null;
  /** from useLatestThinking for this character's scope */
  hook: { text: string | null; ts: string | null; kind: ThoughtKind };
  working: boolean;
  nowMs: number;
}

export function plural(n: number, one: string, many = one + "s"): string {
  return `${n} ${n === 1 ? one : many}`;
}

type ViewLike = Pick<CameraAgentView, "counts" | "agentStates" | "stage1Thinking" | "stage2Thinking">;

/** `Pistol 0.82 · 41 ms` style summary from the real per-camera agent state. */
export function specialistSummary(view: ViewLike, model?: string): string | null {
  const s = model ? view.agentStates?.[model] : undefined;
  if (!s) return null;
  const parts: string[] = [];
  if (s.last_label) parts.push(s.last_confidence != null ? `${s.last_label} ${s.last_confidence.toFixed(2)}` : s.last_label);
  if (s.last_infer_ms != null) parts.push(`${Math.round(s.last_infer_ms)} ms`);
  return parts.length ? parts.join(" · ") : null;
}

/** The authoritative per-camera string for a character (UX_DIRECTION §3). */
export function viewTextFor(kind: CharacterKind, view: ViewLike, model?: string): string | null {
  switch (kind) {
    case "edge": return `${plural(view.counts?.person ?? 0, "person")} · ${plural(view.counts?.vehicle ?? 0, "vehicle")}`;
    case "router": return view.stage1Thinking ?? null;
    case "verifier": return view.stage2Thinking ?? null;
    case "specialist": return specialistSummary(view, model);
    default: return null;
  }
}

/**
 * Choose the bubble text for a character. Only real backend strings are used.
 * `streaming` (dots) while a *_start has no result; kind falls to "idle" after 20 s of silence.
 */
export function thoughtFor(i: ThoughtInput): Thought {
  const kind: ThoughtKind =
    i.kind === "router" ? "vlm" : i.kind === "verifier" ? "verify" : i.kind === "investigator" ? "search" : "infer";
  const text = i.viewText ?? i.hook.text;
  if (i.kind === "edge") return { text, kind, streaming: false }; // live counts never idle
  if (i.working) return { text, kind, streaming: true };
  const age = i.hook.ts ? i.nowMs - Date.parse(i.hook.ts) : Number.POSITIVE_INFINITY;
  const idle = !text || (i.viewText == null ? age > THOUGHT_IDLE_MS : age > THOUGHT_IDLE_MS && i.kind !== "specialist");
  return { text, kind: idle ? "idle" : kind, streaming: false };
}
