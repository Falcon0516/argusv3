"""AgentFlowHub — real-time, thread-safe flow bus for the Agent Arena (CONTRACT §3.1).

`emit()` may be called from ThreadPoolExecutor threads *and* from the event-loop thread.
It never blocks and never raises. Flow events never touch EventBus / SQLite.
"""

from __future__ import annotations

import asyncio
import collections
import logging
import threading
import uuid
from datetime import datetime
from typing import Any, Callable

log = logging.getLogger("argus.agent_flow")

FlowEmit = Callable[..., None]

THINKING_MAX = 600
_TRANSITION_KINDS = {
    "spawn_complete": "spawn",
    "lru_evicted": "lru_evicted",
    "idle_reaped": "idle_reaped",
    "spawn_failed": "spawn_failed",
}


def _now_iso() -> str:
    return datetime.now().astimezone().isoformat(timespec="milliseconds")


def _truncate(text: Any, limit: int = THINKING_MAX) -> str:
    s = str(text)
    if len(s) <= limit:
        return s
    return s[: limit - 1].rstrip() + "…"


class AgentFlowHub:
    def __init__(self, ring_size: int = 500, transitions_size: int = 100) -> None:
        self._ring: collections.deque[dict[str, Any]] = collections.deque(maxlen=max(1, ring_size))
        self._transitions: collections.deque[dict[str, Any]] = collections.deque(
            maxlen=max(1, transitions_size)
        )
        self._lock = threading.Lock()
        self._seq = 0
        self._subscribers: set[asyncio.Queue] = set()
        self._loop: asyncio.AbstractEventLoop | None = None
        self._loop_thread_id: int | None = None

    # ------------------------------------------------------------------ loop binding
    def bind_loop(self, loop: asyncio.AbstractEventLoop) -> None:
        """Call from the event-loop thread (ArgusRuntime.start())."""
        self._loop = loop
        self._loop_thread_id = threading.get_ident()

    # ------------------------------------------------------------------ emit
    def emit(self, stage: str, action: str, **fields: Any) -> dict[str, Any] | None:
        try:
            ev: dict[str, Any] = {k: v for k, v in fields.items() if v is not None}
            if "thinking" in ev:
                ev["thinking"] = _truncate(ev["thinking"])
            ev["stage"] = stage
            ev["action"] = action
            ev["id"] = str(uuid.uuid4())
            ev["ts"] = _now_iso()
            with self._lock:
                self._seq += 1
                ev["seq"] = self._seq
                self._ring.append(ev)
                tr = self._derive_transition(ev)
                if tr is not None:
                    self._transitions.append(tr)
                subs = list(self._subscribers)
            if subs:
                self._deliver(subs, ev)
            return ev
        except Exception as e:  # never raise
            try:
                log.debug("AgentFlowHub.emit failed: %s", e)
            except Exception:
                pass
            return None

    @staticmethod
    def _derive_transition(ev: dict[str, Any]) -> dict[str, Any] | None:
        if ev.get("stage") != "pool":
            return None
        kind = _TRANSITION_KINDS.get(ev.get("action", ""))
        if kind is None:
            return None
        model = ev.get("model") or ev.get("victim_model") or ""
        key = ev.get("pool_key") or ev.get("victim_key") or model
        tr: dict[str, Any] = {
            "id": ev["id"],
            "ts": ev["ts"],
            "kind": kind,
            "model": model,
            "key": key,
            "camera_id": ev.get("camera_id"),
        }
        if ev.get("victim_model"):
            tr["victim_model"] = ev["victim_model"]
        if ev.get("victim_key"):
            tr["victim_key"] = ev["victim_key"]
        if ev.get("reason"):
            tr["reason"] = ev["reason"]
        if ev.get("latency_ms") is not None and kind == "spawn":
            tr["load_ms"] = ev["latency_ms"]
        return tr

    # ------------------------------------------------------------------ delivery
    @staticmethod
    def _put_drop_oldest(q: asyncio.Queue, ev: dict[str, Any]) -> None:
        """Runs on the event-loop thread only."""
        try:
            if q.full():
                try:
                    q.get_nowait()
                except asyncio.QueueEmpty:
                    pass
            q.put_nowait(ev)
        except Exception:
            pass

    def _deliver_on_loop(self, subs: list[asyncio.Queue], ev: dict[str, Any]) -> None:
        for q in subs:
            self._put_drop_oldest(q, ev)

    def _deliver(self, subs: list[asyncio.Queue], ev: dict[str, Any]) -> None:
        loop = self._loop
        if loop is None:
            return
        if threading.get_ident() == self._loop_thread_id:
            self._deliver_on_loop(subs, ev)
            return
        try:
            loop.call_soon_threadsafe(self._deliver_on_loop, subs, ev)
        except RuntimeError:
            pass  # loop closed

    # ------------------------------------------------------------------ queries
    def history(
        self, limit: int = 150, camera: str | None = None, stage: str | None = None
    ) -> list[dict[str, Any]]:
        with self._lock:
            items = list(self._ring)
        if camera:
            items = [e for e in items if e.get("camera_id") == camera]
        if stage:
            items = [e for e in items if e.get("stage") == stage]
        limit = max(0, int(limit))
        return items[-limit:] if limit else []

    def transitions(self, limit: int = 30) -> list[dict[str, Any]]:
        with self._lock:
            items = list(self._transitions)
        limit = max(0, int(limit))
        return items[-limit:] if limit else []

    # ------------------------------------------------------------------ subscribers
    def subscribe(self) -> "asyncio.Queue[dict[str, Any]]":
        q: asyncio.Queue[dict[str, Any]] = asyncio.Queue(maxsize=1000)
        with self._lock:
            self._subscribers.add(q)
        return q

    def unsubscribe(self, q: Any) -> None:
        with self._lock:
            self._subscribers.discard(q)
