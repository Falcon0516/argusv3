import React from "react";

export type GlowAccent = "cyan" | "violet" | "amber" | "red" | "green";

const ACCENT_CLASS: Record<GlowAccent, string> = {
  cyan: "argus-glow-cyan",
  violet: "argus-glow-violet",
  amber: "argus-glow-amber",
  red: "argus-glow-red",
  green: "argus-glow-green",
};

/** Control-room card: 1px line border, 12px radius, faint accent inner glow, grid backdrop. */
export function GlowPanel({
  title,
  subtitle,
  accent = "cyan",
  right,
  children,
  className,
}: {
  title?: React.ReactNode;
  subtitle?: React.ReactNode;
  accent?: GlowAccent;
  right?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}) {
  const hasHeader = Boolean(title || subtitle || right);
  return (
    <section
      className={`argus-panel argus-grid-bg ${ACCENT_CLASS[accent]} flex min-w-0 flex-col overflow-hidden ${className ?? ""}`}
    >
      {hasHeader && (
        <header className="flex flex-wrap items-center justify-between gap-2 border-b border-argus-line bg-argus-panel2/70 px-3 py-2">
          <div className="min-w-0">
            {title && <h3 className="truncate text-sm font-semibold text-argus-text">{title}</h3>}
            {subtitle && <p className="truncate text-[11px] text-argus-muted">{subtitle}</p>}
          </div>
          {right && <div className="flex shrink-0 items-center gap-2">{right}</div>}
        </header>
      )}
      <div className="min-h-0 flex-1 p-3">{children}</div>
    </section>
  );
}

export default GlowPanel;
