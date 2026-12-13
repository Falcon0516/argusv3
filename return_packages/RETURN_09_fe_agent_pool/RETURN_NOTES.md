# RETURN NOTES — Agent 09 · Agent Pool Visualizer (LRU Eviction & Loading)

## 1. Summary of what I built
- `AgentPoolVisualizer` (default export): the 1200×525 `pool-container` art as the stage with three `PoolBay` overlays positioned from measured pixel rectangles, detail plates under each bay, a live caption bar (`aria-live`), the LRU→MRU `PoolQueueStrip`, `MemoryPressureMeter`, and a 30-row `TransitionTimeline`.
- `lib/pool/choreography.ts`: a **pure** state machine `deriveBayStates(view, now, recentEvents)`. Truth = `view.slots`; transient phases come from `pendingSpawns`, `evicting` and the pool events' timestamps. Events win over a lagging 1 Hz snapshot (a victim whose `lru_evicted` arrived is dropped even if the snapshot still lists it; a `spawn_complete` creates the bay even if the snapshot has not caught up). Any arrival order of the four pool events converges to the same final truth; a newer state always snaps over a running animation.
- One shared 250 ms ticker, running only while a countdown/transition is active (`needsTicker`).
- `/system`: the 3 RAM-slot cards gain a mini-avatar + `LRU · next victim … MRU` rank pill, an LRU→MRU mini strip, and an "Open Agent Pool →" link to `/agents#arena`. Falls back to the original strings when `slots` is absent. 18-model table, memory bar, VLM latency and 20-key grid untouched.

## 2. Files
### New
- `dashboard/src/lib/pool/choreography.ts`
- `dashboard/src/components/agents/pool/AgentPoolVisualizer.tsx` (default export)
- `dashboard/src/components/agents/pool/PoolBay.tsx` (default `PoolBay` stage overlay + named `PoolBayInfo`, `rankLabel`, `bayMatchesCamera`)
- `dashboard/src/components/agents/pool/PoolQueueStrip.tsx`, `TransitionTimeline.tsx`, `MemoryPressureMeter.tsx`
- `dashboard/src/components/agents/pool/_dev_fixtures/{replay.ts,check.ts,render.tsx}` (dev only, not imported by app code)
### Modified
- `dashboard/src/app/system/page.tsx` (additive; the only removed lines are the slot-name `<div>` re-wrapped with identical text)

## 3. How to test / verify
```
cd workspace/dashboard && npm ci
npx tsc --noEmit                      # 0 errors
npm run build                         # Compiled successfully; /system 6.25 kB
npx tsx src/components/agents/pool/_dev_fixtures/check.ts    # ALL CHECKS PASSED
npx tsx src/components/agents/pool/_dev_fixtures/render.tsx  # RENDER CHECKS PASSED
```
**Canonical eviction trace** (bay 0, 25 ms sampling; `spawn_start t0`, `lru_evicting t0+2`, `lru_evicted t0+100`, `spawn_complete t0+1500`). Identical for all three snapshot behaviours (exact / incoming listed as a `loading` slot / slots lagging 1 Hz):
```
warm → evicting → disintegrating → empty → loading → materializing → warm
    t+ -200 ms  warm            Crowd_Density_Estimator
    t+   25 ms  evicting        Crowd_Density_Estimator      "Terminating Crowd_Density_Estimator (LRU)"
    t+  100 ms  disintegrating  Crowd_Density_Estimator      (fx-evict, 700 ms)
    t+  800 ms  empty                                        (200 ms beat, "Reserved for realtime-weapon-detection")
    t+ 1000 ms  loading         realtime-weapon-detection    "Loading realtime-weapon-detection for cam6…"
    t+ 1500 ms  materializing   realtime-weapon-detection    (fx-spawn, 600 ms)
    t+ 2100 ms  warm            realtime-weapon-detection
```
Other cases asserted in `check.ts`: fast load (event_examples timing, complete 350 ms after evicted) snaps `evicting → disintegrating → materializing → warm` without waiting for the animation; `pinned` after complete; **all 24 arrival orders × 3 snapshot modes** converge to the same final truth with no duplicate keys; `effectiveMaxLoaded=2` dims the 3rd bay "memory-limited"; empty/offline and garbage input (NaN, bad timestamps) never throw; free-slot spawn goes straight to `loading`; `spawn_start` on a full pool before `lru_evicting` reserves the next-victim bay. `render.tsx` SSR-renders every phase and asserts art/FX/caption wiring (`slot-evicting` + `argus-anim-alert-shake`, `fx-evict` + `argus-anim-evict`, `slot-loading` + `brightness-0` silhouette + `argus-anim-load-scan`, `fx-spawn` + `argus-anim-spawn`), lease text, selected-camera dimming, timeline ordering (newest first), and the idle copy "Pool idle — no specialist loaded".

