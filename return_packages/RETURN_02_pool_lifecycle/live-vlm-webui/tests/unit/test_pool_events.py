"""AgentPool lifecycle events + LRU slot view (Agent 02). Uses fake registry/agents only."""

from __future__ import annotations

import threading
import time
from pathlib import Path

import pytest

from live_vlm_webui.argus.agents import BaseAgent
from live_vlm_webui.argus.memory_manager import MemoryManager
from live_vlm_webui.argus.pool import AgentPool
from live_vlm_webui.argus.registry import ModelRegistry, ModelSpec

MODELS = ["m1", "m2", "m3", "m4", "m5"]


class FakeAgent(BaseAgent):
    def __init__(self, spec, models_root, load_delay: threading.Event | None = None, fail=False):
        super().__init__(spec, models_root)
        self._gate = load_delay
        self._fail = fail

    def _load(self) -> None:
        if self._fail:
            raise RuntimeError("boom")

    def _infer(self, frame, ctx):  # pragma: no cover - unused
        return []

    def _unload(self) -> None:
        pass


class FixedMemory(MemoryManager):
    def get_safe_max_loaded(self, requested: int) -> int:  # never shrink in tests
        return requested

    def clean_memory_caches(self) -> None:
        pass


def _registry() -> ModelRegistry:
    specs = [ModelSpec(name=m, router_hint=m, kind="stub") for m in MODELS]
    specs.append(ModelSpec(name="stateful", router_hint="s", kind="stub", stateful=True))
    return ModelRegistry(specs)


class Rec:
    def __init__(self):
        self.events: list[tuple[str, str, dict]] = []
        self.lock = threading.Lock()

    def __call__(self, stage, action, **fields):
        with self.lock:
            self.events.append((stage, action, fields))

    def actions(self, *only):
        with self.lock:
            return [a for _, a, _ in self.events if not only or a in only]

    def of(self, action):
        with self.lock:
            return [f for _, a, f in self.events if a == action]


def make_pool(on_event=None, factory=None, max_loaded=3, **kw):
    kwargs = dict(
        registry=_registry(),
        models_root=Path("."),
        max_loaded=max_loaded,
        factory=factory or (lambda spec, root, kind: FakeAgent(spec, root)),
        memory_manager=FixedMemory(),
    )
    kwargs.update(kw)
    if on_event is not None:
        kwargs["on_event"] = on_event
    return AgentPool(**kwargs)


def fill(pool, models=("m1", "m2", "m3"), cam="c1", release=True):
    for m in models:
        assert pool.acquire(m, cam) is not None
        if release:
            pool.release(m, cam)


def test_default_construction_without_on_event():
    pool = make_pool()
    fill(pool)
    st = pool.status()
    assert st["max_loaded"] == 3 and st["spawned_total"] == 3
    assert st["loaded_count"] == 3
    assert set(st["loaded"]) == {"m1", "m2", "m3"}


def test_free_slot_event_order_and_fields():
    rec = Rec()
    pool = make_pool(rec)
    pool.acquire("m1", "c1")
    assert rec.actions() == ["spawn_start", "spawn_complete", "pinned"]
    for stage, _, _ in rec.events:
        assert stage == "pool"
    done = rec.of("spawn_complete")[0]
    assert done["model"] == "m1" and done["pool_key"] == "m1" and done["camera_id"] == "c1"
    assert done["latency_ms"] >= 0
    assert done["pool_snapshot"]["slots"][0]["state"] == "pinned"
    assert "victim_key" not in done  # no null placeholders


