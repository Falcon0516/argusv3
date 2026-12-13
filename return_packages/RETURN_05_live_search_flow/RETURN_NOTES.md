# RETURN NOTES — Agent 05 · Live Search Reasoning Emission

## 1. Summary of what I built (3-8 lines)
`LiveSearchEngine` now takes a keyword-only, last-position `flow_emit: FlowEmit | None = None` and emits the investigator's reasoning as `stage="live_search"` / `agent_id="live-search-investigator"` flow events (`search_started`, `search_parsed`, `search_check`, `search_confirm_start`, `search_confirm_result`, `search_match`, `search_stopped`); every event carries `extra.investigation_id`.
Emission is read-only instrumentation: one `_flow()` helper (no-op on `None`, swallows every exception, truncates `thinking` to 600 chars with `…`, omits `None` fields) plus a throttled/deduped `_flow_check()` for `search_check`. `VLMCallResult.thinking` is read with `getattr(r, "thinking", "")`, so the code works with or without Agent 03.
Status is additive: `active_summary()` and the active branch of `get_investigation_details()` gain `last_thinking` and `last_step` (strings); `active_summary()` also gains `candidate_cameras` (list, see item 3 below). Public method signatures, result schemas, evidence-JPEG behaviour, cooldowns and timeline logic are unchanged.

## 2. Files
### New
- `live-vlm-webui/tests/unit/test_live_search_flow.py` (18 tests)
### Modified
- `live-vlm-webui/src/live_vlm_webui/argus/live_search.py` (1156 -> 1533 lines; only 4 original lines were rewritten, the rest is additive)
(Both are inside `tools/ownership.json`.)

### Emit sites (all in `live_search.py`)
| Event | Where | Notes |
|---|---|---|
| `search_started` | `start_investigation()` right after the id is created, before the 4C call | `description` + `extra.query_text`, `extra.reference_image_count` |
| `search_parsed` | `start_investigation()` after the 4C parse and reference-image preparation | `thinking` = `getattr(res,"thinking","")`; `extra.target` (kind of first target), `extra.attrs` (color/type/clothing/plate/extra), `extra.parse_source` (`4C`/`heuristic`/`reference_photo`), `reason` on heuristic fallback, `latency_ms`, `key_index` |
| `search_check` / `hsv_prefilter` | `_check_vehicle_or_object()` (fail per rejected candidate, pass for the survivor) and the text-only branch of `_check_person_target()` | `confidence` = colour ratio |
| `search_check` / `face` | `_check_person_target()` after `_match_face_in_frame()` (real path); mock-timeline pass in the mock branch | `confidence` = best cosine (omitted when no face was seen) |
| `search_check` / `reid` | `_check_person_target()` after the 96-d signature comparison; mock-timeline pass in the mock branch | `extra.threshold` |
| `search_check` / `alpr` | `_check_plates()` after `SharedModelHub.run_alpr` (real) / mock plate branch | `extra.plates_found` |
| `search_check` / `plate_ocr` | `_check_plates()` per OCR'd plate vs target (real) / mock plate branch | `extra.distance` (the OCR text of non-target plates is deliberately NOT emitted) |
| `search_confirm_start` | immediately before `vlm.verify_crop()` in the vehicle/object path and the text-only person path | `description` = target description |
| `search_confirm_result` | right after `verify_crop()` returns (also for VLM errors: `confirmed=false`, `reason="VLM error: ..."`) | `confirmed` = match and confidence >= 0.50 (the exact existing accept rule); `thinking` from `VLMCallResult.thinking`; `vlm_model`, `latency_ms`, `key_index`. Skipped if the investigation already ended. |
| `search_match` | `_emit_confirmed_match()`, after the identity sighting is persisted and `match_count` incremented, before the EventBus publish | `confirmed=true`, `confidence`, `thinking` = VLM thinking, else the match description (see gaps) |
| `search_stopped` | `stop_investigation()` (active branch) | `reason="user-stop"`, `extra.match_count`, `extra.superseded=true` when a new investigation replaced it |

## 3. How to test / verify (exact commands and observed output)
```
cd workspace/live-vlm-webui
MOCK=1 PYTHONPATH=src python -m pytest tests/unit -q
-> 38 passed, 1 skipped, 1 failed
```
- The 1 failure is `test_step2_camera_worker.py::test_real_edge_yolo_and_pool_8gb_ram_safety`: needs the real `ultralytics` package + YOLO weights (`ModuleNotFoundError: ultralytics`). It failed identically in my baseline run **before** I changed anything, and it does not touch `live_search.py`. It must be run in the real repo environment.
- New tests only: `MOCK=1 PYTHONPATH=src python -m pytest tests/unit/test_live_search_flow.py -q` -> `18 passed` (run 3x in a row, no flakes).
- `test_step5_live_search.py` and `test_step7_dry_run_checklist.py` pass unchanged (they needed local stub photos, see section 6).

