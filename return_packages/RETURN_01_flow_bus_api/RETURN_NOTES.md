# RETURN NOTES — Agent 01 · Flow Bus & Backend API

## 1. Summary of what I built
- `AgentFlowHub` (ring 500, transitions 100, per-subscriber bounded queue 1000 with drop-oldest). `emit()` is thread-safe, non-blocking, never raises; stamps `id`/`seq`/`ts`, drops `None`, truncates `thinking` to 600 chars (with `…`), derives `PoolTransition`s. Off-loop emits use `call_soon_threadsafe`; on-loop emits put directly. Before `bind_loop()` events go only to the ring.
- Routes: `WS /ws/agent-flow`, `GET /api/agent-flow`, `GET /api/pool`, `GET /api/models`.
- `ArgusRuntime`: one hub; `bind_loop` in `start()` (before the `auto_start_cameras` early return); `hub.emit` passed to `AgentPool(on_event=)`, `CameraWorker(flow_emit=)`, `LiveSearchEngine(flow_emit=)` through guarded `_with_flow()` (only if `inspect.signature` accepts the kwarg).
- `system_snapshot()`: all legacy keys kept; `pool` additionally carries every extra key from `AgentPool.status()` (`slots`, `recent_transitions`, ...) plus `effective_max_loaded`; `cameras[]` is `status_dict()` passed through untouched.
- Background tasks in `ArgusRuntime` (started in `start()`, cancelled in `stop()`): 1 Hz `pool_resized` emitter (only on change) and an EventBus→flow `event_emitted` bridge (subscribes via the public `EventBus.subscribe()`; `event_bus.py` untouched).
- `model_catalog.py`: 18 `ModelCatalogEntry` dicts, `split_pool_key()`, lazy `IDENTITY_ONLY_MODELS` import with literal fallback.

## 2. Files
### New
- `argus/agent_flow.py`, `argus/model_catalog.py`, `tests/unit/test_agent_flow_api.py` (9 tests)
### Modified
- `argus/api_server.py` (`app.py` not needed — unchanged)

## 3. How to test / verify
```
cd workspace/live-vlm-webui
MOCK=1 PYTHONPATH=src python -m pytest tests/unit/test_agent_flow_api.py -q      # 9 passed
MOCK=1 PYTHONPATH=src python -m pytest tests/unit -q \
  --deselect tests/unit/test_step3_api_server.py::test_step3_api_cameras_system_snapshot_and_mjpeg
# -> 25 passed, 1 skipped, 4 failed (all 4 fail identically on the UNMODIFIED baseline, see §7)
```
Sample usage:
```
curl 'http://localhost:8000/api/agent-flow?limit=50&camera=cam1&stage=pool'   # {events, transitions, count}
curl http://localhost:8000/api/pool       # AgentPool.status() + effective_max_loaded
curl http://localhost:8000/api/models     # 18 ModelCatalogEntry
websocat ws://localhost:8000/ws/agent-flow
python -c "import asyncio,websockets,json
async def m():
    async with websockets.connect('ws://localhost:8000/ws/agent-flow') as w:
        while True: print(json.loads(await w.recv()))
asyncio.run(m())"
```

## 4. Contract adherence
- Deviations from CONTRACT: one, minor — **server ping**. Starlette's `WebSocket` has no protocol-level ping API, and an application-level ping frame would be mis-parsed by clients as an event (contract says "one event per frame"). I rely on uvicorn's protocol ping and set `ws_ping_interval=20.0, ws_ping_timeout=20.0` explicitly in the `__main__` uvicorn.run. If the app is launched some other way (e.g. `start_demo.sh` calling uvicorn CLI) the uvicorn default is already 20 s.
- CONTRACT_FEEDBACK: (a) "server ping every 20 s" should say protocol-level ping (above). (b) `event_emitted.extra.label` is unspecified; I use the EventBus `type` (fallback `description`). (c) `event_emitted.model` is omitted when the EventBus model is `"system"`. (d) `PoolTransition.model` for `lru_evicted` = the victim (per the table, `model` is the victim there), `victim_*` is only copied if the emitter sent it. (e) `/api/models` returns a bare JSON array (as written).

## 5. REQUESTED_CHANGES_FOR_OTHERS
none.

## 6. Stubs I used locally
none (`.stubs_not_returned` not created). Other agents' kwargs are probed via `inspect.signature`, so the code works before/after they land; with the originals in this sandbox the kwargs are simply not passed.

## 7. Known gaps / follow-ups / risks
- **Not verifiable here:** `test_step3_api_server.py::test_step3_api_cameras_system_snapshot_and_mjpeg` hangs in this sandbox on the *unmodified* baseline too (the `client.stream(... stream.mjpg)` infinite response blocks with the newer httpx/starlette TestClient installed here). I deselected it. Its non-stream parts (cameras, system) are covered by my `/api/system` legacy-key test. Please re-run it in the real env.
- 4 other pre-existing failures, identical on baseline, environment-related: `test_step2…8gb_ram_safety` (needs real YOLO/ultralytics), `test_step5…` ×2 and `test_step7…` (missing `demo_data/suspect_ref.jpg` / `Argus/person-reid-search/target_person.jpg`).
- Sandbox needed `pip install fastapi httpx aiohttp aiohttp-cors aiortc av openai redis nvidia-ml-py websockets pytest-asyncio` to run tests (test env only; no project dependency added).
- Verified `event_emitted`, `pool_resized`, `/ws/agent-flow` cross-thread delivery and unsubscribe-in-finally. Not verified against the real Agents 02/04/05 code (not visible); events from them will appear automatically once they accept the kwargs.
- `pool_resized` seeds its baseline at `start()`; the 1 Hz check runs in a worker thread (`asyncio.to_thread`) because `get_memory_info()` hits psutil.
