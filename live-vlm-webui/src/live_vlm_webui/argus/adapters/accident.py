"""Traffic accident detection adapter."""

from __future__ import annotations

import logging

import numpy as np

from ..agents.base import AgentError, BaseAgent
from ..schemas import Detection, FrameContext

log = logging.getLogger("argus.adapters.accident")

VEHICLE_CLASSES = {2, 3, 5, 7}  # car, motorcycle, bus, truck in COCO


def _calculate_iou(box1, box2):
    x1_inter = max(box1[0], box2[0])
    y1_inter = max(box1[1], box2[1])
    x2_inter = min(box1[2], box2[2])
    y2_inter = min(box1[3], box2[3])

    inter_area = max(0, x2_inter - x1_inter) * max(0, y2_inter - y1_inter)
    box1_area = (box1[2] - box1[0]) * (box1[3] - box1[1])
    box2_area = (box2[2] - box2[0]) * (box2[3] - box2[1])

    union_area = box1_area + box2_area - inter_area
    return inter_area / union_area if union_area > 0 else 0.0


class AccidentAgent(BaseAgent):
    """Adapter for real-time traffic accident and collision detection."""

    def _load(self) -> None:
        from ..edge_yolo import SharedModelHub

        SharedModelHub.get_yolo_n()
        self._conf = float(self.spec.options.get("conf", 0.35))
        self._prolonged_frames = int(self.spec.options.get("prolonged_frames", 3))
        self._min_iou = float(self.spec.options.get("min_iou", 0.15))
        self._collision_count = 0

    def _infer(self, frame: np.ndarray, ctx: FrameContext) -> list[Detection]:
        from ..edge_yolo import SharedModelHub

        res = SharedModelHub.predict_yolo_n(frame, conf=self._conf)
        if not res or res.boxes is None:
            self._collision_count = max(0, self._collision_count - 1)
            return []

        boxes = res.boxes.xyxy.cpu().numpy()
        classes = res.boxes.cls.cpu().numpy()

        valid_boxes = [box for i, box in enumerate(boxes) if int(classes[i]) in VEHICLE_CLASSES]

        collision_detected = False
        collision_box = None
        for i in range(len(valid_boxes)):
            for j in range(i + 1, len(valid_boxes)):
                box1 = valid_boxes[i]
                box2 = valid_boxes[j]
                iou = _calculate_iou(box1, box2)
                c1x, c1y = (box1[0] + box1[2]) * 0.5, (box1[1] + box1[3]) * 0.5
                c2x, c2y = (box2[0] + box2[2]) * 0.5, (box2[1] + box2[3]) * 0.5
                centroid_dist = ((c1x - c2x) ** 2 + (c1y - c2y) ** 2) ** 0.5
                avg_dim = max(
                    0.5 * (max(box1[2] - box1[0], box1[3] - box1[1]) + max(box2[2] - box2[0], box2[3] - box2[1])),
                    1.0,
                )
                if iou > self._min_iou and centroid_dist < 0.75 * avg_dim:
                    collision_detected = True
                    collision_box = (
                        min(box1[0], box2[0]),
                        min(box1[1], box2[1]),
                        max(box1[2], box2[2]),
                        max(box1[3], box2[3]),
                    )
                    break
            if collision_detected:
                break

        if collision_detected:
            self._collision_count += 1
        else:
            self._collision_count = max(0, self._collision_count - 1)

        if self._collision_count >= self._prolonged_frames and collision_box is not None:
            return [
                Detection(
                    "accident",
                    0.95,
                    tuple(float(v) for v in collision_box),
                    {"type": "traffic_accident"},
                )
            ]
        return []

    def reset(self) -> None:
        self._collision_count = 0

    def _unload(self) -> None:
        self.reset()

    def _unload(self) -> None:
        self._model = None
        self.reset()
