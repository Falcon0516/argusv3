"""Agent 05 — Live Search reasoning emission (``flow_emit``) tests.

Covers: constructor kwarg, event vocabulary + order, ``investigation_id`` on every event, throttle/dedupe,
``flow_emit=None`` parity, raising-callback safety, thinking truncation, additive status keys and
the end-to-end vehicle BOLO + 3-camera suspect BOLO flows (MOCK=1 runtime).
"""

from __future__ import annotations

import asyncio
import base64
import inspect
import time
import types
from pathlib import Path
from typing import Any

import cv2
import numpy as np
import pytest
from fastapi.testclient import TestClient

from live_vlm_webui.argus import live_search as ls
from live_vlm_webui.argus.api_server import ArgusRuntime, create_app
from live_vlm_webui.argus.edge_yolo import EdgeBox, EdgeSnapshot
from live_vlm_webui.argus.event_bus import EventBus
from live_vlm_webui.argus.live_search import LiveSearchEngine

AGENT_ID = "live-search-investigator"
CHECK_NAMES = {"hsv_prefilter", "face", "reid", "alpr", "plate_ocr"}
ACTIONS = {
    "search_started",
    "search_parsed",
    "search_check",
    "search_confirm_start",
    "search_confirm_result",
    "search_match",
    "search_stopped",
}


# --------------------------------------------------------------------------- helpers
class Sink:
    """List-appending flow_emit — same call shape as AgentFlowHub.emit(stage, action, **fields)."""

    def __init__(self) -> None:
        self.events: list[dict[str, Any]] = []

    def __call__(self, stage: str, action: str, **fields: Any) -> None:
        self.events.append({"stage": stage, "action": action, **fields})

    def actions(self) -> list[str]:
        return [e["action"] for e in self.events]

    def of(self, action: str) -> list[dict[str, Any]]:
        return [e for e in self.events if e["action"] == action]


def _res(data: dict[str, Any], *, thinking: str = "", ok: bool = True, error: str | None = None):
    return types.SimpleNamespace(
        ok=ok,
        data=data,
        thinking=thinking,
        model="fake-vlm",
        latency_ms=12.5,
        key_index=3,
        error=error,
    )


class FakeVLM:
    """Duck-typed GroqVLMService (only what LiveSearchEngine touches)."""

    active_vision_model = "fake-vlm"

    def __init__(
        self,
        targets: list[dict[str, Any]],
        *,
        parse_thinking: str = "Query names a red sedan; vehicle BOLO with colour red.",
        confirm: dict[str, Any] | None = None,
        confirm_thinking: str = "Crop shows a red four-door car; colour and body style agree.",
        confirm_ok: bool = True,
    ) -> None:
        self.targets = targets
        self.parse_thinking = parse_thinking
        self.confirm = confirm if confirm is not None else {"match": True, "confidence": 0.91, "reason": "Red sedan."}
        self.confirm_thinking = confirm_thinking
        self.confirm_ok = confirm_ok

    async def parse_police_query(self, query_text: str, prompt: str | None = None):
        return _res({"targets": self.targets, "needs_face_match": False}, thinking=self.parse_thinking)

    async def verify_crop(self, camera_id: str, crop_bgr: np.ndarray, prompt: str):
        if not self.confirm_ok:
            return _res({}, ok=False, error="rate_limited")
        return _res(dict(self.confirm), thinking=self.confirm_thinking)


RED_SEDAN = [{"kind": "vehicle", "color": "red", "type": "sedan", "clothing": None, "plate": None, "extra": "red sedan"}]


def _engine(tmp_path: Path, vlm: FakeVLM, flow_emit=None, mock: bool = False, **kw) -> LiveSearchEngine:
    bus = EventBus(db_path=tmp_path / "ls.db", evidence_dir=tmp_path / "evidence")
    return LiveSearchEngine(vlm=vlm, event_bus=bus, mock=mock, flow_emit=flow_emit, **kw)  # type: ignore[arg-type]


