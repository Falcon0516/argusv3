"use client";

import React, { useState } from "react";
import {
  Bot,
  Construction,
  CarFront,
  Crosshair,
  Flame,
  Footprints,
  Gauge,
  Luggage,
  PersonStanding,
  Route,
  ScanEye,
  ScanFace,
  ScanText,
  Search,
  ShieldCheck,
  ShoppingBag,
  Siren,
  SprayCan,
  Trash2,
  TrafficCone,
  UserSearch,
  Users,
  type LucideIcon,
} from "lucide-react";
import type { AvatarDef } from "@/lib/avatars";

const ICONS: Record<string, LucideIcon> = {
  Bot, Construction, CarFront, Crosshair, Flame, Footprints, Gauge, Luggage,
  PersonStanding, Route, ScanEye, ScanFace, ScanText, Search, ShieldCheck,
  ShoppingBag, Siren, SprayCan, Trash2, TrafficCone, UserSearch, Users,
};

type AvatarState = "idle" | "working" | "alert" | "dim";

export function AvatarImage(props: {
  def: AvatarDef;
  size?: number | string;
  state?: AvatarState;
  className?: string;
  title?: string;
}): JSX.Element {
  const { def, size = 96, state = "idle", className = "", title } = props;
  const [failed, setFailed] = useState(false);
  const dim = typeof size === "number" ? `${size}px` : size;
  const Icon = ICONS[def.fallbackIcon] ?? Bot;

  const stateStyle: React.CSSProperties = {};
  if (state === "dim") {
    stateStyle.opacity = 0.45;
    stateStyle.filter = "grayscale(1)";
  } else if (state === "working") {
    stateStyle.filter = `drop-shadow(0 0 8px ${def.accent}) drop-shadow(0 0 2px ${def.accent})`;
  } else if (state === "alert") {
    stateStyle.filter = "drop-shadow(0 0 10px #EF4444) drop-shadow(0 0 3px #EF4444)";
  } else {
    stateStyle.filter = `drop-shadow(0 0 3px ${def.accent}55)`;
  }
  stateStyle.transition = "filter 200ms ease, opacity 200ms ease";

  const showImg = !!def.src && !failed;
  return (
    <span
      className={`inline-flex shrink-0 items-center justify-center ${className}`}
      style={{ width: dim, height: dim, ...stateStyle }}
      title={title ?? def.label}
      data-avatar-state={state}
    >
      {showImg ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={def.src}
          alt={def.label}
          loading="lazy"
          decoding="async"
          draggable={false}
          onError={() => setFailed(true)}
          style={{ width: "100%", height: "100%", objectFit: "contain" }}
        />
      ) : (
        <span role="img" aria-label={def.label} style={{ color: def.accent, display: "inline-flex" }}>
          <Icon style={{ width: "60%", height: "60%" }} />
        </span>
      )}
    </span>
  );
}

export default AvatarImage;
