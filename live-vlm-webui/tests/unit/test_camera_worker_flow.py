"""Agent-flow emission + status tests for CameraWorker (Agent 04, CONTRACT sections 2.2 / 3.5).

Everything runs on fakes (fake VLM / pool / edge layer) so the tests are deterministic, fast and need
no model weights. `MOCK=1` style worker (mock=True, `mock://` source) like test_step2_camera_worker.
"""

from __future__ import annotations

import asyncio
import json
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import numpy as np
import pytest

from live_vlm_webui.argus.camera_worker import (
    IDENTITY_ONLY_MODELS,
    CameraWorker,
)
from live_vlm_webui.argus.edge_yolo import EdgeSnapshot
from live_vlm_webui.argus.event_bus import EventBus
from live_vlm_webui.argus.registry import ModelRegistry
from live_vlm_webui.argus.schemas import Detection

MODELS_YAML = (
    Path(__file__).resolve().parents[2]
    / "src"
    / "live_vlm_webui"
    / "argus"
    / "config"
    / "models.yaml"
)

WEAPON = "realtime-weapon-detection"
POSE = "pose-anomaly-live"
FACE = "face-recognition-live"

OLD_STATUS_KEYS = {
    "id",
    "name",
    "url",
    "connected",
    "error",
    "fps",
    "person_count",
    "vehicle_count",
    "active_models",
    "description",
}
NEW_STATUS_KEYS = {
    "pipeline_stage",
    "last_gate_trigger",
    "stage1_thinking",
    "stage2_thinking",
    "last_vlm_key_index",
    "last_vlm_latency_ms",
    "agent_states",
}
PIPELINE_STAGES = {
    "standby",
    "observing",
    "stage1_routing",
    "running_specialists",
    "stage2_verifying",
}
AGENT_STATUSES = {"idle", "loading", "running", "pinned", "standby_for_bolo", "error"}
AGENT_STATE_KEYS = {
    "status",
    "misses",
    "verify_prompt",
    "last_infer_ms",
    "last_label",
    "last_confidence",
    "pin_remaining_s",
}


# --------------------------------------------------------------------------------------- fakes
@dataclass
class FakeVLMResult:
    data: dict[str, Any]
    model: str = "fake/vlm-32b"
    key_index: int = 5
    latency_ms: float = 123.4
    thinking: str = ""  # Agent 03 adds this to the real VLMCallResult
    error: str | None = None
    raw_text: str = ""
    stage: int = 1

    @property
    def ok(self) -> bool:
        return self.error is None


class FakeVLM:
    """Scripted Stage-1 / Stage-2 service. `worker` is set by the test to peek at live status."""

    def __init__(self) -> None:
        self.stage1_queue: list[FakeVLMResult] = []
        self.stage2_result: FakeVLMResult | None = None
        self.worker: CameraWorker | None = None
        self.stage_seen_in_stage1: list[str] = []
        self.stage_seen_in_stage2: list[str] = []
        self.route_calls = 0

    async def route_scene(self, camera_id, frame_bgr, prompt, edge_people=0, edge_vehicles=0):
        self.route_calls += 1
        if self.worker is not None:
            self.stage_seen_in_stage1.append(self.worker.status_dict()["pipeline_stage"])
        await asyncio.sleep(0)
        if self.stage1_queue:
            return self.stage1_queue.pop(0)
        return FakeVLMResult(data={"description": "idle scene", "model_name": []})

    async def verify_crop(self, camera_id, crop_bgr, prompt):
        if self.worker is not None:
            self.stage_seen_in_stage2.append(self.worker.status_dict()["pipeline_stage"])
        await asyncio.sleep(0)
        return self.stage2_result or FakeVLMResult(
            data={"confirmed": True, "reason": "looks real"}, stage=2, key_index=9
        )

    async def close(self) -> None:  # pragma: no cover - parity with GroqVLMService
        return None


class FakeAgent:
    def __init__(self, dets: list[Detection] | None = None, exc: Exception | None = None):
        self.dets = dets if dets is not None else [Detection(label="Pistol", confidence=0.82)]
        self.exc = exc
        self.on_infer = None  # optional callback executed inside infer() (executor thread)

    def infer(self, frame, ctx):
        if self.on_infer is not None:
            self.on_infer()
        if self.exc is not None:
            raise self.exc
        return list(self.dets)