def _colour_frame(bgr: tuple[int, int, int], h: int = 240, w: int = 320) -> np.ndarray:
    return np.full((h, w, 3), bgr, dtype=np.uint8)


def _vehicle_edge() -> EdgeSnapshot:
    vb = EdgeBox(label="car", cls_id=2, confidence=0.88, bbox=(20.0, 20.0, 300.0, 220.0))
    return EdgeSnapshot(vehicle_count=1, vehicles=[vb])


def _person_edge() -> EdgeSnapshot:
    pb = EdgeBox(label="person", cls_id=0, confidence=0.9, bbox=(60.0, 10.0, 260.0, 230.0))
    return EdgeSnapshot(person_count=1, persons=[pb])


async def _feed(eng: LiveSearchEngine, camera_id: str, frame: np.ndarray, edge: EdgeSnapshot) -> None:
    inv = eng._active
    assert inv is not None
    await eng._process_frame_async(camera_id, frame, frame.copy(), edge, inv)


def _jpeg_data_url() -> str:
    img = np.full((480, 240, 3), (70, 70, 70), np.uint8)
    cv2.circle(img, (120, 70), 30, (150, 180, 220), -1)
    cv2.rectangle(img, (70, 105), (170, 300), (200, 90, 25), -1)
    cv2.rectangle(img, (80, 300), (160, 450), (40, 40, 40), -1)
    ok, buf = cv2.imencode(".jpg", img)
    assert ok
    return "data:image/jpeg;base64," + base64.b64encode(buf.tobytes()).decode("ascii")


def _check_envelope(events: list[dict[str, Any]]) -> None:
    for e in events:
        assert e["stage"] == "live_search"
        assert e["action"] in ACTIONS
        assert e["agent_id"] == AGENT_ID
        assert isinstance(e["extra"], dict) and e["extra"].get("investigation_id")
        if "thinking" in e:
            assert 0 < len(e["thinking"]) <= 600
        for k, v in e.items():
            assert v is not None, f"{k} must be omitted, not None"
        if e["action"] == "search_check":
            assert e["extra"]["check"] in CHECK_NAMES
            assert isinstance(e["extra"]["passed"], bool)
            assert e.get("camera_id")


def _first_index(actions: list[str], name: str) -> int:
    return actions.index(name)


# --------------------------------------------------------------------------- constructor
def test_flow_emit_is_last_keyword_only_param():
    params = list(inspect.signature(LiveSearchEngine.__init__).parameters.values())
    assert params[-1].name == "flow_emit"
    assert params[-1].kind is inspect.Parameter.KEYWORD_ONLY
    assert params[-1].default is None


# --------------------------------------------------------------------------- vehicle BOLO (unit harness)
@pytest.mark.asyncio
async def test_vehicle_bolo_event_order_and_payloads(tmp_path: Path):
    sink = Sink()
    eng = _engine(tmp_path, FakeVLM(RED_SEDAN), flow_emit=sink)
    rec = await eng.start_investigation("red sedan")
    inv_id = rec["id"]

    await _feed(eng, "cam2", _colour_frame((25, 25, 230)), _vehicle_edge())
    await eng.stop_investigation(inv_id)

    acts = sink.actions()
    for a in ("search_started", "search_parsed", "search_check", "search_confirm_start",
              "search_confirm_result", "search_match", "search_stopped"):
        assert a in acts, f"missing {a}: {acts}"
    assert (
        _first_index(acts, "search_started")
        < _first_index(acts, "search_parsed")
        < _first_index(acts, "search_check")
        < _first_index(acts, "search_confirm_start")
        < _first_index(acts, "search_confirm_result")
        < _first_index(acts, "search_match")
        < _first_index(acts, "search_stopped")
    )
    _check_envelope(sink.events)
    assert {e["extra"]["investigation_id"] for e in sink.events} == {inv_id}

    parsed = sink.of("search_parsed")[0]
    assert parsed["thinking"].startswith("Query names a red sedan")
    assert parsed["extra"]["target"] == "vehicle"
    assert parsed["extra"]["attrs"]["color"] == "red"
    assert parsed["extra"]["parse_source"] == "4C"

    chk = sink.of("search_check")[0]
    assert chk["extra"]["check"] == "hsv_prefilter" and chk["extra"]["passed"] is True
    assert chk["camera_id"] == "cam2" and chk["confidence"] > 0.5

    cs = sink.of("search_confirm_start")[0]
    assert cs["camera_id"] == "cam2"
    cr = sink.of("search_confirm_result")[0]
    assert cr["camera_id"] == "cam2" and cr["confirmed"] is True and cr["confidence"] == 0.91
    assert cr["thinking"].startswith("Crop shows a red four-door car")
    assert cr["vlm_model"] == "fake-vlm" and cr["key_index"] == 3 and cr["latency_ms"] == 12.5

    m = sink.of("search_match")[0]
    assert m["camera_id"] == "cam2" and m["confirmed"] is True and m["confidence"] >= 0.88
    assert m["thinking"].startswith("Crop shows a red four-door car")

    stopped = sink.of("search_stopped")[0]
    assert stopped["reason"] == "user-stop"
    await eng.close()


