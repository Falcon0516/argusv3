// Run:  cd dashboard && npx tsx src/components/agents/pool/_dev_fixtures/render.tsx
// SSR smoke test: renders every bay phase + the strip / timeline / meter / full visualizer without a backend.
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import assert from "node:assert/strict";
import { deriveBayStates, lruQueue } from "../../../../lib/pool/choreography";
import PoolBay, { PoolBayInfo } from "./../PoolBay";
import PoolQueueStrip from "../PoolQueueStrip";
import TransitionTimeline from "../TransitionTimeline";
import MemoryPressureMeter from "../MemoryPressureMeter";
import AgentPoolVisualizer from "../AgentPoolVisualizer";
import { T0, canonicalSequence, viewFor } from "./replay";

const events = canonicalSequence();
const at = (dt: number) => {
  const t = T0 + dt;
  const ev = events.filter((e) => Date.parse(e.ts) <= t);
  const view = viewFor(events, t, "exact");
  return { view, bays: deriveBayStates(view, t, ev), t };
};
const html = (el: React.ReactElement) => renderToStaticMarkup(el);

const cases: [number, string, string][] = [
  [-100, "warm", "Crowd_Density_Estimator"],
  [50, "evicting", "Terminating Crowd_Density_Estimator (LRU)"],
  [300, "disintegrating", "Crowd_Density_Estimator terminated"],
  [900, "empty", "Reserved for realtime-weapon-detection"],
  [1200, "loading", "Loading realtime-weapon-detection for cam6…"],
  [1700, "materializing", "realtime-weapon-detection online"],
  [2500, "warm", "realtime-weapon-detection"],
];
for (const [dt, phase, caption] of cases) {
  const { bays, t } = at(dt);
  assert.equal(bays[0].phase, phase, `t+${dt}`);
  const stage = html(<PoolBay bay={bays[0]} maxRank={2} now={t} />);
  const info = html(<PoolBayInfo bay={bays[0]} maxRank={2} leaseS={null} yielded={false} />);
  assert.ok(info.includes(caption), `caption "${caption}" missing at t+${dt}`);
  assert.ok(stage.includes(`data-phase="${phase}"`));
  console.log(`t+${String(dt).padStart(5)}  ${phase.padEnd(15)} ${caption}`);
}
// per-phase art / fx wiring
const A = (dt: number) => html(<PoolBay bay={at(dt).bays[0]} maxRank={2} now={at(dt).t} />);
assert.ok(A(50).includes("slot-evicting.png") && A(50).includes("argus-anim-alert-shake"));
assert.ok(A(300).includes("fx-evict.png") && A(300).includes("argus-anim-evict") && A(300).includes("slot-empty.png"));
assert.ok(A(1200).includes("slot-loading.png") && A(1200).includes("argus-anim-load-scan") && A(1200).includes("brightness-0"));
assert.ok(A(1700).includes("fx-spawn.png") && A(1700).includes("argus-anim-spawn") && A(1700).includes("slot-active.png"));

// pinned lease + selected camera dimming
{
  const { view, t } = at(2500);
  const pinnedView = { ...view, slots: view.slots.map((s) => (s.model === "pose-anomaly-live" ? { ...s, state: "pinned" as const, pins: ["cam3"] } : s)) };
  const bays = deriveBayStates(pinnedView, t, []);
  const b = bays.find((x) => x.phase === "pinned")!;
  assert.ok(b);
  const s = html(<PoolBay bay={b} maxRank={2} now={t} selectedCamera="cam1" />);
  assert.ok(s.includes("opacity:0.4"), "non-selected camera bay should dim");
  assert.ok(html(<PoolBayInfo bay={b} maxRank={2} leaseS={3.2} yielded={false} />).includes("lease 3.2s"));
  assert.ok(html(<PoolQueueStrip queue={lruQueue(pinnedView)} />).includes("next victim"));
}
// memory limited
{
  const v = at(2500).view;
  const bays = deriveBayStates({ ...v, effectiveMaxLoaded: 2, slots: v.slots.filter((x) => x.slot_index < 2) }, T0, []);
  assert.ok(html(<PoolBay bay={bays[2]} maxRank={1} now={T0} />).includes("memory-limited"));
  assert.ok(html(<MemoryPressureMeter maxLoaded={3} effectiveMaxLoaded={2} spawnedTotal={14} evictedTotal={11} />).includes("2 / 3 slots"));
}
// timeline
{
  const tr = [
    { id: "a", ts: new Date(T0).toISOString(), kind: "spawn" as const, model: "realtime-weapon-detection", key: "k", camera_id: "cam6", victim_model: "Crowd_Density_Estimator", load_ms: 408 },
    { id: "b", ts: new Date(T0 - 5000).toISOString(), kind: "lru_evicted" as const, model: "Crowd_Density_Estimator", key: "k2", camera_id: "cam1", reason: "lru" },
  ];
  const h = html(<TransitionTimeline transitions={tr} now={T0 + 3000} />);
  assert.ok(h.includes("spawn realtime-weapon-detection on cam6 · evicted Crowd_Density_Estimator") && h.includes("408 ms"));
  assert.ok(h.indexOf("spawn realtime") < h.indexOf("evicted (lru)"), "newest first");
  assert.ok(html(<TransitionTimeline transitions={[]} now={T0} />).includes("No pool transitions yet"));
}
// whole visualizer with the (offline/empty) hooks: idle copy, three empty bays, no throw
{
  const h = html(<AgentPoolVisualizer selectedCamera={null} />);
  assert.ok(h.includes("Pool idle — no specialist loaded"));
  assert.equal((h.match(/data-bay="/g) ?? []).length, 3);
  assert.equal((h.match(/slot-empty\.png/g) ?? []).length, 3);
}
console.log("RENDER CHECKS PASSED");