class FakePool:
    """Minimal AgentPool surface used by CameraWorker (status/key/acquire/release/touch)."""

    def __init__(self, registry: ModelRegistry, max_loaded: int = 3):
        self.registry = registry
        self.max_loaded = max_loaded
        self.loaded: dict[str, set[str]] = {}
        self.agent = FakeAgent()
        self.refuse = False
        self.calls: list[tuple[str, str, str]] = []
        self._lock = threading.Lock()

    def key(self, model: str, camera_id: str) -> str:
        return f"{model}@{camera_id}" if self.registry.get(model).stateful else model

    def status(self) -> dict:
        with self._lock:
            return {
                "max_loaded": self.max_loaded,
                "loaded": {k: sorted(v) for k, v in self.loaded.items()},
                "spawned_total": 0,
                "evicted_total": 0,
            }

    def acquire(self, model: str, camera_id: str):
        with self._lock:
            self.calls.append(("acquire", model, camera_id))
            if self.refuse:
                return None
            self.loaded.setdefault(self.key(model, camera_id), set()).add(camera_id)
            return self.agent

    def release(self, model: str, camera_id: str) -> None:
        with self._lock:
            self.calls.append(("release", model, camera_id))
            pins = self.loaded.get(self.key(model, camera_id))
            if pins is not None:
                pins.discard(camera_id)

    def touch(self, model: str, camera_id: str) -> None:
        with self._lock:
            self.calls.append(("touch", model, camera_id))


class FakeEdge:
    def __init__(self, persons: int = 0, vehicles: int = 0, latency_ms: float = 17.5):
        self.persons = persons
        self.vehicles = vehicles
        self.latency_ms = latency_ms

    async def analyze(self, camera_id, frame, step_idx):
        return EdgeSnapshot(
            person_count=self.persons,
            vehicle_count=self.vehicles,
            latency_ms=self.latency_ms,
        )

    def shutdown(self) -> None:  # pragma: no cover
        return None


@dataclass
class Rec:
    events: list[dict[str, Any]] = field(default_factory=list)

    def __call__(self, stage: str, action: str, **fields: Any) -> None:
        self.events.append({"stage": stage, "action": action, **fields})

    def actions(self) -> list[str]:
        return [e["action"] for e in self.events]

    def of(self, action: str) -> list[dict[str, Any]]:
        return [e for e in self.events if e["action"] == action]


# -------------------------------------------------------------------------------------- helpers
@pytest.fixture(autouse=True)
def _reset_class_state():
    CameraWorker._slot_wait_ts = 0.0
    yield
    CameraWorker._slot_wait_ts = 0.0


@pytest.fixture(scope="module")
def registry() -> ModelRegistry:
    return ModelRegistry.from_yaml(MODELS_YAML)


def make_worker(
    tmp_path: Path,
    registry: ModelRegistry,
    *,
    flow_emit=None,
    vlm: FakeVLM | None = None,
    pool: FakePool | None = None,
    edge: FakeEdge | None = None,
    cam: str = "camT",
    **kwargs: Any,
) -> tuple[CameraWorker, FakeVLM, FakePool]:
    vlm = vlm or FakeVLM()
    pool = pool or FakePool(registry)
    edge = edge or FakeEdge()
    bus = EventBus(db_path=tmp_path / "events.db", evidence_dir=tmp_path / "evidence")
    kwargs.setdefault("min_route_gap_s", 0.0)
    kwargs.setdefault("mock", True)
    w = CameraWorker(
        camera_id=cam,
        name=f"Zone {cam}",
        source=f"mock://{cam}",
        registry=registry,
        pool=pool,  # type: ignore[arg-type]
        vlm=vlm,  # type: ignore[arg-type]
        edge_layer=edge,  # type: ignore[arg-type]
        event_bus=bus,
        flow_emit=flow_emit,
        **kwargs,
    )
    vlm.worker = w
    return w, vlm, pool


def frame() -> np.ndarray:
    return np.zeros((120, 160, 3), dtype=np.uint8)


def decision(picks: list[str], thinking: str = "", **kw: Any) -> FakeVLMResult:
    return FakeVLMResult(
        data={"description": "Perimeter gate, close-range subject.", "model_name": picks},
        thinking=thinking,
        **kw,
    )


# ======================================================================== constructor / helper
def test_flow_emit_is_keyword_only_and_last(registry, tmp_path):
    import inspect

    params = list(inspect.signature(CameraWorker.__init__).parameters.values())
    assert params[-1].name == "flow_emit"
    assert params[-1].kind is inspect.Parameter.KEYWORD_ONLY
    assert params[-1].default is None


async def test_flow_helper_adds_camera_truncates_thinking_and_drops_none(registry, tmp_path):
    rec = Rec()
    w, _, _ = make_worker(tmp_path, registry, flow_emit=rec)
    w._flow("stage1_vlm", "router_decision", thinking="x" * 1000, model=None, reason="r")
    w._flow("stage1_vlm", "router_decision", thinking="y" * 600)
    w._flow("stage1_vlm", "router_decision", thinking="short")
    e0, e1, e2 = rec.events
    assert e0["camera_id"] == "camT"
    assert len(e0["thinking"]) == 600 and e0["thinking"].endswith("\u2026")
    assert "model" not in e0 and e0["reason"] == "r"
    assert e1["thinking"] == "y" * 600  # exactly 600 is untouched
    assert e2["thinking"] == "short"