@pytest.mark.asyncio
async def test_failed_prefilter_is_emitted_once_and_blocks_confirmation(tmp_path: Path):
    sink = Sink()
    eng = _engine(tmp_path, FakeVLM(RED_SEDAN), flow_emit=sink)
    await eng.start_investigation("red sedan")
    blue = _colour_frame((220, 90, 25))
    for _ in range(5):  # five frames of the same blue car
        await _feed(eng, "cam2", blue, _vehicle_edge())
    checks = sink.of("search_check")
    assert len(checks) == 1, "failed checks for the same candidate must be collapsed (not per frame)"
    assert checks[0]["extra"]["check"] == "hsv_prefilter" and checks[0]["extra"]["passed"] is False
    assert "search_confirm_start" not in sink.actions()
    assert "search_match" not in sink.actions()
    await eng.close()


@pytest.mark.asyncio
async def test_vlm_error_and_low_confidence_emit_unconfirmed_result(tmp_path: Path):
    # VLM error
    sink = Sink()
    eng = _engine(tmp_path, FakeVLM(RED_SEDAN, confirm_ok=False), flow_emit=sink)
    await eng.start_investigation("red sedan")
    await _feed(eng, "cam2", _colour_frame((25, 25, 230)), _vehicle_edge())
    cr = sink.of("search_confirm_result")
    assert len(cr) == 1 and cr[0]["confirmed"] is False and "rate_limited" in cr[0]["reason"]
    assert "search_match" not in sink.actions()
    await eng.close()

    # Low confidence
    sink2 = Sink()
    eng2 = _engine(tmp_path / "b", FakeVLM(RED_SEDAN, confirm={"match": True, "confidence": 0.3, "reason": "weak"}),
                   flow_emit=sink2)
    await eng2.start_investigation("red sedan")
    await _feed(eng2, "cam2", _colour_frame((25, 25, 230)), _vehicle_edge())
    cr2 = sink2.of("search_confirm_result")
    assert len(cr2) == 1 and cr2[0]["confirmed"] is False and cr2[0]["confidence"] == 0.3
    assert "search_match" not in sink2.actions()
    await eng2.close()


# --------------------------------------------------------------------------- text-only person BOLO + plates
@pytest.mark.asyncio
async def test_text_only_person_bolo_goes_through_confirmation(tmp_path: Path):
    sink = Sink()
    targets = [{"kind": "person", "color": "blue", "type": "person", "clothing": "blue jacket", "plate": None,
                "extra": "man in blue jacket"}]
    eng = _engine(tmp_path, FakeVLM(targets, confirm={"match": True, "confidence": 0.8, "reason": "Blue jacket."}),
                  flow_emit=sink)
    await eng.start_investigation("man in blue jacket")
    await _feed(eng, "cam1", _colour_frame((220, 90, 25)), _person_edge())
    acts = sink.actions()
    assert (_first_index(acts, "search_check") < _first_index(acts, "search_confirm_start")
            < _first_index(acts, "search_confirm_result") < _first_index(acts, "search_match"))
    assert sink.of("search_parsed")[0]["extra"]["target"] == "person"
    _check_envelope(sink.events)
    await eng.close()


