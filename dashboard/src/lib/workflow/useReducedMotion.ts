"use client";
import { useEffect, useState } from "react";
export function useReducedMotion(): boolean {
  const [r, setR] = useState(false);
  useEffect(() => {
    const m = window.matchMedia?.("(prefers-reduced-motion: reduce)"); if (!m) return;
    setR(m.matches); const f = () => setR(m.matches); m.addEventListener?.("change", f); return () => m.removeEventListener?.("change", f);
  }, []);
  return r;
}