async def test_flow_helper_is_noop_without_emit_and_swallows_exceptions(registry, tmp_path):
    w, _, _ = make_worker(tmp_path, registry, flow_emit=None)
    w._flow("pool", "acquire_wait", model=WEAPON)  # must not raise

    def boom(*a, **k):
        raise RuntimeError("emit exploded")

    w2, _, _ = make_worker(tmp_path, registry, flow_emit=boom, cam="camB")
    w2._flow("pool", "acquire_wait", model=WEAPON)  # swallowed


async def test_throttle_rules(registry, tmp_path):
    rec = Rec()
    w, _, _ = make_worker(tmp_path, registry, flow_emit=rec)
    for _ in range(50):
        w._flow("edge_yolo", "edge_result", counts={"person": 1, "vehicle": 0}, latency_ms=1.0)
        w._flow("specialist", "infer_result", model="A", detections=[], latency_ms=1.0)
        w._flow("specialist", "infer_result", model="B", detections=[], latency_ms=1.0)
        w._flow("specialist", "infer_error", model="A", reason="x")
        w._flow("pool", "acquire_wait", model="A", reason="x")
        w._flow("stage1_gate", "gate_triggered", trigger="heartbeat", reason="r")  # unthrottled
    assert len(rec.of("edge_result")) == 1
    assert len(rec.of("infer_result")) == 2  # one per (camera, model)
    assert len(rec.of("infer_error")) == 1
    assert len(rec.of("acquire_wait")) == 1
    assert len(rec.of("gate_triggered")) == 50

    # window re-opens after 1 s
    for k in list(w._flow_last_ts):
        w._flow_last_ts[k] -= 1.1
    w._flow("edge_yolo", "edge_result", counts={"person": 1, "vehicle": 0}, latency_ms=1.0)
    w._flow("specialist", "infer_result", model="A", detections=[], latency_ms=1.0)
    assert len(rec.of("edge_result")) == 2
    assert len(rec.of("infer_result")) == 3


# ================================================================== gate -> router ordering
async def test_gate_trigger_then_router_start_then_decision_with_thinking(registry, tmp_path):
    rec = Rec()
    vlm = FakeVLM()
    vlm.stage1_queue = [
        decision([WEAPON, POSE], thinking="Person near gate holding dark object; waking weapon + pose.")
    ]
    w, _, _ = make_worker(tmp_path, registry, flow_emit=rec, vlm=vlm, edge=FakeEdge(persons=2))

    await w._run_edge_and_gating(frame(), frame(), 1)
    assert w._stage1_task is not None
    await w._stage1_task

    assert rec.actions() == [
        "edge_result",
        "gate_triggered",
        "router_start",
        "router_decision",
        "merge_active",
    ]
    edge_ev, gate, start, dec, merge = rec.events
    assert edge_ev["stage"] == "edge_yolo"
    assert edge_ev["counts"] == {"person": 2, "vehicle": 0}
    assert edge_ev["latency_ms"] == pytest.approx(17.5)
    assert edge_ev["agent_id"] == "edge-yolo"

    assert gate["stage"] == "stage1_gate"
    assert gate["trigger"] == "heartbeat"  # first frame on the camera
    assert isinstance(gate["reason"], str) and gate["reason"]

    assert start["stage"] == "stage1_vlm" and start["agent_id"] == "stage1-router"
    assert start["camera_id"] == "camT"

    assert dec["stage"] == "stage1_vlm" and dec["agent_id"] == "stage1-router"
    assert dec["thinking"].startswith("Person near gate")
    assert dec["description"] == "Perimeter gate, close-range subject."
    assert dec["picks"] == [WEAPON, POSE]
    assert dec["active_models"] == [WEAPON, POSE]
    assert dec["misses"] == {WEAPON: 0, POSE: 0}
    assert dec["key_index"] == 5
    assert dec["latency_ms"] == pytest.approx(123.4)
    assert dec["vlm_model"] == "fake/vlm-32b"

    assert merge["stage"] == "hysteresis"
    assert merge["active_models"] == [WEAPON, POSE]
    assert merge["extra"] == {"added": [WEAPON, POSE], "removed": []}

    st = w.status_dict()
    assert st["last_gate_trigger"] == "heartbeat"
    assert st["stage1_thinking"].startswith("Person near gate")
    assert st["last_vlm_key_index"] == 5
    assert st["last_vlm_latency_ms"] == pytest.approx(123.4)
    assert st["active_models"] == [WEAPON, POSE]