@pytest.mark.asyncio
async def test_plate_search_emits_alpr_and_plate_ocr_checks(tmp_path: Path, monkeypatch):
    sink = Sink()
    targets = [{"kind": "vehicle", "color": None, "type": None, "clothing": None, "plate": "MH12AB1234",
                "extra": "plate MH12AB1234"}]
    eng = _engine(tmp_path, FakeVLM(targets), flow_emit=sink)
    monkeypatch.setattr(
        ls.SharedModelHub, "run_alpr",
        staticmethod(lambda frame: [{"plate": "MH12AB1284", "bbox": (20.0, 20.0, 300.0, 220.0), "confidence": 0.9}]),
    )
    await eng.start_investigation("plate MH12AB1234")
    await _feed(eng, "cam4", _colour_frame((25, 25, 230)), _vehicle_edge())
    kinds = [(e["extra"]["check"], e["extra"]["passed"]) for e in sink.of("search_check")]
    # second check may be throttled (<= 2/s); first must be the detector, and a match must follow
    assert kinds[0] == ("alpr", True)
    assert "search_match" in sink.actions()
    m = sink.of("search_match")[0]
    assert "edit distance 1" in m["thinking"]
    _check_envelope(sink.events)
    await eng.close()


# --------------------------------------------------------------------------- throttle & dedupe
def _fake_inv(inv_id: str) -> ls.ActiveInvestigationState:
    return ls.ActiveInvestigationState(
        id=inv_id, created="x", created_mono=0.0, status="active", query_text="q",
        parsed_targets={"targets": []}, reference_images=[],
    )


def _max_in_any_second(stamps_ms: list[int]) -> int:
    return max((sum(1 for u in stamps_ms if t <= u < t + 1000) for t in stamps_ms), default=0)


def test_search_check_throttle_at_most_two_per_second(tmp_path: Path, monkeypatch):
    sink = Sink()
    eng = _engine(tmp_path, FakeVLM(RED_SEDAN), flow_emit=sink)
    clock = {"ms": 1_000_000}
    monkeypatch.setattr(ls, "time", types.SimpleNamespace(monotonic=lambda: clock["ms"] / 1000.0))
    inv = _fake_inv("inv-throttle")
    stamps: list[int] = []
    for i in range(100):  # 10 s of simulated time, a passing check attempted every 100 ms
        clock["ms"] = 1_000_000 + i * 100
        before = len(sink.events)
        eng._flow_check(inv, "face", True, "cam1", 0.9)
        if len(sink.events) > before:
            stamps.append(clock["ms"])
    assert 18 <= len(stamps) <= 20, stamps
    assert _max_in_any_second(stamps) <= 2


def test_failed_checks_never_starve_a_passing_check(tmp_path: Path, monkeypatch):
    sink = Sink()
    eng = _engine(tmp_path, FakeVLM(RED_SEDAN), flow_emit=sink)
    clock = {"ms": 5_000_000}
    monkeypatch.setattr(ls, "time", types.SimpleNamespace(monotonic=lambda: clock["ms"] / 1000.0))
    inv = _fake_inv("inv-mix")
    stamps: list[int] = []
    for i in range(60):  # a failing check (new key each time, so no dedupe) every 100 ms for 6 s
        clock["ms"] = 5_000_000 + i * 100
        before = len(sink.events)
        eng._flow_check(inv, "reid", False, f"cam{i}", 0.1, dedupe="0")
        if len(sink.events) > before:
            stamps.append(clock["ms"])
        if i % 10 == 5:  # ... and a passing check 50 ms after every 10th failure attempt window
            clock["ms"] += 50
            before = len(sink.events)
            eng._flow_check(inv, "face", True, "cam1", 0.9)
            assert len(sink.events) == before + 1, f"passing check starved at i={i}"
            stamps.append(clock["ms"])
    assert _max_in_any_second(sorted(stamps)) <= 2
    assert len(sink.of("search_check")) == len(stamps)


