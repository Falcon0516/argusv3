import React from "react";

export function SectionHeader({
  eyebrow,
  title,
  description,
  right,
}: {
  eyebrow?: string;
  title: string;
  description?: string;
  right?: React.ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-end justify-between gap-3">
      <div className="min-w-0">
        {eyebrow && (
          <p className="text-[10px] font-semibold uppercase tracking-[0.2em] text-argus-cyan">
            {eyebrow}
          </p>
        )}
        <h2 className="text-lg font-semibold tracking-tight text-argus-text">{title}</h2>
        {description && <p className="mt-0.5 max-w-3xl text-xs text-argus-muted">{description}</p>}
      </div>
      {right && <div className="flex shrink-0 items-center gap-2">{right}</div>}
    </div>
  );
}

export default SectionHeader;
