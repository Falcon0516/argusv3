import React from "react";

export type StatusTone = "info" | "warning" | "critical" | "success" | "neutral" | "violet";

const TONES: Record<StatusTone, { box: string; dot: string }> = {
  info: { box: "border-argus-cyan/40 bg-argus-cyan/10 text-argus-cyan", dot: "bg-argus-cyan" },
  warning: { box: "border-argus-amber/40 bg-argus-amber/10 text-argus-amber", dot: "bg-argus-amber" },
  critical: { box: "border-argus-red/45 bg-argus-red/10 text-red-300", dot: "bg-argus-red" },
  success: { box: "border-argus-green/40 bg-argus-green/10 text-green-300", dot: "bg-argus-green" },
  neutral: { box: "border-argus-line bg-slate-500/10 text-argus-muted", dot: "bg-slate-500" },
  violet: { box: "border-argus-violet/45 bg-argus-violet/10 text-violet-300", dot: "bg-argus-violet" },
};

export function StatusPill({
  tone,
  children,
  pulse,
  className,
}: {
  tone: StatusTone;
  children: React.ReactNode;
  pulse?: boolean;
  className?: string;
}) {
  const t = TONES[tone];
  return (
    <span
      className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${t.box} ${className ?? ""}`}
    >
      {pulse && (
        <span aria-hidden className={`h-1.5 w-1.5 rounded-full motion-safe:animate-pulse ${t.dot}`} />
      )}
      {children}
    </span>
  );
}

export default StatusPill;