def test_failed_check_dedupe_window(tmp_path: Path, monkeypatch):
    sink = Sink()
    eng = _engine(tmp_path, FakeVLM(RED_SEDAN), flow_emit=sink)
    clock = {"s": 100.0}
    monkeypatch.setattr(ls, "time", types.SimpleNamespace(monotonic=lambda: clock["s"]))
    inv = _fake_inv("inv-dedupe")
    for step in range(8):  # fails every second for 8 s on the same candidate key
        clock["s"] = 100.0 + step
        eng._flow_check(inv, "hsv_prefilter", False, "cam2", 0.02, dedupe="0")
    # t=0 emitted, suppressed until t>=5 -> emitted again at t=5
    assert len(sink.events) == 2
    # a different camera is a different candidate
    clock["s"] = 109.0
    eng._flow_check(inv, "hsv_prefilter", False, "cam3", 0.02, dedupe="0")
    assert len(sink.events) == 3


def test_thinking_is_truncated_to_600_with_ellipsis(tmp_path: Path):
    sink = Sink()
    eng = _engine(tmp_path, FakeVLM(RED_SEDAN), flow_emit=sink)
    eng._flow("inv-x", "search_parsed", thinking="a" * 2000)
    ev = sink.events[0]
    assert len(ev["thinking"]) == 600 and ev["thinking"].endswith("\u2026")
    eng._flow("inv-x", "search_parsed", thinking="short")
    assert sink.events[1]["thinking"] == "short"
    eng._flow("inv-x", "search_parsed", thinking="   ")
    assert "thinking" not in sink.events[2]


# --------------------------------------------------------------------------- parity / safety
async def _scenario(tmp_path: Path, flow_emit) -> dict[str, Any]:
    eng = _engine(tmp_path, FakeVLM(RED_SEDAN), flow_emit=flow_emit)
    published: list[tuple] = []
    orig = eng.event_bus.publish

    async def spy(ev: dict[str, Any]):
        published.append(tuple(ev.get(k) for k in
                               ("camera_id", "kind", "type", "severity", "confidence", "description", "model")))
        return await orig(ev)

    eng.event_bus.publish = spy  # type: ignore[method-assign]
    rec = await eng.start_investigation("red sedan")
    await _feed(eng, "cam2", _colour_frame((25, 25, 230)), _vehicle_edge())
    summary = eng.active_summary()
    details = await eng.get_investigation_details(rec["id"])
    stopped = await eng.stop_investigation(rec["id"])
    await eng.close()
    short = rec["id"][:8]  # descriptions embed a random id prefix; normalise before comparing runs
    published = [tuple(str(f).replace(short, "<id>") if isinstance(f, str) else f for f in row) for row in published]
    return {
        "record_keys": sorted(rec),
        "published": published,
        "match_count": (summary or {}).get("match_count"),
        "details_matches": [(m["camera_id"], m["kind"]) for m in (details or {}).get("matches", [])],
        "stopped_keys": sorted(stopped or {}),
        "stopped_status": (stopped or {}).get("status"),
    }


@pytest.mark.asyncio
async def test_flow_emit_none_parity(tmp_path: Path):
    plain = await _scenario(tmp_path / "plain", None)
    sink = Sink()
    flowed = await _scenario(tmp_path / "flowed", sink)
    assert plain == flowed
    assert plain["match_count"] == 1 and plain["published"], "scenario must actually produce a match"
    assert sink.events, "sink should have received events"


@pytest.mark.asyncio
async def test_raising_callback_never_breaks_search(tmp_path: Path):
    calls = {"n": 0}

    def boom(stage: str, action: str, **fields: Any) -> None:
        calls["n"] += 1
        raise RuntimeError("hub exploded")

    baseline = await _scenario(tmp_path / "base", None)
    result = await _scenario(tmp_path / "boom", boom)
    assert calls["n"] >= 6
    assert result == baseline


