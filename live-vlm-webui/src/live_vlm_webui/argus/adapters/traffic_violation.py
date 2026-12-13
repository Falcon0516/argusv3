"""Traffic violation live monitoring adapter (stop line crossing, wrong-way driving)."""

from __future__ import annotations

import logging
from collections import defaultdict, deque

import numpy as np

from ..agents.base import AgentError, BaseAgent
from ..schemas import Detection, FrameContext

log = logging.getLogger("argus.adapters.traffic_violation")

VEHICLE_CLASSES = {2, 3, 5, 7}


class TrafficViolationLiveAgent(BaseAgent):
    """Adapter for live traffic violation monitoring (stop line & lane trajectory)."""

    def _load(self) -> None:
        from ..edge_yolo import SharedModelHub

        SharedModelHub.get_yolo_n()
        self._conf = float(self.spec.options.get("conf", 0.35))
        self._stop_line_ratio = float(self.spec.options.get("stop_line_y_ratio", 0.65))
        self._expected_flow = self.spec.options.get("expected_flow")  # Optional: "down" | "up"
        self._next_id = 1
        self._track_history: dict[int, deque] = defaultdict(lambda: deque(maxlen=10))
        self._flagged_tracks: set[int] = set()

    def _infer(self, frame: np.ndarray, ctx: FrameContext) -> list[Detection]:
        import time
        from ..edge_yolo import SharedModelHub

        res = SharedModelHub.predict_yolo_n(frame, conf=self._conf)
        if not res or res.boxes is None:
            return []

        h, _w = frame.shape[:2]
        stop_line_y = h * self._stop_line_ratio
        now = (ctx.timestamp if ctx is not None else None) or time.time()

        boxes = res.boxes.xyxy.cpu().numpy()
        classes = res.boxes.cls.cpu().numpy()

        # Prune expired vehicle tracks
        for tid in [k for k, q in self._track_history.items() if q and now - q[-1][0] > 3.0]:
            self._track_history.pop(tid, None)

        detections = []
        used_tracks: set[int] = set()
        for box, cls_id in zip(boxes, classes):
            if int(cls_id) not in VEHICLE_CLASSES:
                continue

            cx = float((box[0] + box[2]) / 2.0)
            cy = float((box[1] + box[3]) / 2.0)

            best_tid = None
            best_dist = 95.0
            for tid, hist in self._track_history.items():
                if tid in used_tracks or not hist:
                    continue
                _lt, lx, ly = hist[-1]
                d = ((cx - lx) ** 2 + (cy - ly) ** 2) ** 0.5
                if d < best_dist:
                    best_dist = d
                    best_tid = tid

            if best_tid is None:
                best_tid = self._next_id
                self._next_id += 1
            used_tracks.add(best_tid)
            self._track_history[best_tid].append((now, cx, cy))

            if best_tid in self._flagged_tracks:
                continue

            if len(self._track_history[best_tid]) >= 3:
                pts_y = [p[2] for p in self._track_history[best_tid]]
                dy = pts_y[-1] - pts_y[0]
                if pts_y[0] < stop_line_y <= pts_y[-1]:
                    self._flagged_tracks.add(best_tid)
                    detections.append(
                        Detection(
                            "traffic_violation",
                            0.90,
                            tuple(float(v) for v in box),
                            {"violation": "stop_line_crossing", "tracker_id": best_tid},
                        )
                    )
                elif (
                    (self._expected_flow == "down" and dy < -35.0)
                    or (self._expected_flow == "up" and dy > 35.0)
                ):
                    self._flagged_tracks.add(best_tid)
                    detections.append(
                        Detection(
                            "traffic_violation",
                            0.85,
                            tuple(float(v) for v in box),
                            {"violation": "wrong_way", "tracker_id": best_tid},
                        )
                    )

        return detections

    def reset(self) -> None:
        self._next_id = 1
        self._track_history.clear()
        self._flagged_tracks.clear()

    def _unload(self) -> None:
        self.reset()
