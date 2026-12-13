"""AgentPool: spawn detection agents lazily, keep at most N loaded, evict the least-recently-used.

Rules
  * An agent is only loaded when some camera's router decision asks for it (lazy spawn).
  * Stateless models are shared by all cameras (one instance); stateful models (temporal buffers,
    trackers) get one instance per camera so streams never contaminate each other.
  * An agent pinned by a camera is never evicted. If the pool is full of pinned agents the request is
    denied (acquire returns None) instead of crashing - the camera simply runs without that model.
  * A failed load is remembered for `fail_backoff_s` so a broken model is not reloaded every route.

Observability (additive)
  * Pool key format: ``"<model>"`` for stateless (shared) models, ``"<model>@<camera_id>"`` for
    stateful (per-camera) models - see ``AgentPool.key``.
  * Optional ``on_event(stage, action, **fields)`` callback receives lifecycle events (stage="pool").
    Events are collected while the pool lock is held and emitted only after it is released; the
    callback may raise or re-enter the pool without any effect on pool behaviour.
  * ``status()`` additionally exposes an ordered LRU->MRU ``slots`` view and ``recent_transitions``.
"""

from __future__ import annotations

import logging
import threading
import time
import uuid
from collections import OrderedDict, deque
from collections.abc import Callable
from datetime import datetime
from pathlib import Path
from typing import Any

from .agents import BaseAgent, create_agent
from .memory_manager import MemoryManager
from .registry import ModelRegistry

log = logging.getLogger("argus.pool")

FlowEmit = Callable[..., None]  # on_event(stage: str, action: str, **fields) -> None

_REUSE_THROTTLE_S = 1.0
_FAIL_THROTTLE_S = 1.0
_TRANSITIONS_MAX = 30


def _now_iso() -> str:
    return datetime.now().astimezone().isoformat(timespec="milliseconds")


def _camera_of(key: str) -> str | None:
    return key.split("@", 1)[1] if "@" in key else None


def _model_of(key: str) -> str:
    return key.split("@", 1)[0]


class _Entry:
    __slots__ = (
        "agent",
        "camera_id",
        "created_at",
        "failed",
        "infer_count",
        "last_used",
        "load_ms",
        "model",
        "pin_times",
        "pins",
        "ready",
    )

    def __init__(self, agent: BaseAgent, model: str = "", camera_id: str | None = None):
        self.agent = agent
        self.model = model
        self.camera_id = camera_id
        self.pins: set[str] = set()
        self.pin_times: dict[str, float] = {}
        now = time.monotonic()
        self.created_at = now
        self.last_used = now
        self.ready = threading.Event()
        self.failed = False
        self.load_ms: float | None = None
        self.infer_count = 0