def test_full_pool_eviction_order_and_victim():
    rec = Rec()
    pool = make_pool(rec)
    fill(pool)
    rec.events.clear()
    assert pool.acquire("m4", "c1") is not None
    assert rec.actions() == [
        "spawn_start",
        "lru_evicting",
        "lru_evicted",
        "spawn_complete",
        "pinned",
    ]
    evicting = rec.of("lru_evicting")[0]
    assert evicting["model"] == "m4" and evicting["pool_key"] == "m4"
    assert evicting["victim_key"] == "m1" and evicting["victim_model"] == "m1"
    assert "pool full (3/3)" in evicting["reason"]
    evicted = rec.of("lru_evicted")[0]
    assert evicted["model"] == "m1" and evicted["pool_key"] == "m1"
    assert evicted["victim_key"] == "m1"
    assert "m1" not in evicted["pool_snapshot"]["loaded"]
    assert "m1" in evicting["pool_snapshot"]["loaded"]
    assert pool.status()["evicted_total"] == 1


def test_victim_is_oldest_unpinned_and_pinned_skipped():
    rec = Rec()
    pool = make_pool(rec)
    pool.acquire("m1", "c1")  # stays pinned (oldest)
    fill(pool, ("m2", "m3"))
    rec.events.clear()
    pool.acquire("m4", "c1")
    assert rec.of("lru_evicting")[0]["victim_key"] == "m2"
    assert set(pool.loaded()) == {"m1", "m3", "m4"}


def test_touch_reorders_lru():
    rec = Rec()
    pool = make_pool(rec)
    fill(pool)
    pool.touch("m1", "c1")  # m1 becomes MRU -> m2 is next victim
    rec.events.clear()
    pool.acquire("m4", "c1")
    assert rec.of("lru_evicting")[0]["victim_key"] == "m2"


def test_all_slots_pinned_spawn_failed():
    rec = Rec()
    pool = make_pool(rec)
    fill(pool, release=False)
    rec.events.clear()
    assert pool.acquire("m4", "c2") is None
    assert "lru_evicting" not in rec.actions()
    failed = rec.of("spawn_failed")
    assert len(failed) == 1 and failed[0]["reason"] == "all slots pinned"
    assert failed[0]["pool_key"] == "m4" and failed[0]["model"] == "m4"
    assert len(pool.loaded()) == 3
    # throttled: an immediate retry does not spam
    n = len(rec.events)
    assert pool.acquire("m4", "c2") is None
    assert len(rec.events) == n
    kinds = [t["kind"] for t in pool.status()["recent_transitions"]]
    assert kinds.count("spawn_failed") == 1


def test_load_failure_emits_spawn_failed_and_backoff():
    rec = Rec()
    pool = make_pool(
        rec, factory=lambda spec, root, kind: FakeAgent(spec, root, fail=(spec.name == "m1"))
    )
    assert pool.acquire("m1", "c1") is None
    assert rec.actions() == ["spawn_start", "spawn_failed"]
    assert "boom" in rec.of("spawn_failed")[0]["reason"]
    assert pool.loaded() == []
    assert pool.acquire("m1", "c1") is None  # backoff: no new events
    assert rec.actions() == ["spawn_start", "spawn_failed"]


def test_factory_exception_propagates_like_before_and_cleans_up():
    rec = Rec()

    def bad(spec, root, kind):
        raise ValueError("no factory")

    pool = make_pool(rec, factory=bad)
    with pytest.raises(ValueError):
        pool.acquire("m1", "c1")
    assert rec.actions() == ["spawn_start", "spawn_failed"]
    assert pool.status()["slots"] == []


def test_reuse_throttled_and_pin_events():
    rec = Rec()
    pool = make_pool(rec)
    pool.acquire("m1", "c1")
    rec.events.clear()
    for _ in range(5):
        pool.acquire("m1", "c1")  # same camera: no new pin, reuse throttled
    assert rec.actions("pinned") == []
    assert len(rec.actions("reuse")) == 1
    pool.acquire("m1", "c2")  # second camera pins the shared agent
    assert rec.actions("pinned") == ["pinned"]
    assert rec.of("pinned")[0]["camera_id"] == "c2"
    rec.events.clear()
    pool.release("m1", "c1")
    pool.release("m1", "c1")  # idempotent: second release emits nothing
    assert rec.actions() == ["unpinned"]
    up = rec.of("unpinned")[0]
    assert up["model"] == "m1" and up["pool_key"] == "m1" and up["camera_id"] == "c1"
    assert up["extra"]["lease_s"] >= 0


