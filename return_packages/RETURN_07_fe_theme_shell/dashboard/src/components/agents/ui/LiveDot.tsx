import React from "react";

/** Small connection indicator. Green + ping when live, red when not. */
export function LiveDot({ live, label }: { live: boolean; label?: string }) {
  const text = label ?? (live ? "LIVE" : "OFFLINE");
  return (
    <span
      role="status"
      aria-label={`${text}`}
      className={`inline-flex items-center gap-1.5 text-[11px] font-semibold tracking-wide ${
        live ? "text-argus-green" : "text-argus-red"
      }`}
    >
      <span className="relative flex h-2 w-2">
        {live && (
          <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-argus-green opacity-70" />
        )}
        <span
          className={`relative inline-flex h-2 w-2 rounded-full ${
            live ? "bg-argus-green" : "bg-argus-red"
          }`}
        />
      </span>
      <span>{text}</span>
    </span>
  );
}

export default LiveDot;
