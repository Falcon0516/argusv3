"use client";
import { useSyncExternalStore } from "react";

// One shared 1 Hz clock for the whole arena (no per-card timers).
let now = Date.now();
let timer: ReturnType<typeof setInterval> | null = null;
const subs = new Set<() => void>();

function subscribe(cb: () => void) {
  subs.add(cb);
  if (!timer) {
    now = Date.now();
    timer = setInterval(() => {
      now = Date.now();
      subs.forEach((f) => f());
    }, 1000);
  }
  return () => {
    subs.delete(cb);
    if (subs.size === 0 && timer) {
      clearInterval(timer);
      timer = null;
    }
  };
}

/** Returns epoch ms, updated at most once per second. */
export function useSecondTick(): number {
  return useSyncExternalStore(subscribe, () => now, () => 0);
}
