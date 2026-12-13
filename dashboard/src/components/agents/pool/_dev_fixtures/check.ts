// Run:  cd dashboard && npx tsx src/components/agents/pool/_dev_fixtures/check.ts
// Scripted replays of deriveBayStates. Exits non-zero on any failed assertion.
import assert from "node:assert/strict";
import { deriveBayStates, DISINTEGRATE_MS, MATERIALIZE_MS, type BayPhase } from "../../../../lib/pool/choreography";
import {
  T0, VICTIM_KEY, INCOMING_KEY, canonicalSequence, viewFor, resetSeq, evSpawnStart, evEvicting, evEvicted, evComplete, evPinned,
  type SlotMode,
} from "./replay";

function trace(events: ReturnType<typeof canonicalSequence>, mode: SlotMode, bay = 0, to = T0 + 4000) {
  const out: { t: number; phase: BayPhase; model?: string }[] = [];
  for (let t = T0 - 200; t <= to; t += 25) {
    const bays = deriveBayStates(viewFor(events, t, mode), t, events.filter((e) => Date.parse(e.ts) <= t));
    const b = bays[bay];
    const last = out[out.length - 1];
    if (!last || last.phase !== b.phase || last.model !== b.model) out.push({ t: t - T0, phase: b.phase, model: b.model });
  }
  return out;
}
const phases = (tr: ReturnType<typeof trace>) => tr.map((x) => x.phase).join(" → ");
const EXPECT = "warm → evicting → disintegrating → empty → loading → materializing → warm";

// 1. canonical sequence, realistic load time, all three ways the snapshot may look
for (const mode of ["exact", "loading-slot", "lagged-1hz"] as SlotMode[]) {
  const tr = trace(canonicalSequence(), mode);
  console.log(`[canonical/${mode}]`, phases(tr));
  tr.forEach((x) => console.log(`    t+${String(x.t).padStart(5)} ms  ${x.phase.padEnd(15)} ${x.model ?? ""}`));
  assert.equal(phases(tr), EXPECT, `canonical/${mode}`);
}

// 2. fast load (event_examples.jsonl timing: complete 350 ms after evicted) -> disintegration is cut short, never blocks
{
  resetSeq();
  const ev = [evSpawnStart(T0), evEvicting(T0 + 2), evEvicted(T0 + 60), evComplete(T0 + 410)];
  const tr = trace(ev, "exact");
  console.log("[fast-load snap]", phases(tr));
  assert.ok(phases(tr).endsWith("evicting → disintegrating → materializing → warm"));
}

// 3. pinned after complete
{
  const ev = canonicalSequence();
  ev.push(evPinned(T0 + 1505 + 100 + 0));
  const tr = trace(ev, "exact", 0, T0 + 4500);
  console.log("[pinned]", phases(tr));
  assert.ok(phases(tr).endsWith("materializing → pinned") || phases(tr).endsWith("materializing → warm → pinned"));
}

// 4. every arrival order of the four pool events converges to the same final truth and never throws
function permutations<T>(a: T[]): T[][] {
  if (a.length <= 1) return [a];
  return a.flatMap((x, i) => permutations([...a.slice(0, i), ...a.slice(i + 1)]).map((p) => [x, ...p]));
}
let permCount = 0;
for (const order of permutations([0, 1, 2, 3])) {
  resetSeq();
  const makers = [
    (at: number) => evSpawnStart(at), (at: number) => evEvicting(at), (at: number) => evEvicted(at), (at: number) => evComplete(at, 0),
  ];
  // arrival order = `order`; timestamps follow arrival order (seq is stamped on arrival)
  const events = order.map((k, i) => makers[k](T0 + i * 300));
  for (const mode of ["exact", "loading-slot", "lagged-1hz"] as SlotMode[]) {
    let sawIncoming = false;
    for (let t = T0 - 100; t <= T0 + 6000; t += 50) {
      const bays = deriveBayStates(viewFor(events, t, mode), t, events.filter((e) => Date.parse(e.ts) <= t));
      assert.equal(bays.length, 3);
      const keys = bays.map((b) => b.key).filter(Boolean);
      assert.equal(new Set(keys).size, keys.length, `duplicate key in bays @${t - T0} order=${order} mode=${mode}`);
      if (bays.some((b) => b.key === INCOMING_KEY)) sawIncoming = true;
    }
    const finalBays = deriveBayStates(viewFor(events, T0 + 6000, mode), T0 + 6000, events);
    const fin = finalBays.map((b) => `${b.phase}:${b.key ?? "-"}`);
    // final truth: incoming warm somewhere (if complete was delivered), victim gone, the other two untouched
    assert.ok(finalBays.some((b) => b.key === INCOMING_KEY && b.phase === "warm"), `incoming not warm order=${order} mode=${mode}: ${fin}`);
    assert.ok(!finalBays.some((b) => b.key === VICTIM_KEY), `victim still present order=${order} mode=${mode}: ${fin}`);
    assert.ok(finalBays.every((b) => b.phase === "warm"), `non-warm leftover order=${order} mode=${mode}: ${fin}`);
    assert.ok(sawIncoming);
    permCount++;
  }
}
console.log(`[orderings] ${permCount} permutation x mode runs converged to the same final truth`);

// 5. memory pressure: effectiveMaxLoaded 2 -> third bay dimmed "memory-limited"
{
  const v = viewFor([], T0, "exact");
  const bays = deriveBayStates({ ...v, effectiveMaxLoaded: 2, slots: v.slots.slice(0, 2) }, T0, []);
  assert.deepEqual(bays.map((b) => b.memoryLimited), [false, false, true]);
  assert.equal(bays[2].phase, "empty");
}

// 6. empty / offline pool: three empty bays, no throw on garbage
{
  const v = { maxLoaded: 3, effectiveMaxLoaded: 3, slots: [], transitions: [], spawnedTotal: 0, evictedTotal: 0, pendingSpawns: [], evicting: [], connected: false };
  const bays = deriveBayStates(v, T0, []);
  assert.deepEqual(bays.map((b) => b.phase), ["empty", "empty", "empty"]);
  const junk = deriveBayStates({ ...v, maxLoaded: 0, effectiveMaxLoaded: NaN as unknown as number }, NaN, [{ stage: "pool", action: "lru_evicted", ts: "nope", seq: 1, id: "x" } as never]);
  assert.equal(junk.length, 3);
}

// 7. pool not full: spawn goes to a free bay with no eviction, loading -> materializing -> warm
{
  resetSeq();
  const ev = [evSpawnStart(T0), evComplete(T0 + 900, 2)];
  const v0 = viewFor(ev, T0 + 100, "exact");
  const partial = { ...v0, slots: v0.slots.slice(0, 2) };
  const b = deriveBayStates(partial, T0 + 100, ev.slice(0, 1));
  assert.equal(b[2].phase, "loading");
  assert.equal(b[2].cameraId, "cam6");
}

// 8. spawn_start arrives while the pool is full and before lru_evicting: incoming is *reserved* on the next-victim bay
{
  resetSeq();
  const ev = [evSpawnStart(T0)];
  const bays = deriveBayStates(viewFor(ev, T0 + 50, "exact"), T0 + 50, ev);
  assert.deepEqual(bays.map((x) => x.phase), ["warm", "warm", "warm"]);
  assert.equal(bays[0].reservedFor?.model, "realtime-weapon-detection");
  assert.equal(bays[0].nextVictim, true);
}
console.log(`windows: disintegrate ${DISINTEGRATE_MS} ms, materialize ${MATERIALIZE_MS} ms`);
console.log("ALL CHECKS PASSED");