async def test_gate_reasons_count_delta_scene_change_and_search_candidate(registry, tmp_path):
    rec = Rec()
    edge = FakeEdge(persons=1)
    w, vlm, _ = make_worker(tmp_path, registry, flow_emit=rec, edge=edge)

    await w._run_edge_and_gating(frame(), frame(), 1)
    await w._stage1_task
    assert rec.of("gate_triggered")[-1]["trigger"] == "heartbeat"

    # count delta
    edge.persons = 3
    await w._run_edge_and_gating(frame(), frame(), 2)
    await w._stage1_task
    g = rec.of("gate_triggered")[-1]
    assert g["trigger"] == "count_delta"
    assert "1" in g["reason"] and "3" in g["reason"]
    assert w.status_dict()["last_gate_trigger"] == "count_delta"

    # scene change (counts equal, detector says changed)
    w.scene_detector.changed = lambda f: True  # type: ignore[method-assign]
    await w._run_edge_and_gating(frame(), frame(), 3)
    await w._stage1_task
    assert rec.of("gate_triggered")[-1]["trigger"] == "scene_change"

    # search candidate (needs >= 6 s since last route)
    w.scene_detector.changed = lambda f: False  # type: ignore[method-assign]
    w.candidate_check = lambda cam, e: True
    w._last_route_ts -= 7.0
    await w._run_edge_and_gating(frame(), frame(), 4)
    await w._stage1_task
    assert rec.of("gate_triggered")[-1]["trigger"] == "search_candidate"

    # true heartbeat (not first frame)
    w.candidate_check = None
    w._last_route_ts -= 30.0
    await w._run_edge_and_gating(frame(), frame(), 5)
    await w._stage1_task
    g = rec.of("gate_triggered")[-1]
    assert g["trigger"] == "heartbeat" and "heartbeat" in g["reason"]


async def test_should_trigger_stage1_keeps_boolean_contract(registry, tmp_path):
    w, _, _ = make_worker(tmp_path, registry, flow_emit=None)
    edge = EdgeSnapshot(person_count=0, vehicle_count=0)
    now = time.monotonic()
    assert w._should_trigger_stage1(frame(), edge, now) is True  # first frame
    w._last_route_ts = now
    w._routed_counts = (0, 0)
    w.min_route_gap_s = 2.5
    assert w._should_trigger_stage1(frame(), edge, now + 1.0) is False  # route-gap suppresses
    assert w._gate_pending is None  # cleared on every call


async def test_router_failed_emitted_and_no_decision(registry, tmp_path):
    rec = Rec()
    vlm = FakeVLM()
    vlm.stage1_queue = [FakeVLMResult(data={}, error="429 rate limited", key_index=3)]
    w, _, _ = make_worker(tmp_path, registry, flow_emit=rec, vlm=vlm)
    await w._run_stage1(frame(), 1, 0)
    assert rec.actions() == ["router_start", "router_failed"]
    assert rec.of("router_failed")[0]["reason"] == "429 rate limited"
    assert w.active_models == []
    assert w.status_dict()["pipeline_stage"] == "observing"


async def test_router_exception_emits_router_failed_and_resets_stage(registry, tmp_path):
    rec = Rec()

    class Exploding(FakeVLM):
        async def route_scene(self, *a, **k):
            raise RuntimeError("network down")

    w, _, _ = make_worker(tmp_path, registry, flow_emit=rec, vlm=Exploding())
    with pytest.raises(RuntimeError):
        await w._run_stage1(frame(), 1, 0)
    assert rec.of("router_failed")[0]["reason"] == "network down"
    assert w.status_dict()["pipeline_stage"] == "observing"


async def test_router_decision_thinking_truncated_and_missing_attr_tolerated(registry, tmp_path):
    rec = Rec()
    vlm = FakeVLM()
    vlm.stage1_queue = [decision([WEAPON], thinking="t" * 2000)]
    w, _, _ = make_worker(tmp_path, registry, flow_emit=rec, vlm=vlm)
    await w._run_stage1(frame(), 1, 0)
    th = rec.of("router_decision")[0]["thinking"]
    assert len(th) == 600 and th.endswith("\u2026")
    assert len(w.status_dict()["stage1_thinking"]) <= 600

    # Result object WITHOUT a `thinking` attribute (Agent 03 not merged yet) must still work.
    @dataclass
    class OldResult:
        data: dict
        model: str = "old"
        key_index: int = 1
        latency_ms: float = 10.0
        error: str | None = None

        @property
        def ok(self) -> bool:
            return self.error is None

    vlm.stage1_queue = [OldResult(data={"description": "d", "model_name": [POSE]})]  # type: ignore[list-item]
    await w._run_stage1(frame(), 1, 0)
    assert rec.of("router_decision")[-1]["thinking"] == ""