What the new tests assert: constructor kwarg is last + keyword-only; vehicle BOLO order `search_started -> search_parsed -> search_check -> search_confirm_start -> search_confirm_result -> search_match -> search_stopped`; `investigation_id` + `agent_id` + `stage` on every event and no `None` fields; `thinking` <= 600 with `…`; throttle (<= 2 checks in any rolling second; failures never starve a passing check); failed-check dedupe (per candidate, not per frame); VLM-error and low-confidence confirmations; text-only person BOLO and ALPR plate paths; **`flow_emit=None` parity** (same published events / match counts / return shapes) and **raising-callback safety** (identical results); additive status keys; `has_candidate` recording; replaced-investigation stop; end-to-end MOCK=1 runtimes for the vehicle BOLO (cam2+cam4) and the 3-camera suspect BOLO (cam1 -> cam3 -> cam5).

### Sample event stream — 3-camera suspect test (captured from the MOCK=1 runtime, ids shortened, `ts/id/seq` are added by the hub so they're absent here)
```
{"stage": "live_search", "action": "search_started", "agent_id": "live-search-investigator", "description": "suspect in blue jacket near entrance", "extra": {"investigation_id": "e8311da7…", "query_text": "suspect in blue jacket near entrance", "reference_image_count": 1}}
{"stage": "live_search", "action": "search_parsed", "agent_id": "live-search-investigator", "description": "blue person", "latency_ms": 128.5, "key_index": 18, "extra": {"investigation_id": "e8311da7…", "target": "person", "attrs": {"color": "blue", "type": "person", "clothing": "suspect in blue jacket near entrance", "extra": "suspect in blue jacket near entrance"}, "target_count": 1, "needs_face_match": true, "parse_source": "4C", "face_embeddings": 0, "reid_signatures": 1}}
{"stage": "live_search", "action": "search_check", "agent_id": "live-search-investigator", "camera_id": "cam1", "confidence": 0.5485, "extra": {"investigation_id": "e8311da7…", "check": "reid", "passed": false, "threshold": 0.74}}
{"stage": "live_search", "action": "search_check", "agent_id": "live-search-investigator", "camera_id": "cam1", "confidence": 0.83, "extra": {"investigation_id": "e8311da7…", "check": "reid", "passed": true, "mock": true, "mode": "Body ReID + clothing profile"}}
{"stage": "live_search", "action": "search_match", "agent_id": "live-search-investigator", "camera_id": "cam1", "thinking": "Suspect sighted on cam1 via Body ReID + clothing profile (score 0.83).", "confidence": 0.83, "confirmed": true, "description": "Suspect sighted on cam1 via Body ReID + clothing profile (score 0.83).", "extra": {"investigation_id": "e8311da7…", "kind": "identity_sighting", "type": "person:suspect", "model": "person-reid-search", "match_count": 1}}
{"stage": "live_search", "action": "search_check", "agent_id": "live-search-investigator", "camera_id": "cam3", "confidence": 0.83, "extra": {"investigation_id": "e8311da7…", "check": "reid", "passed": true, "mock": true, "mode": "Body ReID + clothing profile"}}
{"stage": "live_search", "action": "search_match", "agent_id": "live-search-investigator", "camera_id": "cam3", "thinking": "Suspect sighted on cam3 via Body ReID + clothing profile (score 0.83).", "confidence": 0.83, "confirmed": true, "description": "Suspect sighted on cam3 via Body ReID + clothing profile (score 0.83).", "extra": {"investigation_id": "e8311da7…", "kind": "identity_sighting", "type": "person:suspect", "model": "person-reid-search", "match_count": 2}}
{"stage": "live_search", "action": "search_check", "agent_id": "live-search-investigator", "camera_id": "cam5", "confidence": 0.83, "extra": {"investigation_id": "e8311da7…", "check": "reid", "passed": true, "mock": true, "mode": "Body ReID + clothing profile"}}
{"stage": "live_search", "action": "search_match", "agent_id": "live-search-investigator", "camera_id": "cam5", "thinking": "Suspect sighted on cam5 via Body ReID + clothing profile (score 0.83).", "confidence": 0.83, "confirmed": true, "description": "Suspect sighted on cam5 via Body ReID + clothing profile (score 0.83).", "extra": {"investigation_id": "e8311da7…", "kind": "identity_sighting", "type": "person:suspect", "model": "person-reid-search", "match_count": 3}}
{"stage": "live_search", "action": "search_stopped", "agent_id": "live-search-investigator", "reason": "user-stop", "extra": {"investigation_id": "e8311da7…", "match_count": 3}}
```
Note the first `reid passed=false` on cam1 is a *real* signature comparison on a frame before the MOCK=1 timeline delay (0.2 s) elapses; the following `passed=true` events come from the existing mock timeline branch and are tagged `extra.mock=true`.

