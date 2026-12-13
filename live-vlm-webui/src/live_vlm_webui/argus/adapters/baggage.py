"""Unattended baggage detection adapter."""

from __future__ import annotations

import logging
import math

import numpy as np

from ..agents.base import AgentError, BaseAgent
from ..schemas import Detection, FrameContext

log = logging.getLogger("argus.adapters.baggage")

PERSON_CLASS = 0
BAG_CLASSES = {24: "backpack", 26: "handbag", 28: "suitcase"}


def _centre(box):
    return ((box[0] + box[2]) / 2, (box[1] + box[3]) / 2)


def _distance(box1, box2):
    c1 = _centre(box1)
    c2 = _centre(box2)
    return math.sqrt((c2[0] - c1[0]) ** 2 + (c2[1] - c1[1]) ** 2)


class BaggageAgent(BaseAgent):
    """Adapter for unattended baggage, backpack, and luggage detection."""

    def _load(self) -> None:
        from ..edge_yolo import SharedModelHub

        SharedModelHub.get_yolo_n()
        self._conf = float(self.spec.options.get("conf", 0.35))
        self._dist_threshold = float(self.spec.options.get("distance_threshold", 150.0))
        self._min_unattended_frames = int(self.spec.options.get("min_unattended_frames", 3))
        self._next_bag_id = 1
        self._bag_tracks: dict[int, tuple[float, float, float]] = {}  # bag_id -> (ts, cx, cy)
        self._unattended_count: dict[int, int] = {}

    def _infer(self, frame: np.ndarray, ctx: FrameContext) -> list[Detection]:
        import time
        from ..edge_yolo import SharedModelHub

        res = SharedModelHub.predict_yolo_n(frame, conf=self._conf)
        if not res or res.boxes is None:
            return []

        boxes = res.boxes.xyxy.cpu().numpy()
        classes = res.boxes.cls.cpu().numpy()
        confs = res.boxes.conf.cpu().numpy()
        now = (ctx.timestamp if ctx is not None else None) or time.time()

        persons = [box for i, box in enumerate(boxes) if int(classes[i]) == PERSON_CLASS]
        bags = [
            (box, confs[i], BAG_CLASSES[int(classes[i])])
            for i, box in enumerate(boxes)
            if int(classes[i]) in BAG_CLASSES
        ]

        # Prune stale bag tracks
        for bid in [k for k, (ts, _, _) in self._bag_tracks.items() if now - ts > 3.0]:
            self._bag_tracks.pop(bid, None)
            self._unattended_count.pop(bid, None)

        detections = []
        used_bags: set[int] = set()
        for bag_box, conf, bag_name in bags:
            cx, cy = _centre(bag_box)
            best_bid: int | None = None
            best_d = 90.0
            for bid, (_ts, lx, ly) in self._bag_tracks.items():
                if bid in used_bags:
                    continue
                d = math.hypot(cx - lx, cy - ly)
                if d < best_d:
                    best_d = d
                    best_bid = bid
            if best_bid is None:
                best_bid = self._next_bag_id
                self._next_bag_id += 1
            used_bags.add(best_bid)
            self._bag_tracks[best_bid] = (now, cx, cy)

            closest_dist = min((_distance(bag_box, p) for p in persons), default=9999.0)
            if closest_dist > self._dist_threshold:
                self._unattended_count[best_bid] = self._unattended_count.get(best_bid, 0) + 1
                if self._unattended_count[best_bid] >= self._min_unattended_frames:
                    detections.append(
                        Detection(
                            "unattended_baggage",
                            float(conf),
                            tuple(float(v) for v in bag_box),
                            {
                                "bag_type": bag_name,
                                "bag_id": best_bid,
                                "unattended_frames": self._unattended_count[best_bid],
                                "distance_to_owner": round(closest_dist, 1),
                            },
                        )
                    )
            else:
                self._unattended_count[best_bid] = 0

        return detections

    def reset(self) -> None:
        self._next_bag_id = 1
        self._bag_tracks.clear()
        self._unattended_count.clear()

    def _unload(self) -> None:
        self.reset()
