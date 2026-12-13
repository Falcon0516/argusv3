"""Pose anomaly detection adapter (falls, fighting, suspicious gait)."""

from __future__ import annotations

import logging
import os
from collections import deque

import numpy as np

from ..agents.base import AgentError, BaseAgent
from ..schemas import Detection, FrameContext

log = logging.getLogger("argus.adapters.pose_anomaly")


class PoseAnomalyAgent(BaseAgent):
    """Adapter for kinematic pose anomaly analysis (falling, fighting, suspicious gait)."""

    def _load(self) -> None:
        try:
            from ultralytics import YOLO
        except ImportError as e:
            raise AgentError(f"ultralytics required for {self.spec.name}: {e}") from e

        from ..edge_yolo import resolve_weight_path

        weights = self.spec.weights or "yolov8n-pose.pt"
        model_target = resolve_weight_path(weights, self.model_dir)
        self._model = YOLO(model_target)
        self._device = os.environ.get("ARGUS_DEVICE", "cpu")
        self._conf = float(self.spec.options.get("conf", 0.35))
        self._kpt_conf = float(self.spec.options.get("kpt_conf", 0.35))
        self._seq_len = int(self.spec.options.get("sequence_length", 30))

        self._next_id = 1
        self._last_centers: dict[int, tuple[float, float]] = {}
        self._kpt_buffers: dict[int, deque] = {}
        self._ratio_buffers: dict[int, deque] = {}
        self._torso_y_buffers: dict[int, deque] = {}

    def _match_track_id(self, box: np.ndarray, used: set[int]) -> int:
        cx = float((box[0] + box[2]) * 0.5)
        cy = float((box[1] + box[3]) * 0.5)
        best_id: int | None = None
        best_dist = 110.0
        for tid, (lx, ly) in self._last_centers.items():
            if tid in used:
                continue
            d = ((cx - lx) ** 2 + (cy - ly) ** 2) ** 0.5
            if d < best_dist:
                best_dist = d
                best_id = tid
        if best_id is None:
            best_id = self._next_id
            self._next_id += 1
        self._last_centers[best_id] = (cx, cy)
        used.add(best_id)
        return best_id

    def _infer(self, frame: np.ndarray, ctx: FrameContext) -> list[Detection]:
        results = self._model.track(
            frame,
            persist=True,
            tracker="bytetrack.yaml",
            verbose=False,
            conf=self._conf,
            imgsz=480,
            device=self._device,
        )
        if not results or results[0].keypoints is None or results[0].boxes is None:
            return []

        boxes = results[0].boxes.xyxy.cpu().numpy()
        kpts_data = results[0].keypoints.data.cpu().numpy()  # (N, 17, 3)
        raw_ids = (
            results[0].boxes.id.cpu().numpy().astype(int).tolist()
            if results[0].boxes.id is not None
            else None
        )

        detections: list[Detection] = []
        used_fallback_ids: set[int] = set()
        for idx, (box, kpts) in enumerate(zip(boxes, kpts_data)):
            track_id = (
                raw_ids[idx]
                if raw_ids is not None and idx < len(raw_ids)
                else self._match_track_id(box, used_fallback_ids)
            )
            if track_id not in self._kpt_buffers:
                self._kpt_buffers[track_id] = deque(maxlen=self._seq_len)
                self._ratio_buffers[track_id] = deque(maxlen=self._seq_len)
                self._torso_y_buffers[track_id] = deque(maxlen=self._seq_len)

            x1, y1, x2, y2 = box
            w = max(float(x2 - x1), 1.0)
            h = max(float(y2 - y1), 1.0)
            aspect_ratio = w / h

            torso_pts = [float(kpts[i, 1]) for i in (5, 6, 11, 12) if kpts[i, 2] >= self._kpt_conf]
            torso_y = (
                float(np.mean(torso_pts))
                if len(torso_pts) >= 2
                else float(y1 + h * 0.45)
            )

            self._ratio_buffers[track_id].append(aspect_ratio)
            self._torso_y_buffers[track_id].append(torso_y)
            self._kpt_buffers[track_id].append(kpts.copy())

            if len(self._ratio_buffers[track_id]) >= 5:
                torso_delta = (
                    self._torso_y_buffers[track_id][-1] - self._torso_y_buffers[track_id][0]
                )
                curr_ratio = self._ratio_buffers[track_id][-1]

                status = None
                conf = 0.0

                # 1. Fall detection: horizontal body ratio + noticeable torso drop
                if curr_ratio > 1.05 and torso_delta > max(20.0, h * 0.12):
                    status = "FALL_DETECTED"
                    conf = min(0.96, (curr_ratio * 0.4) + (torso_delta / 80.0) * 0.5)

                # 2. Aggressive/Fight stance: confident wrists raised above confident shoulders
                elif (
                    all(kpts[i, 2] >= self._kpt_conf for i in (5, 6, 9, 10))
                    and kpts[9, 1] < kpts[5, 1]
                    and kpts[10, 1] < kpts[6, 1]
                ):
                    wrist_dist = float(np.linalg.norm(kpts[9, :2] - kpts[10, :2]))
                    if wrist_dist < w * 0.65:
                        status = "FIGHT_STANCE"
                        conf = 0.85

                # 3. Suspicious gait: erratic normalized lateral ankle sway over >= 12 frames
                elif len(self._kpt_buffers[track_id]) >= 12:
                    recent = np.stack(list(self._kpt_buffers[track_id])[-12:])  # (12, 17, 3)
                    l_ank_ok = recent[:, 15, 2] >= self._kpt_conf
                    r_ank_ok = recent[:, 16, 2] >= self._kpt_conf
                    if np.count_nonzero(l_ank_ok) >= 8 and np.count_nonzero(r_ank_ok) >= 8:
                        mid_ankle_x = (recent[:, 15, 0] + recent[:, 16, 0]) * 0.5
                        sway_norm = float(np.std(mid_ankle_x)) / w
                        if sway_norm > 0.28:
                            status = "SUSPICIOUS_GAIT"
                            conf = min(0.88, 0.55 + sway_norm * 0.5)

                if status:
                    detections.append(
                        Detection(
                            status,
                            float(conf),
                            (float(x1), float(y1), float(x2), float(y2)),
                            {"anomaly_type": status, "tracker_id": track_id},
                        )
                    )

        return detections

    def reset(self) -> None:
        self._next_id = 1
        self._last_centers.clear()
        self._kpt_buffers.clear()
        self._ratio_buffers.clear()
        self._torso_y_buffers.clear()
        if getattr(self, "_model", None) is not None and getattr(self._model, "predictor", None) is not None:
            self._model.predictor.trackers = None

    def _unload(self) -> None:
        self._model = None
        self.reset()

    def _unload(self) -> None:
        self._model = None
        self.reset()