# --------------------------------------------------------------------------- status (additive keys)
@pytest.mark.asyncio
async def test_status_gets_last_thinking_and_last_step(tmp_path: Path):
    eng = _engine(tmp_path, FakeVLM(RED_SEDAN), flow_emit=None)  # status works even without a flow sink
    rec = await eng.start_investigation("red sedan")
    s0 = eng.active_summary()
    assert s0 is not None and s0["last_step"] == "parsed" and s0["last_thinking"].startswith("Query names")
    base_keys = {"id", "created", "status", "query_text", "parsed_targets", "reference_images", "match_count"}
    assert base_keys.issubset(s0)

    await _feed(eng, "cam2", _colour_frame((25, 25, 230)), _vehicle_edge())
    s1 = eng.active_summary()
    assert s1 is not None and s1["last_step"] == "matched"
    assert s1["last_thinking"].startswith("Crop shows a red four-door car")
    assert isinstance(s1["last_thinking"], str) and isinstance(s1["last_step"], str)

    det = await eng.get_investigation_details(rec["id"])
    assert det is not None and det["last_step"] == "matched" and det["match_count"] == 1
    await eng.close()


@pytest.mark.asyncio
async def test_has_candidate_records_camera_for_status(tmp_path: Path):
    eng = _engine(tmp_path, FakeVLM(RED_SEDAN), flow_emit=Sink())
    assert eng.has_candidate("cam2", _vehicle_edge()) is False  # no active investigation
    await eng.start_investigation("red sedan")
    assert eng.has_candidate("cam2", _vehicle_edge()) is True
    assert eng.has_candidate("cam3", EdgeSnapshot()) is False
    summary = eng.active_summary()
    assert summary is not None and summary["candidate_cameras"] == ["cam2"]
    await eng.close()


@pytest.mark.asyncio
async def test_replacing_an_investigation_emits_stopped_for_the_old_one(tmp_path: Path):
    sink = Sink()
    eng = _engine(tmp_path, FakeVLM(RED_SEDAN), flow_emit=sink)
    first = await eng.start_investigation("red sedan")
    second = await eng.start_investigation("red sedan again")
    stopped = sink.of("search_stopped")
    assert len(stopped) == 1
    assert stopped[0]["extra"]["investigation_id"] == first["id"]
    assert stopped[0]["extra"].get("superseded") is True
    started_ids = [e["extra"]["investigation_id"] for e in sink.of("search_started")]
    assert started_ids == [first["id"], second["id"]]
    await eng.close()


# --------------------------------------------------------------------------- end-to-end (MOCK=1 runtime)
def _runtime(tmp_path: Path, sink: Sink) -> ArgusRuntime:
    rt = ArgusRuntime(
        mock=True,
        db_path=tmp_path / "flow.db",
        evidence_dir=tmp_path / "evidence",
        auto_start_cameras=True,
    )
    # Agent 01 will wire hub.emit into the runtime; here we inject our own engine *before* cameras start so the
    # workers bind its has_candidate / on_camera_frame hooks.
    rt.search_engine = LiveSearchEngine(vlm=rt.vlm, event_bus=rt.event_bus, mock=True, flow_emit=sink)
    return rt


def test_e2e_vehicle_bolo_stream(tmp_path: Path):
    sink = Sink()
    app = create_app(_runtime(tmp_path, sink))
    with TestClient(app) as client:
        inv_id = client.post("/api/investigations", json={"query_text": "red sedan"}).json()["id"]
        deadline = time.time() + 5.0
        matched: set[str] = set()
        while time.time() < deadline and not {"cam2", "cam4"}.issubset(matched):
            matched = {e["camera_id"] for e in sink.of("search_match")}
            time.sleep(0.2)
        assert {"cam2", "cam4"}.issubset(matched), f"matches seen on {matched}"
        stop = client.post(f"/api/investigations/{inv_id}/stop")
        assert stop.status_code == 200 and stop.json()["status"] == "stopped"

    events = list(sink.events)
    acts = [e["action"] for e in events]
    _check_envelope(events)
    assert {e["extra"]["investigation_id"] for e in events} == {inv_id}
    assert (
        _first_index(acts, "search_started")
        < _first_index(acts, "search_parsed")
        < _first_index(acts, "search_check")
        < _first_index(acts, "search_confirm_start")
        < _first_index(acts, "search_confirm_result")
        < _first_index(acts, "search_match")
    )
    assert acts[-1] == "search_stopped"
    # per matched camera: confirm_start -> confirm_result -> match
    for cam in ("cam2", "cam4"):
        idx = {a: next(i for i, e in enumerate(events) if e["action"] == a and e.get("camera_id") == cam)
               for a in ("search_confirm_start", "search_confirm_result", "search_match")}
        assert idx["search_confirm_start"] < idx["search_confirm_result"] < idx["search_match"]
    assert all(e["confirmed"] is True for e in sink.of("search_match"))


