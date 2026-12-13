"""Person tracking live adapter."""

from __future__ import annotations

import logging

import numpy as np

from ..agents.base import AgentError, BaseAgent
from ..schemas import Detection, FrameContext

log = logging.getLogger("argus.adapters.person_tracking")

PERSON_CLASS = 0


class PersonTrackingAgent(BaseAgent):
    """Adapter for multi-person tracking with persistent IDs."""

    def _load(self) -> None:
        from ..edge_yolo import SharedModelHub

        SharedModelHub.get_yolo_n()
        self._conf = float(self.spec.options.get("conf", 0.35))
        self._next_id = 1
        self._tracks: dict[int, tuple[float, float, float]] = {}
        self._active_tracks: set[int] = set()

    def _infer(self, frame: np.ndarray, ctx: FrameContext) -> list[Detection]:
        import time
        from ..edge_yolo import SharedModelHub

        res = SharedModelHub.predict_yolo_n(frame, conf=self._conf)
        if not res or res.boxes is None:
            return []

        now = (ctx.timestamp if ctx is not None else None) or time.time()
        boxes = res.boxes.xyxy.cpu().numpy()
        classes = res.boxes.cls.cpu().numpy()
        confs = res.boxes.conf.cpu().numpy()

        for tid in [k for k, (ts, _, _) in self._tracks.items() if now - ts > 3.0]:
            self._tracks.pop(tid, None)

        detections = []
        used: set[int] = set()
        for box, cls_id, conf in zip(boxes, classes, confs):
            if int(cls_id) != PERSON_CLASS:
                continue
            cx = float((box[0] + box[2]) / 2.0)
            cy = float((box[1] + box[3]) / 2.0)

            best_tid = None
            best_dist = 95.0
            for tid, (_ts, lx, ly) in self._tracks.items():
                if tid in used:
                    continue
                d = ((cx - lx) ** 2 + (cy - ly) ** 2) ** 0.5
                if d < best_dist:
                    best_dist = d
                    best_tid = tid

            if best_tid is None:
                best_tid = self._next_id
                self._next_id += 1
            used.add(best_tid)
            self._tracks[best_tid] = (now, cx, cy)
            self._active_tracks.add(best_tid)

            detections.append(
                Detection(
                    "person",
                    float(conf),
                    tuple(float(v) for v in box),
                    {"track_id": int(best_tid)},
                )
            )

        return detections

    def reset(self) -> None:
        self._next_id = 1
        self._tracks.clear()
        self._active_tracks.clear()

    def _unload(self) -> None:
        self.reset()
