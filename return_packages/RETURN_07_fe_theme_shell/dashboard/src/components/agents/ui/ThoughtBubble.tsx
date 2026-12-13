import React from "react";
import { FX_ASSETS } from "@/lib/avatars";

export type ThoughtKind = "vlm" | "verify" | "search" | "infer" | "idle";

function clip(text: string, max: number): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, Math.max(0, max - 1)).trimEnd()}…` : t;
}

/**
 * Above-head thought bubble. The text is ALWAYS real DOM text; the cloud image is
 * a decorative, optional backdrop (hidden if it fails to load).
 *
 *   <ThoughtBubble text={view.stage1Thinking} kind="vlm" streaming={view.pipelineStage === "stage1_routing"} />
 *
 * Point the tail at an avatar's head by setting the CSS variable on the bubble
 * (or a parent):  style={{ "--argus-bubble-tail-x": "62%" } as React.CSSProperties}
 *
 * Renders nothing when there is no text and it is not streaming.
 * Fixed max width 260 px, clamped to 3 lines, full text on hover / focus + `title`.
 */
export function ThoughtBubble({
  text,
  kind = "vlm",
  streaming = false,
  maxChars = 140,
  className,
}: {
  text?: string | null;
  kind?: ThoughtKind;
  streaming?: boolean;
  maxChars?: number;
  className?: string;
}) {
  const [imgOk, setImgOk] = React.useState(true);
  const full = (text ?? "").replace(/\s+/g, " ").trim();
  if (!full && !streaming) return null;

  const shown = clip(full, maxChars);
  const idle = kind === "idle";
  const hasMore = full.length > shown.length || full.length > 90;
  const live = idle ? {} : ({ role: "status", "aria-live": "polite" } as const);

  return (
    <div
      key={idle ? "idle" : "active"}
      data-kind={kind}
      className={`argus-bubble argus-anim-bubble-pop group px-3 py-2 text-[11px] leading-snug ${className ?? ""}`}
      title={full || undefined}
      tabIndex={hasMore ? 0 : undefined}
      {...live}
    >
      {imgOk && (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={FX_ASSETS.thoughtBubble}
          alt=""
          aria-hidden
          draggable={false}
          onError={() => setImgOk(false)}
          className="pointer-events-none absolute inset-0 h-full w-full select-none object-fill opacity-[0.12]"
        />
      )}
      <p className="relative line-clamp-3 break-words text-argus-text">
        {shown}
        {streaming && (
          <span aria-hidden className={`argus-anim-thinking-dots text-argus-muted ${shown ? "ml-1" : ""}`}>
            <span />
            <span />
            <span />
          </span>
        )}
      </p>
      {hasMore && (
        <div
          className="pointer-events-none absolute bottom-full left-1/2 z-50 mb-2 hidden max-h-48 w-72 -translate-x-1/2 overflow-y-auto rounded-lg border border-argus-line bg-argus-panel2 p-2.5 text-[11px] text-argus-text shadow-xl group-focus-within:block group-hover:block"
          role="tooltip"
        >
          {full}
        </div>
      )}
    </div>
  );
}

export default ThoughtBubble;
