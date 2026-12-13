# RETURN NOTES — Agent 04 · CameraWorker Flow Emission & Status

## 1. Summary of what I built
`CameraWorker` now narrates its own pipeline through an optional, keyword-only, last constructor
parameter `flow_emit: FlowEmit | None = None` and exposes the `CameraFlowStatus` keys in `status_dict()`.
- A single `_flow(stage, action, **fields)` helper: no-op when `flow_emit is None`; auto-adds `camera_id`;
  drops `None` fields; truncates `thinking` to 600 chars (`…`); per-key throttle (`edge_result` 1/s per
  camera; `infer_result` / `infer_error` / `acquire_wait` 1/s per (camera, model)); swallows every exception.
- All 12 events owned by Agent 04 in CONTRACT §2.2 are emitted at their real transition points.
- `_should_trigger_stage1()` keeps its boolean contract; the firing reason is left in `self._gate_pending`
  and the caller (`_run_edge_and_gating`) emits `gate_triggered` and stores `last_gate_trigger`.
- `status_dict()` keeps all 10 old keys and adds `pipeline_stage`, `last_gate_trigger`, `stage1_thinking`,
  `stage2_thinking`, `last_vlm_key_index`, `last_vlm_latency_ms`, `agent_states`.
- No change to triggers, routing, thresholds, costs, pool calls or event-bus publishing.

## 2. Files
### New
- `live-vlm-webui/tests/unit/test_camera_worker_flow.py` (28 tests, all on fakes; no weights needed)
### Modified
- `live-vlm-webui/src/live_vlm_webui/argus/camera_worker.py`
(Both are inside `tools/ownership.json`; `package_return.py` enforces it.)