def test_e2e_three_camera_suspect_stream(tmp_path: Path):
    sink = Sink()
    app = create_app(_runtime(tmp_path, sink))
    with TestClient(app) as client:
        res = client.post(
            "/api/investigations",
            json={"query_text": "suspect in blue jacket near entrance", "images": [_jpeg_data_url()]},
        )
        assert res.status_code == 200
        inv_id = res.json()["id"]
        deadline = time.time() + 6.0
        while time.time() < deadline and len({e["camera_id"] for e in sink.of("search_match")}) < 3:
            time.sleep(0.2)
        client.post(f"/api/investigations/{inv_id}/stop")

    events = list(sink.events)
    _check_envelope(events)
    assert {e["extra"]["investigation_id"] for e in events} == {inv_id}
    match_cams = [e["camera_id"] for e in sink.of("search_match")]
    assert match_cams[:3] == ["cam1", "cam3", "cam5"]
    acts = [e["action"] for e in events]
    assert _first_index(acts, "search_started") < _first_index(acts, "search_parsed") < _first_index(acts, "search_check")
    assert _first_index(acts, "search_check") < _first_index(acts, "search_match")
    # reference-photo person matching never uses the VLM confirmation stage
    assert "search_confirm_start" not in acts
    # every match is preceded by a passing face/reid check on the same camera (earlier real failures are fine)
    for cam in ("cam1", "cam3", "cam5"):
        ci = next(i for i, e in enumerate(events) if e["action"] == "search_check" and e.get("camera_id") == cam)
        mi = next(i for i, e in enumerate(events) if e["action"] == "search_match" and e.get("camera_id") == cam)
        assert ci < mi
        passed = [
            e for e in events[:mi]
            if e["action"] == "search_check" and e.get("camera_id") == cam and e["extra"]["passed"] is True
        ]
        assert passed and passed[-1]["extra"]["check"] in {"face", "reid"}
    assert acts[-1] == "search_stopped"


def test_e2e_existing_runtime_without_flow_emit_still_works(tmp_path: Path):
    """ArgusRuntime wires flow_hub.emit into LiveSearchEngine, and clearing flow_emit still works identically."""
    rt = ArgusRuntime(mock=True, db_path=tmp_path / "plain.db", evidence_dir=tmp_path / "ev", auto_start_cameras=True)
    assert rt.search_engine is not None
    assert rt.search_engine._flow_emit == rt.flow_hub.emit
    rt.search_engine._flow_emit = None
    app = create_app(rt)
    with TestClient(app) as client:
        inv = client.post("/api/investigations", json={"query_text": "red sedan"}).json()
        deadline = time.time() + 4.5
        cams: set[str] = set()
        while time.time() < deadline and not {"cam2", "cam4"}.issubset(cams):
            cams = {m["camera_id"] for m in client.get(f"/api/investigations/{inv['id']}").json()["matches"]}
            time.sleep(0.25)
        assert {"cam2", "cam4"}.issubset(cams)
        active = client.get("/api/investigations/active")  # route may not exist; shape check only if it does
        if active.status_code == 200 and isinstance(active.json(), dict) and active.json().get("active"):
            assert {"last_thinking", "last_step"}.issubset(active.json()["active"])
        client.post(f"/api/investigations/{inv['id']}/stop")