class AgentPool:
    def __init__(
        self,
        registry: ModelRegistry,
        models_root: Path,
        max_loaded: int = 3,
        idle_ttl_s: float = 90.0,
        force_kind: str | None = None,
        fail_backoff_s: float = 30.0,
        factory: Callable[..., BaseAgent] = create_agent,
        memory_manager: MemoryManager | None = None,
        *,
        on_event: FlowEmit | None = None,
    ):
        self.registry = registry
        self.models_root = Path(models_root)
        self.max_loaded = max_loaded
        self.idle_ttl_s = idle_ttl_s
        self.force_kind = force_kind
        self.fail_backoff_s = fail_backoff_s
        self._factory = factory
        self.memory_manager = memory_manager or MemoryManager()
        self._on_event = on_event
        self._entries: OrderedDict[str, _Entry] = OrderedDict()  # LRU order: oldest first
        # in-flight spawns whose agent object is still being constructed (not yet in _entries)
        self._loading: dict[str, dict[str, Any]] = {}
        self._failed_until: dict[str, float] = {}
        self._transitions: deque[dict] = deque(maxlen=_TRANSITIONS_MAX)
        self._reuse_last: dict[str, float] = {}
        self._fail_last: dict[str, float] = {}
        self._last_victim_for: dict[str, dict] = {}  # incoming key -> victim it displaced
        self._lock = threading.RLock()
        self.spawn_count = 0
        self.evict_count = 0

    # -- keys ------------------------------------------------------------------------------
    def key(self, model: str, camera_id: str) -> str:
        return f"{model}@{camera_id}" if self.registry.get(model).stateful else model

    # -- event plumbing --------------------------------------------------------------------
    def _emit(self, action: str, **fields: Any) -> None:
        cb = self._on_event
        if cb is None:
            return
        try:
            cb("pool", action, **{k: v for k, v in fields.items() if v is not None})
        except Exception as e:  # a subscriber must never break the pool
            log.debug("pool on_event(%s) raised: %s", action, e)

    def _flush(self, events: list[tuple[str, dict]]) -> None:
        """Emit collected events. Must be called WITHOUT holding the pool lock."""
        for action, fields in events:
            self._emit(action, **fields)

    def _record(self, kind: str, model: str, key: str, camera_id: str | None, **extra: Any) -> None:
        """Caller holds the lock."""
        rec: dict[str, Any] = {
            "id": uuid.uuid4().hex[:12],
            "ts": _now_iso(),
            "kind": kind,
            "model": model,
            "key": key,
            "camera_id": camera_id,
            "victim_model": extra.get("victim_model"),
            "victim_key": extra.get("victim_key"),
            "reason": extra.get("reason"),
            "load_ms": extra.get("load_ms"),
        }
        self._transitions.append(rec)

    # -- public API ------------------------------------------------------------------------
    def acquire(self, model: str, camera_id: str) -> BaseAgent | None:
        """Return a loaded agent for (model, camera) and pin it to the camera, or None if unavailable."""
        key = self.key(model, camera_id)
        spec_name = self.registry.get(model).name
        while True:
            events: list[tuple[str, dict]] = []
            wait_for: threading.Event | None = None
            entry: _Entry | None = None
            loader = False
            first_pin = False
            denied = False
            ctx: dict[str, Any] = {
                "events": events,
                "model": spec_name,
                "camera_id": camera_id,
                "victims": [],
            }
            with self._lock:
                now = time.monotonic()
                if self._failed_until.get(key, 0) > now:
                    return None
                entry = self._entries.get(key)
                if entry is None:
                    pending = self._loading.get(key)
                    if pending is not None:
                        wait_for = pending["done"]  # another thread is constructing it
                    else:
                        events.append(
                            (
                                "spawn_start",
                                {"model": spec_name, "pool_key": key, "camera_id": camera_id},
                            )
                        )
                        if not self._make_room(key, ctx):
                            log.warning(
                                "pool full of pinned agents; cannot spawn %s for %s",
                                model,
                                camera_id,
                            )
                            last = self._fail_last.get(key, 0.0)
                            if now - last >= _FAIL_THROTTLE_S:
                                self._fail_last[key] = now
                                self._record(
                                    "spawn_failed",
                                    spec_name,
                                    key,
                                    camera_id,
                                    reason="all slots pinned",
                                )
                                events.append(
                                    (
                                        "spawn_failed",
                                        {
                                            "model": spec_name,
                                            "pool_key": key,
                                            "camera_id": camera_id,
                                            "reason": "all slots pinned",
                                            "pool_snapshot": self._status_locked(),
                                        },
                                    )
                                )
                            elif len(events) == 1:  # throttled and nothing else happened
                                events.clear()
                            denied = True
                            self._last_victim_for.pop(key, None)
                        else:
                            self._loading[key] = {
                                "since": now,
                                "model": spec_name,
                                "camera_id": camera_id,
                                "done": threading.Event(),
                            }
                            loader = True
                else:
                    loader = False
                    first_pin = not entry.pins
                    if camera_id not in entry.pins:
                        entry.pins.add(camera_id)
                        entry.pin_times[camera_id] = now
                        newly_pinned = True
                    else:
                        newly_pinned = False
                    entry.last_used = now
                    self._entries.move_to_end(key)
                    if now - self._reuse_last.get(key, 0.0) >= _REUSE_THROTTLE_S:
                        self._reuse_last[key] = now
                        events.append(
                            (
                                "reuse",
                                {"model": spec_name, "pool_key": key, "camera_id": camera_id},
                            )
                        )
                    if newly_pinned:
                        events.append(
                            (
                                "pinned",
                                {"model": spec_name, "pool_key": key, "camera_id": camera_id},
                            )
                        )
            # ---- lock released -------------------------------------------------------
            if denied:
                self._flush(events)
                return None
            if wait_for is not None:
                wait_for.wait(timeout=60)
                continue  # re-evaluate: entry now exists (or spawn failed)
            self._flush(events)
            if loader:
                break
            # existing entry: wait for a concurrent load to finish
            assert entry is not None
            entry.ready.wait(timeout=60)  # another camera is loading the same model
            if entry.failed or not entry.agent.loaded:
                return None
            if first_pin and self.registry.get(model).stateful:
                entry.agent.reset()  # stale temporal state from a previous activation
            return entry.agent

        # ---- we own the spawn -------------------------------------------------------------
        return self._spawn(key, model, spec_name, camera_id)

    def _spawn(self, key: str, model: str, spec_name: str, camera_id: str) -> BaseAgent | None:
        with self._lock:
            reservation = self._loading[key]
        done: threading.Event = reservation["done"]
        try:
            agent = self._factory(self.registry.get(model), self.models_root, self.force_kind)
        except BaseException as e:
            with self._lock:
                self._loading.pop(key, None)
                self._last_victim_for.pop(key, None)
                reason = f"factory failed: {e}"[:200]
                self._record("spawn_failed", spec_name, key, camera_id, reason=reason)
                ev = (
                    "spawn_failed",
                    {
                        "model": spec_name,
                        "pool_key": key,
                        "camera_id": camera_id,
                        "reason": reason,
                        "pool_snapshot": self._status_locked(),
                    },
                )
            done.set()
            self._flush([ev])
            raise
        with self._lock:
            entry = _Entry(agent, model=spec_name, camera_id=_camera_of(key))
            now = time.monotonic()
            entry.pins.add(camera_id)
            entry.pin_times[camera_id] = now
            self._entries[key] = entry
            self._entries.move_to_end(key)
            self._loading.pop(key, None)
        done.set()

        t0 = time.perf_counter()
        try:
            entry.agent.load()
        except Exception as e:
            log.error("SPAWN FAILED %s: %s", key, e)
            with self._lock:
                entry.failed = True
                if self._entries.get(key) is entry:
                    self._entries.pop(key, None)
                self._last_victim_for.pop(key, None)
                self._failed_until[key] = time.monotonic() + self.fail_backoff_s
                reason = f"load failed: {e}"[:200]
                self._record("spawn_failed", spec_name, key, camera_id, reason=reason)
                ev = (
                    "spawn_failed",
                    {
                        "model": spec_name,
                        "pool_key": key,
                        "camera_id": camera_id,
                        "reason": reason,
                        "pool_snapshot": self._status_locked(),
                    },
                )
            entry.ready.set()
            self._flush([ev])
            return None
        load_ms = (time.perf_counter() - t0) * 1000
        with self._lock:
            self.spawn_count += 1
            entry.load_ms = load_ms
            entry.ready.set()
            last_victim = self._last_victim_for.pop(key, None)
            self._record(
                "spawn",
                spec_name,
                key,
                camera_id,
                victim_model=(last_victim or {}).get("model"),
                victim_key=(last_victim or {}).get("key"),
                reason=(last_victim or {}).get("reason"),
                load_ms=round(load_ms, 1),
            )
            snap = self._status_locked()
            loaded_now = list(self._entries)
        log.info("SPAWN %s (%.0f ms) loaded=%s", key, load_ms, loaded_now)
        self._flush(
            [
                (
                    "spawn_complete",
                    {
                        "model": spec_name,
                        "pool_key": key,
                        "camera_id": camera_id,
                        "latency_ms": round(load_ms, 1),
                        "pool_snapshot": snap,
                    },
                ),
                ("pinned", {"model": spec_name, "pool_key": key, "camera_id": camera_id}),
            ]
        )
        return entry.agent

    def release(self, model: str, camera_id: str) -> None:
        """Unpin. The agent stays warm (cheap re-activation) until evicted or idle-reaped."""
        key = self.key(model, camera_id)
        events: list[tuple[str, dict]] = []
        with self._lock:
            entry = self._entries.get(key)
            if entry:
                was_pinned = camera_id in entry.pins
                entry.pins.discard(camera_id)
                t_pin = entry.pin_times.pop(camera_id, None)
                entry.last_used = time.monotonic()
                if was_pinned:
                    fields: dict[str, Any] = {
                        "model": entry.model or _model_of(key),
                        "pool_key": key,
                        "camera_id": camera_id,
                    }
                    if t_pin is not None:
                        fields["extra"] = {"lease_s": round(time.monotonic() - t_pin, 2)}
                    events.append(("unpinned", fields))
        self._flush(events)

    def touch(self, model: str, camera_id: str) -> None:
        key = self.key(model, camera_id)
        with self._lock:
            entry = self._entries.get(key)
            if entry:
                entry.last_used = time.monotonic()
                entry.infer_count += 1
                self._entries.move_to_end(key)

    def reap_idle(self) -> list[str]:
        """Unload unpinned agents idle for longer than idle_ttl_s."""
        now = time.monotonic()
        events: list[tuple[str, dict]] = []
        with self._lock:
            stale = [
                k
                for k, e in self._entries.items()
                if not e.pins and e.ready.is_set() and now - e.last_used > self.idle_ttl_s
            ]
            victims = [(k, self._entries.pop(k)) for k in stale]
            reason = f"idle > {self.idle_ttl_s:g}s"
            for k, e in victims:
                self._reuse_last.pop(k, None)
                self._record("idle_reaped", e.model or _model_of(k), k, e.camera_id, reason=reason)
            snap = self._status_locked() if victims else None
        for k, e in victims:
            self._unload(k, e, "idle")
            events.append(
                (
                    "idle_reaped",
                    {
                        "model": e.model or _model_of(k),
                        "pool_key": k,
                        "camera_id": e.camera_id,
                        "reason": reason,
                        "pool_snapshot": snap,
                    },
                )
            )
        self._flush(events)
        return [k for k, _ in victims]

    def loaded(self) -> list[str]:
        with self._lock:
            return list(self._entries)

    def status(self) -> dict:
        with self._lock:
            return self._status_locked()

    def _status_locked(self) -> dict:
        """Caller holds the lock."""
        now = time.monotonic()
        slots: list[dict] = []
        victim_marked = False
        for key, e in self._entries.items():
            loading = not e.ready.is_set()
            is_victim = False
            if not victim_marked and not e.pins and not loading:
                is_victim = victim_marked = True
            idx = len(slots)
            slots.append(
                {
                    "slot_index": idx,
                    "lru_rank": idx,
                    "is_lru_victim": is_victim,
                    "key": key,
                    "model": e.model or _model_of(key),
                    "camera_id": _camera_of(key),
                    "state": "loading" if loading else ("pinned" if e.pins else "warm"),
                    "pins": sorted(e.pins),
                    "age_s": round(now - e.created_at, 2),
                    "last_used_ago_s": round(now - e.last_used, 2),
                    "load_ms": None if e.load_ms is None else round(e.load_ms, 1),
                    "infer_count": e.infer_count,
                }
            )
        for key, info in self._loading.items():  # agent object still being constructed
            if key in self._entries:
                continue
            idx = len(slots)
            slots.append(
                {
                    "slot_index": idx,
                    "lru_rank": idx,
                    "is_lru_victim": False,
                    "key": key,
                    "model": info["model"],
                    "camera_id": _camera_of(key),
                    "state": "loading",
                    "pins": [],
                    "age_s": round(now - info["since"], 2),
                    "last_used_ago_s": round(now - info["since"], 2),
                    "load_ms": None,
                    "infer_count": 0,
                }
            )
        return {
            "max_loaded": self.max_loaded,
            "loaded": {k: sorted(e.pins) for k, e in self._entries.items()},
            "loaded_count": len(self._entries),
            "spawned_total": self.spawn_count,
            "evicted_total": self.evict_count,
            "slots": slots,
            "recent_transitions": list(self._transitions),
        }

    def shutdown(self) -> None:
        with self._lock:
            victims = list(self._entries.items())
            self._entries.clear()
        for k, e in victims:
            self._unload(k, e, "shutdown")

    # -- internals -------------------------------------------------------------------------
    def _make_room(self, new_key: str, ctx: dict[str, Any] | None = None) -> bool:
        """Caller holds the lock. Evict LRU unpinned entries until there is a free slot.

        ``ctx`` (optional) carries the incoming model/camera and an ``events`` list that receives
        ``lru_evicting`` / ``lru_evicted`` in order; the caller emits them after releasing the lock.
        """
        effective_max = self.max_loaded
        if self.memory_manager:
            effective_max = self.memory_manager.get_safe_max_loaded(self.max_loaded)
        while len(self._entries) + len(self._loading) >= effective_max:
            victim = next(
                (k for k, e in self._entries.items() if not e.pins and e.ready.is_set()), None
            )
            if victim is None:
                return False
            used = len(self._entries) + len(self._loading)
            v_entry = self._entries[victim]
            v_model = v_entry.model or _model_of(victim)
            reason = f"pool full ({used}/{effective_max}); LRU unpinned victim"
            if ctx is not None:
                ctx["events"].append(
                    (
                        "lru_evicting",
                        {
                            "model": ctx["model"],
                            "pool_key": new_key,
                            "camera_id": ctx["camera_id"],
                            "victim_key": victim,
                            "victim_model": v_model,
                            "reason": reason,
                            "pool_snapshot": self._status_locked(),
                        },
                    )
                )
            entry = self._entries.pop(victim)
            self._reuse_last.pop(victim, None)
            self.evict_count += 1
            # unload outside of long critical sections is nicer, but unload is fast and this keeps
            # the slot accounting exact (GPU memory is freed before the replacement loads).
            self._unload(victim, entry, f"evicted for {new_key}")
            if ctx is not None:
                self._record(
                    "lru_evicted",
                    v_model,
                    victim,
                    entry.camera_id,
                    victim_model=v_model,
                    victim_key=victim,
                    reason=reason,
                )
                self._last_victim_for[new_key] = {"model": v_model, "key": victim, "reason": reason}
                ctx["events"].append(
                    (
                        "lru_evicted",
                        {
                            "model": v_model,
                            "pool_key": victim,
                            "camera_id": entry.camera_id,
                            "victim_key": victim,
                            "victim_model": v_model,
                            "reason": reason,
                            "pool_snapshot": self._status_locked(),
                        },
                    )
                )
        return True

    def _unload(self, key: str, entry: _Entry, why: str) -> None:
        try:
            with entry.agent.lock:
                entry.agent.unload()
            log.info("UNLOAD %s (%s)", key, why)
            if self.memory_manager:
                self.memory_manager.clean_memory_caches()
        except Exception as e:  # unload must never take the pool down
            log.error("UNLOAD FAILED %s: %s", key, e)