async def test_merge_active_emitted_only_on_set_change(registry, tmp_path):
    rec = Rec()
    vlm = FakeVLM()
    w, _, _ = make_worker(tmp_path, registry, flow_emit=rec, vlm=vlm, drop_after_misses=2)

    vlm.stage1_queue = [decision([WEAPON, POSE])]
    await w._run_stage1(frame(), 1, 0)
    assert len(rec.of("merge_active")) == 1

    vlm.stage1_queue = [decision([WEAPON, POSE])]  # identical decision -> no change
    await w._run_stage1(frame(), 1, 0)
    assert len(rec.of("merge_active")) == 1

    vlm.stage1_queue = [decision([WEAPON])]  # pose misses=1, lingers (hysteresis) -> no change
    await w._run_stage1(frame(), 1, 0)
    assert len(rec.of("merge_active")) == 1
    assert POSE in w.active_models

    vlm.stage1_queue = [decision([WEAPON])]  # pose misses=2 -> dropped
    await w._run_stage1(frame(), 1, 0)
    merges = rec.of("merge_active")
    assert len(merges) == 2
    assert merges[-1]["extra"] == {"added": [], "removed": [POSE]}
    assert merges[-1]["active_models"] == [WEAPON]

    assert len(rec.of("router_decision")) == 4  # one decision per Stage-1 call
    assert merges[-1]["stage"] == "hysteresis"


# ============================================================================== specialists
async def test_infer_result_top5_detections_and_throttle(registry, tmp_path):
    rec = Rec()
    pool = FakePool(registry)
    pool.agent = FakeAgent(
        [Detection(label=f"L{i}", confidence=0.1 * i) for i in range(1, 9)]  # 8 dets
    )
    w, _, _ = make_worker(tmp_path, registry, flow_emit=rec, pool=pool)
    ctx = type("C", (), {})()
    for _ in range(25):
        w._acquire_infer_release(WEAPON, frame(), ctx)  # type: ignore[arg-type]
    evs = rec.of("infer_result")
    assert len(evs) == 1  # <= 1/s per (camera, model)
    ev = evs[0]
    assert ev["stage"] == "specialist" and ev["model"] == WEAPON and ev["agent_id"] == WEAPON
    assert len(ev["detections"]) == 5
    assert ev["detections"][0] == {"label": "L8", "confidence": pytest.approx(0.8)}
    assert [d["confidence"] for d in ev["detections"]] == sorted(
        (d["confidence"] for d in ev["detections"]), reverse=True
    )
    assert ev["latency_ms"] >= 0.0

    w._flow_last_ts[("infer_result", WEAPON)] -= 1.5
    w._acquire_infer_release(WEAPON, frame(), ctx)  # type: ignore[arg-type]
    assert len(rec.of("infer_result")) == 2


async def test_infer_error_event_and_error_status_then_recovery(registry, tmp_path):
    rec = Rec()
    pool = FakePool(registry)
    pool.agent = FakeAgent(exc=ValueError("cuda oom"))
    w, _, _ = make_worker(tmp_path, registry, flow_emit=rec, pool=pool)
    w.active_models = [WEAPON]
    ctx = type("C", (), {})()
    assert w._acquire_infer_release(WEAPON, frame(), ctx) == []  # type: ignore[arg-type]
    err = rec.of("infer_error")
    assert len(err) == 1 and err[0]["model"] == WEAPON and "cuda oom" in err[0]["reason"]
    assert w.status_dict()["agent_states"][WEAPON]["status"] == "error"

    pool.agent = FakeAgent()  # recovers
    w._acquire_infer_release(WEAPON, frame(), ctx)  # type: ignore[arg-type]
    assert w.status_dict()["agent_states"][WEAPON]["status"] != "error"


async def test_infer_error_when_pool_refuses_agent(registry, tmp_path):
    rec = Rec()
    pool = FakePool(registry)
    pool.refuse = True
    w, _, _ = make_worker(tmp_path, registry, flow_emit=rec, pool=pool)
    w.active_models = [WEAPON]
    assert w._acquire_infer_release(WEAPON, frame(), None) == []  # type: ignore[arg-type]
    assert len(rec.of("infer_error")) == 1
    assert w.status_dict()["agent_states"][WEAPON]["status"] == "error"


