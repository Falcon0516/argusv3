"use client";
import { useEffect, useRef, useState } from "react";
import { EXIT_MS } from "@/lib/arena/characters";

export interface TransitionEntry<T> {
  item: T;
  key: string;
  /** departed from the source list; kept mounted until its exit animation ends */
  exiting: boolean;
  /** entered after the first render (so initial cards don't play the spawn animation) */
  fresh: boolean;
}

/**
 * Keeps items that left `items` mounted for `ms` so an exit animation can play.
 * Order is preserved (a departed item stays at its old position until removed).
 */
export function useExitTransition<T>(items: T[], keyOf: (t: T) => string, ms: number = EXIT_MS): TransitionEntry<T>[] {
  const [, force] = useState(0);
  const prev = useRef<{ key: string; item: T }[]>([]);
  const ghosts = useRef(new Map<string, T>());
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const initial = useRef<Set<string> | null>(null);

  const current = new Map(items.map((it) => [keyOf(it), it] as const));
  if (initial.current === null) initial.current = new Set(current.keys());

  // re-entered while exiting -> cancel the ghost
  current.forEach((_, k) => {
    if (ghosts.current.has(k)) {
      ghosts.current.delete(k);
      const t = timers.current.get(k);
      if (t) { clearTimeout(t); timers.current.delete(k); }
    }
  });
  // newly departed -> ghost
  for (const p of prev.current) {
    if (!current.has(p.key) && !ghosts.current.has(p.key)) ghosts.current.set(p.key, p.item);
  }

  const merged: TransitionEntry<T>[] = [];
  const placed = new Set<string>();
  for (const p of prev.current) {
    if (current.has(p.key)) {
      merged.push({ item: current.get(p.key) as T, key: p.key, exiting: false, fresh: !initial.current.has(p.key) });
      placed.add(p.key);
    } else if (ghosts.current.has(p.key)) {
      merged.push({ item: ghosts.current.get(p.key) as T, key: p.key, exiting: true, fresh: false });
      placed.add(p.key);
    }
  }
  current.forEach((it, k) => {
    if (!placed.has(k)) merged.push({ item: it, key: k, exiting: false, fresh: !initial.current!.has(k) });
  });
  prev.current = merged.map((m) => ({ key: m.key, item: m.item }));

  useEffect(() => {
    ghosts.current.forEach((_, k) => {
      if (timers.current.has(k)) return;
      timers.current.set(
        k,
        setTimeout(() => {
          timers.current.delete(k);
          ghosts.current.delete(k);
          prev.current = prev.current.filter((p) => p.key !== k);
          force((n) => n + 1);
        }, ms),
      );
    });
  });
  useEffect(() => {
    const t = timers.current;
    return () => { t.forEach((x) => clearTimeout(x)); t.clear(); };
  }, []);

  return merged;
}
