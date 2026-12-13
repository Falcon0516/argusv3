"""Agent 01 tests: AgentFlowHub + /api/agent-flow, /api/pool, /api/models, /ws/agent-flow."""

from __future__ import annotations

import asyncio
import threading
import time
from pathlib import Path

from fastapi.testclient import TestClient

from live_vlm_webui.argus.agent_flow import AgentFlowHub
from live_vlm_webui.argus.api_server import ArgusRuntime, _with_flow, create_app
from live_vlm_webui.argus.model_catalog import split_pool_key


# --------------------------------------------------------------------------- hub
def test_hub_seq_monotonic_under_threads():
    hub = AgentFlowHub(ring_size=10000)

    def work():
        for _ in range(500):
            hub.emit("edge_yolo", "edge_result", camera_id="cam1")

    ts = [threading.Thread(target=work) for _ in range(8)]
    [t.start() for t in ts]
    [t.join() for t in ts]
    evs = hub.history(limit=10000)
    assert len(evs) == 4000
    seqs = [e["seq"] for e in evs]
    assert seqs == sorted(seqs) and len(set(seqs)) == 4000
    assert seqs[0] == 1 and seqs[-1] == 4000


def test_hub_ring_cap_truncation_and_none_dropping():
    hub = AgentFlowHub(ring_size=500)
    for i in range(700):
        hub.emit("pool", "reuse", model="m", camera_id=None, latency_ms=None)
    assert len(hub.history(limit=10000)) == 500
    ev = hub.emit("stage1_vlm", "router_decision", thinking="x" * 2000, camera_id="cam1")
    assert ev is not None
    assert len(ev["thinking"]) <= 600 and ev["thinking"].endswith("…")
    assert "camera_id" in ev
    ev2 = hub.emit("pool", "reuse", model="m", camera_id=None)
    assert "camera_id" not in ev2
    assert {"id", "seq", "ts", "stage", "action"} <= set(ev2)


def test_hub_history_filters_and_transitions():
    hub = AgentFlowHub()
    hub.emit("edge_yolo", "edge_result", camera_id="cam1")
    hub.emit("edge_yolo", "edge_result", camera_id="cam2")
    hub.emit("pool", "spawn_complete", model="a", pool_key="a@cam1", camera_id="cam1", latency_ms=12)
    hub.emit("pool", "lru_evicted", model="b", pool_key="b", victim_key="b", victim_model="b", reason="lru")
    hub.emit("pool", "idle_reaped", model="c", pool_key="c", reason="idle")
    hub.emit("pool", "spawn_failed", model="d", pool_key="d", reason="boom")
    hub.emit("pool", "reuse", model="a", pool_key="a@cam1")
    assert len(hub.history(camera="cam1")) == 2
    assert all(e["stage"] == "pool" for e in hub.history(stage="pool"))
    assert len(hub.history(limit=2)) == 2
    tr = hub.transitions()
    assert [t["kind"] for t in tr] == ["spawn", "lru_evicted", "idle_reaped", "spawn_failed"]
    assert tr[0]["load_ms"] == 12 and tr[0]["key"] == "a@cam1"


def test_hub_emit_never_raises_and_works_before_bind():
    hub = AgentFlowHub()
    assert hub.emit("pool", "reuse", model=object()) is not None  # weird value, still no raise
    assert hub.history()  # ring works with no loop bound


def test_hub_subscriber_receives_from_worker_thread_and_slow_sub_does_not_block():
    async def main():
        hub = AgentFlowHub()
        hub.bind_loop(asyncio.get_running_loop())
        q = hub.subscribe()
        slow = hub.subscribe()  # never drained

        def worker():
            for i in range(1500):
                hub.emit("specialist", "infer_result", camera_id="cam1", model="m", latency_ms=i)

        t0 = time.perf_counter()
        th = threading.Thread(target=worker)
        th.start()
        th.join()
        assert time.perf_counter() - t0 < 5.0  # emit never blocked on the full slow queue
        await asyncio.sleep(0.2)
        assert slow.qsize() == 1000  # bounded, drop-oldest
        got = []
        while not q.empty():
            got.append(q.get_nowait())
        assert got and got[-1]["seq"] == 1500
        # on-loop emit path (direct put_nowait)
        hub.emit("pool", "reuse", model="m")
        assert q.get_nowait()["action"] == "reuse"
        hub.unsubscribe(q)
        hub.unsubscribe(slow)
        hub.emit("pool", "reuse", model="m")
        assert q.empty()

    asyncio.run(main())


def test_split_pool_key_and_with_flow():
    assert split_pool_key("face-recognition-live@cam3") == ("face-recognition-live", "cam3")
    assert split_pool_key("yolo-x") == ("yolo-x", None)

    class A:
        def __init__(self, x, *, on_event=None):
            self.on_event = on_event

    class B:
        def __init__(self, x):
            pass

    f = lambda *a, **k: None  # noqa: E731
    assert _with_flow(A, {"x": 1}, "on_event", f)["on_event"] is f
    assert "on_event" not in _with_flow(B, {"x": 1}, "on_event", f)