async def test_acquire_wait_when_pool_full_of_pinned_agents(registry, tmp_path):
    rec = Rec()
    pool = FakePool(registry, max_loaded=3)
    pool.loaded = {"a@c1": {"c1"}, "b@c2": {"c2"}, "c@c3": {"c3"}}
    w, _, _ = make_worker(tmp_path, registry, flow_emit=rec, pool=pool)
    for _ in range(6):
        assert w._acquire_infer_release(WEAPON, frame(), None) == []  # type: ignore[arg-type]
    waits = rec.of("acquire_wait")
    assert len(waits) == 1  # throttled
    assert waits[0]["stage"] == "pool"
    assert waits[0]["model"] == WEAPON and waits[0]["reason"]
    assert CameraWorker._slot_wait_ts > 0  # existing behaviour preserved
    assert not [c for c in pool.calls if c[0] == "acquire"]  # never reached acquire


async def test_lease_yielded_emitted_inside_yield(registry, tmp_path):
    rec = Rec()
    pool = FakePool(registry)
    w, _, _ = make_worker(tmp_path, registry, flow_emit=rec, pool=pool)
    now = time.monotonic()
    w._pinned_since[WEAPON] = now - 6.0
    CameraWorker._slot_wait_ts = now
    w._yield_expired_pins_if_needed(now)
    ev = rec.of("lease_yielded")
    assert len(ev) == 1
    assert ev[0]["stage"] == "pool" and ev[0]["model"] == WEAPON
    assert ev[0]["pool_key"] == pool.key(WEAPON, "camT") and ev[0]["reason"]
    assert ("release", WEAPON, "camT") in pool.calls
    assert WEAPON not in w._pinned_since
    assert CameraWorker._slot_wait_ts == 0.0

    # nothing to yield (lease still young) -> no event
    rec.events.clear()
    w._pinned_since[POSE] = now - 1.0
    CameraWorker._slot_wait_ts = now
    w._yield_expired_pins_if_needed(now)
    assert rec.of("lease_yielded") == []


# ================================================================================ stage 2
async def test_verify_start_and_result_with_stage_transitions(registry, tmp_path):
    rec = Rec()
    vlm = FakeVLM()
    vlm.stage2_result = FakeVLMResult(
        data={"confirmed": True, "reason": "dark pistol visible"},
        thinking="z" * 900,
        key_index=7,
        latency_ms=210.0,
        stage=2,
    )
    w, _, _ = make_worker(tmp_path, registry, flow_emit=rec, vlm=vlm)
    w._last_vlm_key_index = 4
    det = Detection(label="Pistol", confidence=0.88, bbox=(20.0, 20.0, 100.0, 100.0))
    await w._schedule_stage2_verify(WEAPON, det, frame(), frame())
    assert w.status_dict()["pipeline_stage"] == "stage2_verifying"
    for _ in range(100):
        if not w._verify_inflight:
            break
        await asyncio.sleep(0.02)
    assert not w._verify_inflight

    assert rec.actions() == ["verify_start", "verify_result"]
    vs, vr = rec.events
    assert vs["stage"] == "stage2_vlm" and vs["agent_id"] == "stage2-verifier"
    assert vs["model"] == WEAPON and vs["key_index"] == 4
    assert vr["stage"] == "stage2_vlm" and vr["agent_id"] == "stage2-verifier"
    assert vr["model"] == WEAPON and vr["confirmed"] is True
    assert vr["confidence"] == pytest.approx(0.88)
    assert len(vr["thinking"]) == 600 and vr["thinking"].endswith("\u2026")
    assert vr["reason"] == "dark pistol visible"
    assert vr["key_index"] == 7 and vr["latency_ms"] == pytest.approx(210.0)

    assert vlm.stage_seen_in_stage2 == ["stage2_verifying"]
    st = w.status_dict()
    assert st["pipeline_stage"] == "observing"
    assert len(st["stage2_thinking"]) <= 600
    assert st["last_vlm_key_index"] == 7


async def test_pipeline_stage_machine_stage1_and_specialists(registry, tmp_path):
    rec = Rec()
    vlm = FakeVLM()
    vlm.stage1_queue = [decision([WEAPON])]
    pool = FakePool(registry)
    w, _, _ = make_worker(tmp_path, registry, flow_emit=rec, vlm=vlm, pool=pool)
    assert w.status_dict()["pipeline_stage"] == "observing"

    await w._run_stage1(frame(), 1, 0)
    assert vlm.stage_seen_in_stage1 == ["stage1_routing"]
    assert w.status_dict()["pipeline_stage"] == "observing"

    seen: list[tuple[str, str]] = []

    def peek() -> None:  # runs inside the executor thread during infer()
        st = w.status_dict()
        seen.append((st["pipeline_stage"], st["agent_states"][WEAPON]["status"]))

    pool.agent.on_infer = peek
    w._agents_busy = True
    await w._run_fast_detectors(frame(), frame(), 2)
    assert seen and seen[0] == ("running_specialists", "running")
    assert w.status_dict()["pipeline_stage"] == "observing"
    assert w._agents_busy is False