### Sample event stream — vehicle BOLO ("red sedan", cam2 + cam4)
```
{"stage": "live_search", "action": "search_started", "agent_id": "live-search-investigator", "description": "red sedan", "extra": {"investigation_id": "8360deee…", "query_text": "red sedan", "reference_image_count": 0}}
{"stage": "live_search", "action": "search_parsed", "agent_id": "live-search-investigator", "description": "red sedan", "latency_ms": 181.8, "key_index": 18, "extra": {"investigation_id": "8360deee…", "target": "vehicle", "attrs": {"color": "red", "type": "sedan", "extra": "red sedan"}, "target_count": 1, "needs_face_match": false, "parse_source": "4C", "face_embeddings": 0, "reid_signatures": 0}}
{"stage": "live_search", "action": "search_check", "agent_id": "live-search-investigator", "camera_id": "cam2", "confidence": 0.8321, "extra": {"investigation_id": "8360deee…", "check": "hsv_prefilter", "passed": true, "color": "red", "label": "car"}}
{"stage": "live_search", "action": "search_confirm_start", "agent_id": "live-search-investigator", "camera_id": "cam2", "description": "red sedan red sedan", "extra": {"investigation_id": "8360deee…", "target": "vehicle", "hsv_ratio": 0.8321}}
{"stage": "live_search", "action": "search_check", "agent_id": "live-search-investigator", "camera_id": "cam4", "confidence": 0.8372, "extra": {"investigation_id": "8360deee…", "check": "hsv_prefilter", "passed": true, "color": "red", "label": "car"}}
{"stage": "live_search", "action": "search_confirm_start", "agent_id": "live-search-investigator", "camera_id": "cam4", "description": "red sedan red sedan", "extra": {"investigation_id": "8360deee…", "target": "vehicle", "hsv_ratio": 0.8372}}
{"stage": "live_search", "action": "search_confirm_result", "agent_id": "live-search-investigator", "camera_id": "cam2", "confirmed": true, "confidence": 0.89, "reason": "Color profile and vehicle/subject silhouette closely match the BOLO target.", "latency_ms": 152.9, "key_index": 9, "vlm_model": "qwen/qwen3.8-27b", "extra": {"investigation_id": "8360deee…"}}
{"stage": "live_search", "action": "search_match", "agent_id": "live-search-investigator", "camera_id": "cam2", "thinking": "Color profile and vehicle/subject silhouette closely match the BOLO target.", "confidence": 0.92, "confirmed": true, "description": "Color profile and vehicle/subject silhouette closely match the BOLO target.", "extra": {"investigation_id": "8360deee…", "kind": "search_match", "type": "red_sedan", "model": "live-search-vlm", "match_count": 1}}
{"stage": "live_search", "action": "search_confirm_result", "agent_id": "live-search-investigator", "camera_id": "cam4", "confirmed": true, "confidence": 0.89, "reason": "Color profile and vehicle/subject silhouette closely match the BOLO target.", "latency_ms": 194.9, "key_index": 11, "vlm_model": "qwen/qwen3.8-27b", "extra": {"investigation_id": "8360deee…"}}
{"stage": "live_search", "action": "search_match", "agent_id": "live-search-investigator", "camera_id": "cam4", "thinking": "Color profile and vehicle/subject silhouette closely match the BOLO target.", "confidence": 0.92, "confirmed": true, "description": "Color profile and vehicle/subject silhouette closely match the BOLO target.", "extra": {"investigation_id": "8360deee…", "kind": "search_match", "type": "red_sedan", "model": "live-search-vlm", "match_count": 2}}
{"stage": "live_search", "action": "search_stopped", "agent_id": "live-search-investigator", "reason": "user-stop", "extra": {"investigation_id": "8360deee…", "match_count": 2}}
```
(The two cameras run concurrently, so events from cam2 and cam4 interleave; per-camera order is always start -> result -> match. `search_confirm_result` has no `thinking` here only because Agent 03's `VLMCallResult.thinking` is not in this sandbox.)

## 4. Contract adherence
- Deviations from CONTRACT (if none, write "none"):
  1. **`search_started` does not carry the parsed target type** — it is emitted *before* the 4C call (so the UI shows the search immediately instead of after the LLM latency). It carries `description` (the BOLO text) and `extra.query_text` / `extra.reference_image_count`; the parsed target type is on `search_parsed` (`extra.target`, `extra.attrs`).
  2. **`search_stopped.reason` only ever emits `user-stop`.** The engine has no timeout and no "completed" concept today, and I did not invent behaviour. A replacement investigation is reported as `user-stop` + `extra.superseded=true`. Shutdown via `close()` emits nothing.
  3. **Item 3 (candidate cameras) is not a new event.** The contract vocabulary is closed, so `has_candidate()` (called synchronously by `CameraWorker`) stays pure and emits nothing; instead it remembers the camera and `active_summary()["candidate_cameras"]` lists cameras that were search candidates in the last 10 s. All per-camera `live_search` events carry `camera_id`, and Agent 04's `gate_triggered` with `trigger="search_candidate"` is the canonical "camera became a candidate" signal.
  4. Face/ReID reference-photo matches (real and mock) have **no** `search_confirm_*` events because that path never calls the VLM — I only emit what actually runs.
  5. In the mock timeline branches, `search_check` carries `extra.mock=true` (honest labelling of simulated passes).
- CONTRACT_FEEDBACK (ambiguities, things the contract should say):
  - "≤ 2/s per investigation" is implemented as a **rolling 1 s window with at most 2 checks**. A failed check is only emitted when the window is empty, so failures can never take the second slot and starve the passing check that precedes a confirmation/match (my first fixed-0.5 s-gap version did exactly that in the 3-camera flow).
  - "One event per candidate per check, not per frame": YOLO boxes have no persistent id here, so I dedupe *failed* checks per (check, camera, target index) for 5 s; passed checks are naturally limited by the existing per-camera cooldowns.
  - Suggest adding `candidate` as an action (or `extra.check="candidate"`) if Agent 10 needs an explicit "camera is a search candidate" event from the engine rather than relying on Agent 04's gate event.
  - The contract does not say what `search_match.thinking` is when no VLM ran (face / ReID / ALPR). I use the human-readable match description (it contains the real score/threshold/edit distance).

## 5. REQUESTED_CHANGES_FOR_OTHERS
- **Agent 01 (`argus/api_server.py`)**: construct the engine with the hub, guarded: `LiveSearchEngine(vlm=..., event_bus=..., mock=..., **_kw_if_supported(LiveSearchEngine, "flow_emit", hub.emit))`. The stock call (no `flow_emit`) keeps working unchanged. Optionally pass `active_summary()` through untouched — it now contains `last_thinking`, `last_step`, `candidate_cameras` (additive).
- **Agent 03 (`vlm/key_router.py`)**: nothing required — `thinking` is read via `getattr`, and `parse_police_query()` / `verify_crop()` results will populate `search_parsed.thinking`, `search_confirm_result.thinking` and `search_match.thinking` automatically once `VLMCallResult.thinking` exists.
- **Agent 10 (frontend)**: `extra.investigation_id` is on every event; `search_check` events have `extra.check` in `hsv_prefilter|face|reid|alpr|plate_ocr` and `extra.passed`; `search_confirm_*`/`search_match` events carry `camera_id`; poll/consume `last_step` values: `started|parsed|<check>:pass|<check>:fail|confirming|confirmed|rejected|matched|stopped`.

## 6. Stubs I used locally (listed in workspace/.stubs_not_returned)
- `workspace/Argus/person-reid-search/target_person.jpg` and `workspace/demo_data/suspect_ref.jpg`: synthetic images (grey background, blue-jacket figure) because the real photos are not in the handoff zip. The existing step-5/7 tests need them to exist. My new tests generate their own image in memory and need no asset.
- Python packages installed only in the sandbox to run the suite (pytest, pytest-asyncio, fastapi, httpx, opencv-python-headless, aiortc, etc.). **No** dependency was added to the repo.

## 7. Known gaps / follow-ups / risks
- Not run here: `test_real_edge_yolo_and_pool_8gb_ram_safety` (needs ultralytics + weights). The real InsightFace face-match path (`_match_face_in_frame` with real embeddings) and the real ALPR path were exercised only with fakes (`SharedModelHub.run_alpr` monkeypatched; face path code-reviewed + the added optional `stats` dict argument is passed positionally as a 4th arg to the executor call). Please run the full suite in the real repo.
- `_match_face_in_frame` gained an optional 4th parameter `stats: dict | None = None` (private method, backward-compatible) so a *failed* face check can report the best cosine and faces-detected count.
- `search_match.thinking` falls back to the match description when no VLM thinking exists (Agent 03 not integrated / non-VLM paths).
- No `timeout`/`completed` stop reasons exist because the engine has none; `close()` while an investigation is active does not emit `search_stopped`.
- Passive `LOG_ALL_PLATES=1` logging (no investigation) emits nothing, because every live_search event must carry an `investigation_id`.
- `last_step` / `last_thinking` update even when `flow_emit is None` (they are plain status, additive to the REST payload of `/api/investigations/{id}` while active and to `active_summary()`).