def test_stateful_key_format_and_model_name():
    rec = Rec()
    pool = make_pool(rec)
    pool.acquire("stateful", "cam9")
    done = rec.of("spawn_complete")[0]
    assert done["pool_key"] == "stateful@cam9"
    assert done["model"] == "stateful" and done["camera_id"] == "cam9"
    slot = pool.status()["slots"][0]
    assert slot["key"] == "stateful@cam9" and slot["model"] == "stateful"
    assert slot["camera_id"] == "cam9"


def test_idle_reaped_event():
    rec = Rec()
    pool = make_pool(rec, idle_ttl_s=0.05)
    fill(pool, ("m1", "m2"))
    pool.acquire("m3", "c1")  # pinned: must survive
    rec.events.clear()
    time.sleep(0.12)
    reaped = pool.reap_idle()
    assert set(reaped) == {"m1", "m2"}
    ev = rec.of("idle_reaped")
    assert {e["pool_key"] for e in ev} == {"m1", "m2"}
    assert ev[0]["reason"].startswith("idle > ")
    assert set(ev[0]["pool_snapshot"]["loaded"]) == {"m3"}
    assert [t["kind"] for t in pool.status()["recent_transitions"]].count("idle_reaped") == 2


def test_slots_order_and_lru_victim_flag():
    pool = make_pool()
    pool.acquire("m1", "c1")  # pinned
    fill(pool, ("m2", "m3"))
    slots = pool.status()["slots"]
    assert [s["key"] for s in slots] == ["m1", "m2", "m3"]
    assert [s["slot_index"] for s in slots] == [0, 1, 2]
    assert [s["lru_rank"] for s in slots] == [0, 1, 2]
    assert [s["state"] for s in slots] == ["pinned", "warm", "warm"]
    assert [s["is_lru_victim"] for s in slots] == [False, True, False]
    assert slots[0]["pins"] == ["c1"]
    pool.touch("m2", "c1")
    pool.touch("m2", "c1")
    slots = pool.status()["slots"]
    assert [s["key"] for s in slots] == ["m1", "m3", "m2"]
    assert slots[2]["infer_count"] == 2
    assert slots[1]["is_lru_victim"] is True
    for s in slots:
        assert s["load_ms"] is not None and s["age_s"] >= 0 and s["last_used_ago_s"] >= 0
        assert set(s) == {
            "slot_index", "lru_rank", "is_lru_victim", "key", "model", "camera_id",
            "state", "pins", "age_s", "last_used_ago_s", "load_ms", "infer_count",
        }  # fmt: skip


def test_loading_slot_visible_while_constructing():
    gate = threading.Event()
    entered = threading.Event()

    def slow_factory(spec, root, kind):
        entered.set()
        assert gate.wait(5)
        return FakeAgent(spec, root)

    pool = make_pool(factory=slow_factory)
    result = {}
    t = threading.Thread(target=lambda: result.setdefault("a", pool.acquire("m1", "c1")))
    t.start()
    assert entered.wait(5)
    st = pool.status()  # must not block while the agent is being constructed
    assert [(s["key"], s["state"]) for s in st["slots"]] == [("m1", "loading")]
    assert st["loaded_count"] == 0
    gate.set()
    t.join(5)
    assert result["a"] is not None
    assert [(s["key"], s["state"]) for s in pool.status()["slots"]] == [("m1", "pinned")]


