"use client";
// DEV ONLY harness. Never imported by app code.
import React, { useState } from "react";
import AgentArena from "../AgentArena";
import { installFixture, scenario } from "./fixtures";

const NAMES = ["zero", "three", "six", "offline", "search"] as const;
export default function ArenaPreview() {
  const [name, setName] = useState<(typeof NAMES)[number]>("three");
  const [sel, setSel] = useState<string | null>(null);
  installFixture(scenario(name));
  return (
    <div className="min-h-screen space-y-3 bg-slate-950 p-4">
      <div className="flex gap-2">{NAMES.map((n) => (
        <button key={n} onClick={() => setName(n)} className={`rounded border px-2 py-1 text-xs ${n === name ? "border-cyan-400 text-cyan-300" : "border-slate-700 text-slate-300"}`}>{n}</button>))}</div>
      <AgentArena key={name} selectedCamera={sel} onSelectCamera={setSel} />
    </div>
  );
}
