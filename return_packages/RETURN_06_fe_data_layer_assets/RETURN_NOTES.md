# RETURN NOTES — Agent 06 · Frontend Data Layer, Hooks & Avatar Assets

## 1. Summary of what I built
- Appended the contract types verbatim to `types.ts`; `CameraStatus` now `extends CameraFlowStatus`, `SystemSnapshot.pool` is intersected with `Pick<PoolStatus,"effective_max_loaded"|"slots"|"recent_transitions">` (additive only).
- `lib/flowStore.ts`: framework-free store (`subscribe/getSnapshot`), pure exported reducers (`applyEvent(s)`, `derivePoolView`, `deriveCameraViews`, `latestThinking`), ring 500, seq de-dup, out-of-order insert, backend-restart detection, publishes <= 10/s (100 ms timer), transport (`/api/agent-flow?limit=300` hydrate, `WS /ws/agent-flow` with 1 s→10 s backoff and re-hydrate on reconnect, `/api/models` with retry).
- `lib/avatars.ts`, `components/agents/AvatarImage.tsx`, six hooks + `index.ts`, 46 assets + README in `public/avatars/`, `_dev_fixtures/flow_events.ts` (not imported anywhere).
- `EventStreamContext.tsx`: starts/stops the flow store and forwards the existing `/ws/system` snapshot into it. Context value shape unchanged.

## 2. Files
### New
- dashboard/src/lib/avatars.ts, dashboard/src/lib/flowStore.ts
- dashboard/src/hooks/{useAgentFlow,useFlowEvents,useCameraAgents,usePoolView,useModelCatalog,useLatestThinking,useFlowSnapshot,index}.ts
- dashboard/src/components/agents/AvatarImage.tsx
- dashboard/src/_dev_fixtures/flow_events.ts
- dashboard/public/avatars/** (46 assets, asset_manifest.json, README.md)
### Modified
- dashboard/src/lib/types.ts, dashboard/src/context/EventStreamContext.tsx

## 3. How to test / verify
- `cd dashboard && npm ci && npx tsc --noEmit && npm run build` → zero errors; routes `/ /events /investigate /system` build as before; no package.json change.
- Throwaway reducer script (`npx tsx`, not shipped) over the fixtures: 28 checks, output ended `ALL PASSED`. Covered: reversed/overlapping ingest de-dup, 500 cap (keeps newest), restart reset, invalid event ignored, pending spawn / evicting lifecycle (1500 ms linger, 15 s expiry, evicted-before-evicting reorder), `loaded_keys` slot fallback and cap to maxLoaded, flow-vs-snapshot thinking precedence both ways, counts/active models/key index merge, thinking strings (`Pistol 0.82 · 41 ms`, `2 persons · 0 vehicles`), 20 s idle, `getModelAvatar` unknown/undefined safe, `parsePoolKey`.
- NOT verified: live behaviour against a running backend (no backend in this sandbox) and browser console; verified with fixtures only.

## 4. Contract adherence
- Deviations from CONTRACT: `CameraAgentView`/`PoolView` are declared in `lib/flowStore.ts` (to avoid a hooks↔store import cycle) and re-exported from `hooks/index.ts`, so `import { PoolView } from "@/hooks"` works. Added helper hook file `hooks/useFlowSnapshot.ts` (internal).
- CONTRACT_FEEDBACK:
  - `SystemSnapshot.pool.loaded` is `Record<string,string[]>` in existing types but `string[]` in contract `PoolStatus.loaded`; I typed `derivePoolView` input loosely and only intersect the new keys.
  - Eviction/pending timing uses event `ts` (server clock) against client `Date.now()`; large clock skew can shorten/lengthen the 1500 ms / 15 s windows. Pool truth (slots) is unaffected.
  - `PoolView.connected` = flow WS state. `useLatestThinking` returns `text:null` with `kind:"idle"` after 20 s (the last `ts` is kept).
  - Idle detection depends on store heartbeat (1 Hz publish while any hook is subscribed).

## 5. REQUESTED_CHANGES_FOR_OTHERS
none

## 6. Stubs I used locally
none

## 7. Known gaps / follow-ups / risks
- Not exercised against a real backend / `MOCK=1`; the system snapshot reaches the store via React state (1 Hz) rather than directly from the socket.
- Event-only cameras appear in `useCameraAgents()` only while `/ws/system` has no cameras.
- Lucide fallback icon names are mapped through a fixed table in `AvatarImage.tsx`; unknown names fall back to `Bot`.