async def test_standby_slot_reports_standby_stage(registry, tmp_path):
    w, _, _ = make_worker(tmp_path, registry, mock=False, flow_emit=None)
    assert w.status_dict()["pipeline_stage"] == "standby"


# ============================================================================ status_dict()
async def test_status_dict_old_and_new_keys_and_types(registry, tmp_path):
    w, _, _ = make_worker(tmp_path, registry, flow_emit=None)
    w.active_models = [WEAPON, FACE]
    st = w.status_dict()
    assert OLD_STATUS_KEYS <= set(st)
    assert NEW_STATUS_KEYS <= set(st)
    assert st["id"] == "camT" and st["name"] == "Zone camT"
    assert st["pipeline_stage"] in PIPELINE_STAGES
    assert st["last_gate_trigger"] is None
    assert st["stage1_thinking"] is None and st["stage2_thinking"] is None
    assert st["last_vlm_key_index"] is None and st["last_vlm_latency_ms"] is None
    assert isinstance(st["agent_states"], dict)
    for model, ags in st["agent_states"].items():
        assert isinstance(model, str)
        assert set(ags) == AGENT_STATE_KEYS
        assert ags["status"] in AGENT_STATUSES
        assert isinstance(ags["misses"], int)
    json.dumps(st)  # must be JSON-serialisable for /api/system and /ws/system


async def test_status_types_after_activity(registry, tmp_path):
    vlm = FakeVLM()
    vlm.stage1_queue = [decision([WEAPON], thinking="think")]
    pool = FakePool(registry)
    w, _, _ = make_worker(tmp_path, registry, flow_emit=Rec(), vlm=vlm, pool=pool)
    await w._run_edge_and_gating(frame(), frame(), 1)
    await w._stage1_task
    w._acquire_infer_release(WEAPON, frame(), None)  # type: ignore[arg-type]
    st = w.status_dict()
    assert isinstance(st["last_gate_trigger"], str)
    assert isinstance(st["stage1_thinking"], str)
    assert isinstance(st["last_vlm_key_index"], int)
    assert isinstance(st["last_vlm_latency_ms"], float)
    ags = st["agent_states"][WEAPON]
    assert ags["status"] == "pinned"
    assert isinstance(ags["last_infer_ms"], float)
    assert ags["last_label"] == "Pistol"
    assert ags["last_confidence"] == pytest.approx(0.82)
    assert isinstance(ags["pin_remaining_s"], float) and 0.0 <= ags["pin_remaining_s"] <= 5.0
    json.dumps(st)


async def test_pin_remaining_is_remainder_of_5s_lease(registry, tmp_path):
    w, _, _ = make_worker(tmp_path, registry, flow_emit=None)
    w.active_models = [WEAPON]
    w._pinned_since[WEAPON] = time.monotonic() - 2.0
    ags = w.status_dict()["agent_states"][WEAPON]
    assert ags["status"] == "pinned"
    assert 2.7 <= ags["pin_remaining_s"] <= 3.1
    w._pinned_since[WEAPON] = time.monotonic() - 9.0  # lease already over -> clamped at 0
    assert w.status_dict()["agent_states"][WEAPON]["pin_remaining_s"] == 0.0


async def test_misses_and_verify_prompt_surface_in_agent_states(registry, tmp_path):
    w, _, _ = make_worker(tmp_path, registry, flow_emit=None)
    w.active_models = [WEAPON]
    w._misses = {WEAPON: 1}
    w._dynamic_verify = {WEAPON: "Is the object a real firearm?"}
    ags = w.status_dict()["agent_states"][WEAPON]
    assert ags["misses"] == 1
    assert ags["verify_prompt"] == "Is the object a real firearm?"
    assert ags["status"] == "idle"
    assert ags["pin_remaining_s"] is None


async def test_identity_only_models_report_standby_for_bolo(registry, tmp_path):
    assert FACE in IDENTITY_ONLY_MODELS
    rec = Rec()
    pool = FakePool(registry)
    w, _, _ = make_worker(tmp_path, registry, flow_emit=rec, pool=pool)
    w.active_models = [FACE, WEAPON]
    states = w.status_dict()["agent_states"]
    assert states[FACE]["status"] == "standby_for_bolo"

    await w._run_fast_detectors(frame(), frame(), 2)
    # `_run_fast_detectors` skips identity-only models: never acquired, never inferred
    assert all(c[1] != FACE for c in pool.calls)
    assert all(e.get("model") != FACE for e in rec.events)
    states = w.status_dict()["agent_states"]
    assert states[FACE]["status"] == "standby_for_bolo"
    assert states[WEAPON]["status"] == "pinned"

    # an identity-only model stays standby_for_bolo even if it was ever pinned/errored
    w._pinned_since[FACE] = time.monotonic()
    assert w.status_dict()["agent_states"][FACE]["status"] == "standby_for_bolo"