def test_loading_slot_counts_toward_max_loaded_and_concurrent_same_key_single_spawn():
    gate = threading.Event()
    entered = threading.Event()
    built = []

    def slow_factory(spec, root, kind):
        built.append(spec.name)
        entered.set()
        assert gate.wait(5)
        return FakeAgent(spec, root)

    pool = make_pool(factory=slow_factory, max_loaded=1)
    out = []
    t1 = threading.Thread(target=lambda: out.append(pool.acquire("m1", "c1")))
    t1.start()
    assert entered.wait(5)
    t2 = threading.Thread(target=lambda: out.append(pool.acquire("m1", "c2")))  # same shared key
    t2.start()
    time.sleep(0.1)
    # a different model must be denied: the only slot is reserved by the in-flight spawn
    assert pool.acquire("m2", "c3") is None
    gate.set()
    t1.join(5)
    t2.join(5)
    assert built == ["m1"]
    assert all(a is not None for a in out) and out[0] is out[1]
    assert pool.status()["slots"][0]["pins"] == ["c1", "c2"]


def test_callback_raising_does_not_break_pool():
    def bad(stage, action, **fields):
        raise RuntimeError("subscriber exploded")

    pool = make_pool(bad)
    fill(pool)
    assert pool.acquire("m4", "c1") is not None
    pool.release("m4", "c1")
    pool.touch("m4", "c1")
    time.sleep(0.01)
    pool.idle_ttl_s = 0.001
    pool.reap_idle()
    assert pool.status()["spawned_total"] == 4


def test_callback_reentering_status_from_other_thread_does_not_deadlock():
    seen = []

    def reenter(stage, action, **fields):
        # emitted outside the pool lock: even a *different* thread can use the pool here
        box = []
        th = threading.Thread(target=lambda: box.append(pool.status()))
        th.start()
        th.join(2)
        assert not th.is_alive(), "pool lock held during emit"
        seen.append(action)
        pool.status()
        pool.loaded()

    pool = make_pool(reenter)
    fill(pool)
    pool.acquire("m4", "c1")
    pool.release("m4", "c1")
    assert "lru_evicted" in seen and "spawn_complete" in seen


def test_max_loaded_never_exceeded_under_concurrency():
    pool = make_pool(max_loaded=3)
    peak = []
    stop = threading.Event()

    def watcher():
        while not stop.is_set():
            st = pool.status()
            peak.append(len(st["slots"]))

    w = threading.Thread(target=watcher)
    w.start()

    def worker(i):
        for j in range(30):
            m = MODELS[(i + j) % len(MODELS)]
            if pool.acquire(m, f"c{i}") is not None:
                pool.touch(m, f"c{i}")
                pool.release(m, f"c{i}")

    ts = [threading.Thread(target=worker, args=(i,)) for i in range(4)]
    for t in ts:
        t.start()
    for t in ts:
        t.join(20)
    stop.set()
    w.join(5)
    assert max(peak) <= 3
    assert len(pool.loaded()) <= 3


def test_recent_transitions_bounded_and_shaped():
    pool = make_pool(max_loaded=1)
    for i in range(40):
        m = MODELS[i % 2]
        pool.acquire(m, "c1")
        pool.release(m, "c1")
    tr = pool.status()["recent_transitions"]
    assert len(tr) == 30
    assert {t["kind"] for t in tr} <= {"spawn", "lru_evicted", "idle_reaped", "spawn_failed"}
    spawn = next(t for t in reversed(tr) if t["kind"] == "spawn")
    assert set(spawn) == {
        "id", "ts", "kind", "model", "key", "camera_id",
        "victim_model", "victim_key", "reason", "load_ms",
    }  # fmt: skip
    assert spawn["victim_key"] is not None and spawn["load_ms"] is not None
    assert len({t["id"] for t in tr}) == 30


def test_behaviour_identical_with_and_without_on_event():
    def run(on_event):
        pool = make_pool(on_event)
        seq = []
        for m in ["m1", "m2", "m3", "m4", "m1", "m5"]:
            a = pool.acquire(m, "c1")
            seq.append((m, a is not None, tuple(pool.loaded())))
            pool.release(m, "c1")
        st = pool.status()
        return seq, st["spawned_total"], st["evicted_total"], st["loaded"]

    assert run(None) == run(Rec())
