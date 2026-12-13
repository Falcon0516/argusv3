# RETURN NOTES — Agent 10 · Live Workflow Graph, Flow Trace & Search Reasoning

## 1. Summary of what I built
- **LiveWorkflowGraph** (default export): inline-SVG pipeline, one row per camera (union of `useCameraAgents()` keys and camera ids seen in events), shared Pool/Specialists/Stage-2/EventBus/DB/Report drawn once, plus the Live-Search branch (Investigator → Cross-cam match → EventBus). Icons from `NODE_ASSETS`/agent avatars with `<image>` + SVG glyph fallback. `viewBox` scaling, container scrolls horizontally (min-width 1100).
- **Real activity only**: pulse packets (SMIL `animateMotion`, halo carries `argus-anim-pulse-packet`) fire per *new* event after the first (hydrate) delivery; per-edge coalescing (180 ms), hard cap 40 live packets; dashed `argus-anim-flow-dash` edges follow each camera's `pipelineStage`. Reduced-motion → static dot, no motion.
- **Badges** (60 s window via `nodeStats`): count, last latency, Groq key `#NN`, gate-trigger chips, pool `n/max` + evictions, Stage-2 ✓/✗. Hover shows latest event summary in the header strip; click filters trace stage; camera-node click → `onSelectCamera`.
- **FlowTrace** (default export): ≤200 DOM rows, newest-first / follow-bottom, Pause toggle + pause on hover, stage chips, only-thinking, only-pool, camera filter, expandable thinking, Export visible JSON.
- **SearchReasoningPanel**: filters `useFlowEvents({stage:"live_search"})` by `extra.investigation_id`; 5-step stepper + `ThoughtBubble`; collapsible, default open while running. Embedded in `/investigate` next to the timeline (additive).

## 2. Files
### New
- `dashboard/src/components/agents/workflow/{LiveWorkflowGraph,FlowTrace,SearchReasoningPanel,GraphNode,GraphEdge,TraceRow}.tsx`
- `dashboard/src/lib/workflow/{graph,eventToEdges,nodeStats,summarize,stages,filterStore,useReducedMotion,index}.ts`
### Modified
- `dashboard/src/app/investigate/page.tsx` — +1 import; timeline block wrapped in a 2-col grid (`xl:grid-cols-[minmax(0,1fr)_340px]`) and `<SearchReasoningPanel investigationId={detail.id} running={isActive}/>` added. `diff -w` shows zero removed lines; submission/upload/timeline/export logic untouched.

## 3. How verified
- `npm ci` → `npx tsc --noEmit` (clean) → `npm run build` (clean; `/investigate` 9.36 kB).
- Throwaway `npx tsx` script (not shipped) ran every line of `CONTRACT/event_examples.jsonl` through `eventToEdges`/`eventToNodes`/`summarize`, checked every returned edge id exists in the built graph (0 missing), checked `nodeStats` (gate chips, key #05, 284.5 ms, pool 3/3, 1 eviction, Stage-2 ✓1, report node on critical, 60 s window exclusion), and SSR-rendered Graph/FlowTrace/Panel from fixtures (28 nodes for 4 camera rows, 19 trace rows, 13 for `cam6` filter, 5-step stepper with thinking text, empty-state graph). This found and fixed a React `<title>` multi-child warning.
- **Not verified**: no browser, no live backend (`MOCK=1` not run) — **fixtures + SSR only**. Pulse/dash animation, hover/click and layout were not seen visually.

### eventToEdges table (edge = `from>to`; per-camera nodes camera/edge/gate/s1/hyst use the event's `camera_id`)
| action | edges lit | node(s) attributed |
|---|---|---|
| edge_result | camera→edge | edge, camera |
| gate_triggered | edge→gate, gate→s1 | gate |
| router_start / router_failed | gate→s1 | s1 |
| router_decision | s1→hyst, hyst→pool | s1 |
| merge_active | hyst→pool | hyst |
| acquire_wait, spawn_start, spawn_failed, reuse, pinned, unpinned, lease_yielded | hyst→pool (needs camera_id) | pool |
| spawn_complete | pool→spec | pool |
| lru_evicting, lru_evicted, idle_reaped, pool_resized | none (node flash only) | pool |
| infer_result | pool→spec, spec→s2 | spec |
| infer_error | pool→spec | spec |
| verify_start | spec→s2 | s2 |
| verify_result | s2→bus | s2 |
| event_emitted | bus→db (+ bus→report if `extra.severity=="critical"`) | bus, db, (report) |
| search_started / parsed / stopped | none (node flash only) | inv |
| search_check, search_confirm_start | inv→xmatch | inv, xmatch |
| search_confirm_result | inv→xmatch (+ xmatch→bus if confirmed) | inv, xmatch |
| search_match | inv→xmatch, xmatch→bus | inv, xmatch |

## 4. Contract adherence
- Deviations:
  1. **Shared stage filter**: contract says "tiny local context … exposed through props", but the page passes only `selectedCamera` and the two components are siblings, so a context in my folder can't reach both. I used a module-level store (`lib/workflow/filterStore.ts`, `useSyncExternalStore`). Both components also accept optional controlled props `stageFilter` / `onStageFilterChange`.
  2. Packet "recycling" = cap of 40 + expiry (keys change per packet), not DOM-node pooling.
  3. Stage-1/Stage-2 key-pool ranges (#00-#07 / #08-#19) are not enforced; badge shows the event's `key_index` as given.
- CONTRACT_FEEDBACK:
  - File names under `components/agents/ui/` aren't specified; I import `{ ThoughtBubble } from "@/components/agents/ui/ThoughtBubble"`. If Agent 07 uses another path/barrel, fix that one import in `SearchReasoningPanel.tsx`.
  - `useFlowEvents` order/semantics of `limit` unspecified; I pass `limit: 500`, and sort by `seq` myself.
  - Contract doesn't say which graph edge pool lifecycle events should light; chosen mapping above.
  - Assumes `extra.investigation_id` equals `InvestigationSummary.id` used by the page.
  - `tsconfig` has no `target`, so `[...set]` fails (use `Array.from`) — relevant to all FE agents.

## 5. REQUESTED_CHANGES_FOR_OTHERS
- Agent 07: `/agents` page must mount `<LiveWorkflowGraph selectedCamera onSelectCamera/>` and `<FlowTrace selectedCamera/>` (both default exports) inside the `#flow` section; neither is routed anywhere yet.
- Agent 07: `argus-anim-pulse-packet` / `argus-anim-flow-dash` should not set `transform` on the packet circle (I rely on SMIL `animateMotion` for travel); `argus-scroll` is used on the trace list.

## 6. Stubs used locally (in `workspace/.stubs_not_returned`, excluded from zip)
`dashboard/src/lib/types.ts` (contract flow types appended), `lib/avatars.ts`, `components/agents/AvatarImage.tsx`, `components/agents/ui/ThoughtBubble.tsx`, `hooks/index.ts` (in-memory dev store).

## 7. Known gaps / risks
- No visual/browser check; SVG text sizing (labels clipped at 21 chars) may need tuning against real avatars.
- Camera rows are capped at 8. Shared Specialists node aggregates all cameras.
- 2 Hz internal clock re-renders the graph (for the 60 s window and packet expiry); event-driven renders are bounded by the data layer's ≤10/s batching.
- Real-data dependency: no events → empty graph/trace (by design, no mock data).