**Not verified:** no backend source is in the handoff, so I could not run `MOCK=1` or check the browser console; verification is fixtures + SSR + a PIL composite of the real PNGs to confirm the bay geometry. Animations were not seen running (the `argus-anim-*` keyframes live in Agent 07's `globals.css`, which I only have as the old file).

## 4. Contract adherence
- Deviations from CONTRACT:
  1. `BayState` has the contracted fields plus **additive optional** ones: `memoryLimited, nextVictim, slot, pins, loadMs, inferCount, reservedFor`.
  2. Bay count = `clamp(maxLoaded, 1, 3)` (the art has three bays); bays with index ≥ `effectiveMaxLoaded` are `memoryLimited`.
  3. To make the required `… disintegrating → empty → loading …` trace real, a vacated bay stays `empty` for a **200 ms cosmetic beat** (`EMPTY_BEAT_MS`) when an incoming model is in flight. It never gates state: `spawn_complete` snaps past it.
  4. I use plain Tailwind (slate/cyan/red/amber) and my own markup instead of Agent 07's `GlowPanel`/`StatusPill`/`LiveDot`, so this folder has no dependency on `components/agents/ui/`. Easy to swap at integration.
- CONTRACT_FEEDBACK:
  - `PoolSlotEntry`/`PoolView` carry no `pin_remaining_s`. I count the lease down from the `pinned` event's `extra.lease_s`, falling back to `cameras[].agent_states[model].pin_remaining_s` counted down locally from when the value last changed. A `lease_s`/`pin_remaining_s` on `PoolSlotEntry` would be simpler.
  - The `argus-anim-*` classes do not say which element they target or whether they hold their end state. I put `argus-anim-evict` / `argus-anim-spawn` on the avatar wrapper and the FX image with an inline `animation-fill-mode: forwards`, `argus-anim-load-scan` on a 3 px scan-line, and `argus-anim-alert-shake` on the avatar wrapper. Please document or confirm.
  - `asset_manifest.json` `content_bbox_norm` for `slot-*.png` (`[0.113, 0.065, 0.941, 0.961]`) includes the generator's corner sparkle. The real pod is ≈ x 0.117–0.883, y 0.065–0.935; I use that. Measured container arches: x 167–383 / 491–708 / 816–1032 px.
  - The tsconfig has no `target`, so `for…of` over `Map`/`Set` and spreading them fails `tsc` — all agents must use `Array.from`. (Could be fixed by adding `"target": "es2017"` in a file the integrator owns.)
  - `PoolView.transitions` ordering is unspecified (`recent_transitions` is "newest last"); the timeline sorts by `ts` itself.
  - Transient phases use event `ts` versus the client clock. Skew beyond 2 s disables the animation (state stays correct); same-machine setups are unaffected.
  - The contract does not say whether the incoming model appears in `slots` (as `loading`) during a spawn. Both variants are handled and tested.

## 5. REQUESTED_CHANGES_FOR_OTHERS
- Agent 07 (`app/agents/page.tsx`): render `<AgentPoolVisualizer selectedCamera={selectedCamera} />` inside the `#arena` section (right column, sticky). `/system` links to `/agents#arena`.
- Agent 07 (`globals.css`): ensure `argus-scroll` exists (used by the timeline) and that `argus-anim-evict` / `argus-anim-spawn` end invisible/visible respectively.
- Agent 06: `useFlowEvents({ stage: "pool", limit: 80 })` must return events with `seq` and `pool_snapshot` intact; the visualizer reads `pool_snapshot.slots[].slot_index` from `lru_evicting` to find the victim's bay.

## 6. Stubs I used locally (listed in workspace/.stubs_not_returned)
- `dashboard/src/lib/types.ts` (contract types appended verbatim)
- `dashboard/src/lib/avatars.ts`, `dashboard/src/components/agents/AvatarImage.tsx`, `dashboard/src/hooks/index.ts` (`usePoolView`, `useFlowEvents`, `useCameraAgents`, signatures per CONTRACT §4.1)

## 7. Known gaps / follow-ups / risks
- Not run against a live or `MOCK=1` backend and not visually inspected in a browser (see §3).
- Only the first three bays are drawn if `max_loaded` > 3 (art limit).
- Lease countdown is only as accurate as the `pinned` event / `pin_remaining_s`; if neither is present a pinned bay shows "leased" without a timer.
- If `pool_snapshot` is omitted from `lru_evicting`, the victim's bay comes from `view.slots[].slot_index`; if that is also absent it falls back to the first free bay (animation may play in the wrong bay but state stays correct).
- `AgentPoolVisualizer` is not mounted by any existing route here (Agent 07 composes `/agents`), so the production build only type-checks it.