# --------------------------------------------------------------------------- API
def _client(tmp_path: Path, auto_start: bool = False):
    rt = ArgusRuntime(
        mock=True,
        db_path=tmp_path / "flow.db",
        evidence_dir=tmp_path / "evidence",
        auto_start_cameras=auto_start,
    )
    return rt, TestClient(create_app(rt))


def test_api_agent_flow_models_pool_and_ws(tmp_path: Path):
    rt, c = _client(tmp_path)
    with c as client:
        rt.flow_hub.emit("edge_yolo", "edge_result", camera_id="cam1", counts={"person": 1})
        rt.flow_hub.emit("pool", "reuse", camera_id="cam2", model="m")

        r = client.get("/api/agent-flow").json()
        assert set(r) == {"events", "transitions", "count"}
        assert r["count"] == len(r["events"]) >= 2
        seqs = [e["seq"] for e in r["events"]]
        assert seqs == sorted(seqs)  # oldest -> newest
        assert [e["camera_id"] for e in client.get("/api/agent-flow?camera=cam2").json()["events"]] == ["cam2"]
        assert all(e["stage"] == "pool" for e in client.get("/api/agent-flow?stage=pool").json()["events"])
        assert len(client.get("/api/agent-flow?limit=1").json()["events"]) == 1

        models = client.get("/api/models").json()
        assert len(models) == 18
        by = {m["name"]: m for m in models}
        for n in ("face-recognition-live", "person-reid-search", "person-tracking-live", "alpr-webcam"):
            assert by[n]["identity_only"] is True
        assert sum(m["identity_only"] for m in models) == 4
        m0 = models[0]
        assert set(m0) == {
            "name", "kind", "severity", "stateful", "router_hint",
            "alert_labels", "identity_only", "avatar_path",
        }
        assert m0["avatar_path"] == f"/avatars/models/{m0['name']}.png"

        pool = client.get("/api/pool").json()
        assert {"max_loaded", "loaded", "spawned_total", "evicted_total", "effective_max_loaded"} <= set(pool)

        with client.websocket_connect("/ws/agent-flow") as ws:
            time.sleep(0.1)  # let the handler subscribe

            def other_thread():
                rt.flow_hub.emit("stage1_vlm", "router_start", camera_id="cam9", agent_id="stage1-router")

            threading.Thread(target=other_thread).start()
            got = ws.receive_json()
            while got.get("camera_id") != "cam9":  # skip bridge/other events, if any
                got = ws.receive_json()
            assert got["action"] == "router_start" and got["agent_id"] == "stage1-router"
        time.sleep(0.1)
        assert not rt.flow_hub._subscribers  # unsubscribed in finally


def test_system_snapshot_legacy_keys_and_enrichment(tmp_path: Path):
    rt, c = _client(tmp_path, auto_start=True)
    with c as client:
        time.sleep(0.4)
        s = client.get("/api/system").json()
        for k in (
            "ts", "uptime_s", "mock", "fallback_active", "fallback_reason", "active_model",
            "cameras", "pool", "memory", "vlm", "active_investigation",
        ):
            assert k in s
        for k in (
            "max_loaded", "loaded_count", "loaded_keys", "loaded", "ready_count",
            "spawned_total", "evicted_total", "models",
        ):
            assert k in s["pool"]
        assert 1 <= s["pool"]["effective_max_loaded"] <= s["pool"]["max_loaded"]
        assert len(s["cameras"]) == 6 and all("id" in cam for cam in s["cameras"])


def test_pool_resized_and_event_bridge(tmp_path: Path):
    rt, c = _client(tmp_path)
    with c as client:
        # pool_resized: first call seeds (start() already did); change -> event
        rt._last_effective_max = 3
        rt.effective_max_loaded = lambda: 2  # type: ignore[method-assign]
        rt._check_pool_resized()
        ev = [e for e in rt.flow_hub.history() if e["action"] == "pool_resized"]
        assert ev and ev[-1]["extra"] == {"previous": 3, "effective_max_loaded": 2}
        rt._check_pool_resized()  # unchanged -> no second event
        assert len([e for e in rt.flow_hub.history() if e["action"] == "pool_resized"]) == 1

        # event_bus bridge: publish through the real EventBus
        async def publish():
            await rt.event_bus.publish(
                {
                    "camera_id": "cam4",
                    "kind": "threat",
                    "type": "weapon",
                    "severity": "critical",
                    "confidence": 0.9,
                    "description": "knife",
                    "model": "weapon-detect",
                }
            )

        client.portal.call(publish)
        deadline = time.time() + 3
        bridged = []
        while time.time() < deadline and not bridged:
            bridged = [e for e in rt.flow_hub.history() if e["action"] == "event_emitted"]
            time.sleep(0.05)
        assert bridged
        e = bridged[-1]
        assert e["stage"] == "event_bus" and e["camera_id"] == "cam4" and e["model"] == "weapon-detect"
        assert e["extra"]["kind"] == "threat" and e["extra"]["severity"] == "critical"
        assert e["extra"]["event_id"] and e["extra"]["label"] == "weapon"