### Emit sites (function -> stage / action)
| Function | stage | action | Notes |
|---|---|---|---|
| `_run_edge_and_gating` (after `edge_layer.analyze`) | `edge_yolo` | `edge_result` | `counts{person,vehicle}`, `latency_ms`, `agent_id="edge-yolo"`; 1/s per camera |
| `_run_edge_and_gating` (when `_should_trigger_stage1` is True) | `stage1_gate` | `gate_triggered` | `trigger` ∈ heartbeat/count_delta/scene_change/search_candidate + human `reason`; unthrottled |
| `_run_stage1_inner` (before VLM call) | `stage1_vlm` | `router_start` | `agent_id="stage1-router"` |
| `_run_stage1_inner` (`res.ok` False, or `route_scene` raised) | `stage1_vlm` | `router_failed` | `reason`; exception is re-raised (behaviour unchanged) |
| `_run_stage1_inner` (after `merge_active`) | `stage1_vlm` | `router_decision` | `thinking` via `getattr(res,"thinking","")`, `description`, `picks`, `active_models` (post-hysteresis), `misses`, `key_index`, `latency_ms`, `vlm_model` |
| `_run_stage1_inner` (right after decision) | `hysteresis` | `merge_active` | only when the active **set** changed; `extra.added/removed` |
| `_acquire_infer_release` (pool full of pinned agents; sets `_slot_wait_ts`) | `pool` | `acquire_wait` | 1/s per (camera, model) |
| `_yield_expired_pins_if_needed` (after `pool.release`) | `pool` | `lease_yielded` | `model`, `pool_key`, `reason` |
| `_acquire_infer_release` (after `agent.infer`) | `specialist` | `infer_result` | top-5 `{label, confidence}`, `latency_ms`; 1/s per (camera, model) |
| `_acquire_infer_release` (infer raised, or `pool.acquire` returned None) | `specialist` | `infer_error` | `reason`; 1/s per (camera, model) |
| `_execute_stage2_verify` (before `verify_crop`) | `stage2_vlm` | `verify_start` | `agent_id="stage2-verifier"`, `model`, `key_index` (see feedback #1) |
| `_execute_stage2_verify` (after `verify_crop` ok) | `stage2_vlm` | `verify_result` | `confirmed`, `confidence`, `thinking`, `reason`, `key_index`, `latency_ms` |
Not emitted (owned by Agent 02): `spawn_*`, `reuse`, `pinned/unpinned`, `lru_*`, `idle_reaped`.

### `pipeline_stage` state machine
Flags set at real transitions, then `_update_stage()` derives the stage (priority top→bottom):

| Stage | Condition | Set / cleared at |
|---|---|---|
| `standby` | `not mock` and source is `mock://…` (unassigned slot) | constant for the slot |
| `stage1_routing` | `_stage1_running` | set at start of `_run_stage1`, cleared in its `finally` |
| `stage2_verifying` | `_verify_inflight` non-empty | `_schedule_stage2_verify` adds / `_execute_stage2_verify` `finally` discards |
| `running_specialists` | `_specialists_running` | set in `_run_fast_detectors` once a non-identity model will run; cleared in its `finally` |
| `observing` | none of the above (default; also the return state) | — |

### `agent_states[model].status`
`standby_for_bolo` (model in `IDENTITY_ONLY_MODELS` and active — skipped by `_run_fast_detectors`) >
`error` (last inference failed / pool gave no agent, within 10 s, cleared by next success) >
`loading` (executor is acquiring a key not yet in the pool) > `running` (inside `agent.infer`) >
`pinned` (in `_pinned_since`) > `idle`.
`pin_remaining_s` = `max(0, 5.0 − (now − pinned_at))`, `null` when not pinned.

## 3. How to test / verify
```
cd workspace/live-vlm-webui
MOCK=1 PYTHONPATH=src python -m pytest tests/unit/test_camera_worker_flow.py -q   # 28 passed (4 consecutive runs, no flakes)
MOCK=1 PYTHONPATH=src python -m pytest tests/unit -q                              # 45 passed, 1 skipped, 4 failed*
```
\* **The 4 failures are pre-existing and environmental, not caused by this change.** I ran the identical suite
against an untouched copy of the original `camera_worker.py`: same 4 failures, 17 passed, 1 skipped.
They are `test_step2…::test_real_edge_yolo_and_pool_8gb_ram_safety`, `test_step5…::{hsv_prefilter_fuzzy_plate_and_reid_primitives, end_to_end_red_car_and_3cam_suspect_timeline}`,
`test_step7…::full_pre_demo_checklist_and_http_ip_cam`. Causes I inspected: missing repo assets
`Argus/person-reid-search/target_person.jpg` and `demo_data/suspect_ref.jpg` (not part of the handoff zip); the
real-YOLO test additionally needs ultralytics weights. So the "entire suite green" gate cannot be met
in this sandbox; it should be green in the real repo where those assets exist. Existing 6-camera
`test_6_camera_workers_stage1_stage2_and_dedup` (real `AgentPool`, mock VLM, event bus) passes with my change.

What the new tests cover: gate→`router_start`→`router_decision` ordering with `thinking` populated; every gate
reason; `router_failed` (error result and raised exception); `merge_active` only on set change (incl. hysteresis
linger); `infer_result` top-5 + throttle (≤1/s, re-opens after 1 s) for all throttled actions; `infer_error` /
`acquire_wait` / `lease_yielded`; `verify_start`/`verify_result` + 600-char truncation; `pipeline_stage` observed
*during* Stage-1, specialist inference (executor thread) and Stage-2; `status_dict()` old+new keys, types, JSON
serialisable; identity-only → `standby_for_bolo` and never acquired/inferred; `flow_emit=None` vs set vs
always-raising emitter give identical worker state; a raising emitter does not kill the running worker loop;
a full running loop emits the whole vocabulary. I also mutation-checked the tests (always-emit `merge_active`,
no throttle, no truncation, no identity standby, un-swallowed exceptions): each mutation is caught.
Sandbox needed extra pip packages only to run the suite (aiortc, fastapi, uvicorn, pytest-asyncio, …); no
project dependency was added.

## 4. Contract adherence
- Deviations from CONTRACT: **none** in names, stages, actions or JSON shapes.
- CONTRACT_FEEDBACK:
  1. `verify_start` requires `key_index`, but the Groq key slot is only known after the call returns. I send the
     last known key index (from the most recent Stage-1/2 call) and omit the field when none is known yet.
  2. `router_start` has no `vlm_model` in the table (the example shows one); the model is unknown before the
     call, so it is omitted there and present on `router_decision`.
  3. When Stage-2 fails (`vlm_res.ok` False) there is no vocabulary entry, so no event is emitted; the UI should
     rely on `pipeline_stage` returning to `observing`. Suggest adding `verify_failed`.
  4. `infer_error` is also emitted when `pool.acquire()` returns `None` (spawn failure / backoff / pool full of
     pins) — the contract only says "inference failed". Agent 02's `spawn_failed` may duplicate the signal.
  5. `router_decision.active_models` is the post-hysteresis set and `router_decision` is emitted before
     `merge_active` (matches `event_examples.jsonl`). `thinking` is always present on `router_decision`
     (`""` if the VLM supplied none) because it is a required field.
  6. `verify_result.confidence` = the VLM's numeric `confidence` if it returned one, else the detector's.
  7. `infer_result` fires for every inference pass, with `detections: []` when nothing was found.

## 5. REQUESTED_CHANGES_FOR_OTHERS
- **Agent 01 (`argus/app.py` / `api_server.py`)**: wherever `CameraWorker(...)` is constructed, pass
  `flow_emit=hub.emit` through the guarded `_kw_if_supported(CameraWorker, "flow_emit", hub.emit)` helper.
  Pass-through of the new `status_dict()` keys in `/api/system` and `/ws/system` must be untouched.
- **Agent 03 (`vlm/key_router.py`)**: `VLMCallResult.thinking: str = ""` must be populated for both
  `route_scene` and `verify_crop` results; I read it only via `getattr(result, "thinking", "")`.
- **Agent 02 (`pool.py`)**: I rely on `AgentPool.status()["loaded"]` staying a `{pool_key: [pins]}` mapping and
  on `max_loaded`, plus `AgentPool.key(model, camera_id)`; please keep these shapes (additive keys only).

## 6. Stubs I used locally (listed in workspace/.stubs_not_returned)
None. `agent_flow.py` is not present in this sandbox, so `FlowEmit` is imported inside `try/except` with a
local `Callable[..., None]` fallback. Test doubles (fake VLM/pool/edge/agent) live only inside the new test file.

## 7. Known gaps / follow-ups / risks
- Not exercised against real models/weights or the real Groq key router (assets absent); covered with fakes
  and the existing mock-mode 6-camera test.
- `loading` status is inferred as "pool did not already hold this key when the worker asked for it"; for
  Agent 02's spawn timing, the pool-side `spawn_start/complete` events are the authoritative signal.
- `_pinned_since` is still mutated from both the asyncio and executor threads (existing code); `status_dict()`
  reads it via an atomic `list(dict.items())` snapshot rather than adding a lock to those pre-existing paths.
- Concurrent Stage-2 verifies on one camera collapse into a single `stage2_verifying` stage until all finish.
