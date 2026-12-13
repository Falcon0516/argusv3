# RETURN NOTES — Agent 02 · AgentPool Lifecycle Events & LRU Slot View

## 1. Summary of what I built
- `AgentPool` now takes keyword-only, last-parameter `on_event: FlowEmit | None = None` and emits real `stage="pool"` lifecycle events through a tiny `_emit()` (None-check + swallow-all-exceptions; `None` fields are omitted).
- Events are **collected while the pool lock is held and emitted only after it is released** (`_flush`), so a subscriber can never deadlock or slow the critical section.
- `status()` keeps every old key and adds `loaded_count`, `slots` (LRU→MRU, shape = TS `PoolSlotEntry`) and `recent_transitions` (`deque(maxlen=30)`, newest last, shape = TS `PoolTransition`).
- In-flight spawns are tracked in a separate `_loading` dict; the agent factory now runs **outside** the pool lock, so a `state="loading"` slot is visible (and `status()` does not block) while an agent is being constructed. Loading reservations count toward `max_loaded`, so the limit can never be exceeded; two cameras requesting the same shared model during construction wait for one spawn.
- Eviction behaviour is unchanged (same victim choice: first unpinned+ready entry in LRU order; same synchronous unload under the lock).

**Pool key format:** `"<model>"` for stateless/shared models, `"<model>@<camera_id>"` for stateful models (`AgentPool.key`, unchanged). `model` in events/slots is always the registry model name (`spec.name`, never contains `@cam…`); `camera_id` in slots/victim events is parsed from the key (so `None`/omitted for shared models), while `spawn_*`/`reuse`/`pinned`/`unpinned` use the requesting camera.

**Which method emits what**
| method | events |
|---|---|
| `acquire` (new spawn) | `spawn_start` → (`lru_evicting` → `lru_evicted`)* → `spawn_complete` (`latency_ms`, `pool_snapshot`) → `pinned`; on failure `spawn_failed` |
| `acquire` (all slots pinned) | `spawn_start` → `spawn_failed` (`reason="all slots pinned"`, throttled ≤1/s per key; a fully-throttled attempt emits nothing) |
| `acquire` (existing entry) | `reuse` (≤1/s per key), `pinned` only if this camera was not already pinned |
| `release` | `unpinned` (only if the camera really held a lease; `extra.lease_s`) |
| `reap_idle` | `idle_reaped` per victim (`reason="idle > <ttl>s"`, `pool_snapshot`) |
| `touch` | none (increments `infer_count`) |
| `_make_room` | `lru_evicting` / `lru_evicted` (collected into the caller's list) |
| `shutdown` | none |

## 2. Files
### New
- `live-vlm-webui/tests/unit/test_pool_events.py` (19 tests)
### Modified
- `live-vlm-webui/src/live_vlm_webui/argus/pool.py`

## 3. How to test / verify
```
cd workspace/live-vlm-webui && MOCK=1 PYTHONPATH=src python -m pytest tests/unit -q
```
Observed: `4 failed, 36 passed, 1 skipped`. The 4 failures are **pre-existing and identical with the original pool.py** (verified by swapping the original file in): they need assets not present in the handoff — `Argus/…` model weights / `person-reid-search/target_person.jpg` and `demo_data/suspect_ref.jpg`:
`test_step2_camera_worker.py::test_real_edge_yolo_and_pool_8gb_ram_safety`, `test_step5_live_search.py::test_step5_hsv_prefilter_fuzzy_plate_and_reid_primitives`, `…::test_step5_end_to_end_red_car_and_3cam_suspect_timeline`, `test_step7_dry_run_checklist.py::test_step7_full_pre_demo_checklist_and_http_ip_cam`.
`ultralytics`/`torch` were not installed; everything else ran (incl. the 6-camera `CameraWorker` MOCK test, which exercises the pool). New tests: `python -m pytest tests/unit/test_pool_events.py -q` → 19 passed.

## 4. Contract adherence
- Deviations from CONTRACT: none of substance. Notes:
  - `spawn_start` is also emitted before an "all slots pinned" `spawn_failed` (so the UI's `pendingSpawns` is cleared by the failure); both are throttled together.
  - `lru_*` events carry extra `pool_snapshot` (as specified) and `camera_id`; I did not add any other keys.
- CONTRACT_FEEDBACK:
  1. `PoolSlotState="evicting"` can never be observed: unload still runs synchronously under the pool lock (kept so eviction/slot accounting is unchanged), so no `status()` call can see a half-evicted slot. The frontend should rely on `lru_evicting`/`lru_evicted` events (as `PoolView.evicting` already does). Making it observable would require moving unload out of the lock and reserving the slot until it finishes — a behaviour change I did not make.
  2. For shared (stateless) models `camera_id` is not part of the key, so slot `camera_id` is `null`; contract §2.2 lists `camera_id` as required for spawn events — I use the requesting camera there.
  3. §2.2 gives `pinned/unpinned` no throttle; `acquire` is called per frame by CameraWorker, so I emit `pinned` only on a real pin-state change (new camera in `pins`).
  4. `PoolTransition.kind` has `"spawn"` but the event is `spawn_complete`; the hub (Agent 01) maps this — pool's own `recent_transitions` already use `kind="spawn"`.

## 5. REQUESTED_CHANGES_FOR_OTHERS
- Agent 01: pass `on_event=hub.emit` when constructing `AgentPool` (guarded by `inspect.signature`). `status()` is now slightly heavier (builds `slots`); `CameraWorker._acquire_infer_release` calls it per specialist inference — fine at ≤3 slots.
- Agent 04: none required. `acquire_wait`/`lease_yielded` remain yours.

## 6. Stubs I used locally (listed in workspace/.stubs_not_returned)
None needed; tests use in-file fake registry/agents.

## 7. Known gaps / follow-ups / risks
- `evicting` slot state not observable (see feedback 1).
- Factory construction now happens outside the lock; a factory exception still propagates out of `acquire` exactly as before (plus a `spawn_failed` event). A concurrent waiter on the same key then retries its own spawn.
- `max_loaded`/`loaded_count` refer to constructed entries; in-flight reservations appear in `slots` only.
- ultralytics-dependent tests not run (deps/assets missing).