# ================================================================== no-behaviour-change checks
async def _scenario(tmp_path: Path, registry: ModelRegistry, flow_emit, sub: str):
    d = tmp_path / sub
    d.mkdir()
    vlm = FakeVLM()
    vlm.stage1_queue = [
        decision([WEAPON, POSE]),
        decision([WEAPON]),
        decision([WEAPON]),
    ]
    pool = FakePool(registry)
    w, _, _ = make_worker(d, registry, flow_emit=flow_emit, vlm=vlm, pool=pool, edge=FakeEdge(persons=2))
    await w._run_edge_and_gating(frame(), frame(), 1)
    await w._stage1_task
    for _ in range(2):
        await w._run_stage1(frame(), 2, 0)
    w._agents_busy = True
    await w._run_fast_detectors(frame(), frame(), 2)
    return (
        list(w.active_models),
        dict(w._misses),
        w.scene_description,
        [c for c in pool.calls],
        sorted(w._pinned_since),
        w._routed_counts,
        w.status_dict()["pipeline_stage"],
        vlm.route_calls,
    )


async def test_flow_emit_none_matches_flow_emit_set(registry, tmp_path):
    without = await _scenario(tmp_path, registry, None, "a")
    rec = Rec()
    with_emit = await _scenario(tmp_path, registry, rec, "b")
    assert without == with_emit
    assert rec.events  # and the emitter actually narrated something


async def test_raising_flow_emit_never_changes_behaviour(registry, tmp_path):
    def boom(*a, **k):
        raise RuntimeError("hub down")

    baseline = await _scenario(tmp_path, registry, None, "a")
    exploding = await _scenario(tmp_path, registry, boom, "b")
    assert baseline == exploding


async def test_raising_flow_emit_does_not_kill_worker_loop(registry, tmp_path):
    calls = {"n": 0}

    def boom(*a, **k):
        calls["n"] += 1
        raise RuntimeError("hub down")

    vlm = FakeVLM()
    vlm.stage1_queue = [decision([WEAPON], thinking="t")] * 5
    pool = FakePool(registry)
    w, _, _ = make_worker(
        tmp_path,
        registry,
        flow_emit=boom,
        vlm=vlm,
        pool=pool,
        edge=FakeEdge(persons=1),
        heartbeat_s=0.2,
    )
    w._mock_threat_next_ts = time.monotonic() + 0.1  # force a Stage-2 verify quickly
    w.start()
    try:
        await asyncio.sleep(1.5)
        assert w._task is not None and not w._task.done()  # loop alive
        assert w.latest_jpeg() is not None  # still producing frames
        assert w.active_models == [WEAPON]  # routing still worked
        assert any(c[0] == "acquire" for c in pool.calls)  # specialists still ran
        assert calls["n"] > 0  # emitter really was invoked (and raised)
        assert w.status_dict()["pipeline_stage"] in PIPELINE_STAGES
    finally:
        await w.stop()


async def test_full_loop_emits_expected_vocabulary(registry, tmp_path):
    rec = Rec()
    vlm = FakeVLM()
    vlm.stage1_queue = [decision([WEAPON], thinking="gate camera, weapon agent on")] * 3
    pool = FakePool(registry)
    w, _, _ = make_worker(
        tmp_path, registry, flow_emit=rec, vlm=vlm, pool=pool, edge=FakeEdge(persons=1)
    )
    w._mock_threat_next_ts = time.monotonic() + 0.1
    w.start()
    try:
        deadline = time.monotonic() + 6.0
        want = {
            "edge_result",
            "gate_triggered",
            "router_start",
            "router_decision",
            "merge_active",
            "infer_result",
            "verify_start",
            "verify_result",
        }
        while time.monotonic() < deadline and not want <= set(rec.actions()):
            await asyncio.sleep(0.1)
        assert want <= set(rec.actions()), set(rec.actions())
    finally:
        await w.stop()

    # per-key throttles held end-to-end
    for action in ("edge_result", "infer_result"):
        ts = [i for i, e in enumerate(rec.events) if e["action"] == action]
        assert ts  # sanity
    assert len(rec.of("edge_result")) <= 8  # a ~1.5-6 s run can never exceed 1/s by much
    first = rec.actions().index
    assert first("gate_triggered") < first("router_start") < first("router_decision")
    assert first("verify_start") < first("verify_result")
    for e in rec.events:
        assert e["camera_id"] == "camT"
        assert all(v is not None for v in e.values())  # None fields are omitted
        if "thinking" in e:
            assert len(e["thinking"]) <= 600
