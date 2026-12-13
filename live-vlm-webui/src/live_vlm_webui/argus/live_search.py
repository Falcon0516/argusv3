"""Live Police Search & Cross-Camera Suspect/Vehicle Tracking (Section 6).

Capabilities:
1. Natural-language query parsing via Prompt 4C (`openai/gpt-oss-120b`).
2. Vehicle / Missing Object live search:
   - Edge YOLOv8n candidate boxes -> fast HSV color histogram pre-filter -> Prompt 4D VLM confirmation.
3. Person with Reference Photo (or clothing description):
   - Runs shared InsightFace (`buffalo_sc`) ONLY on frames where `edge.person_count > 0`.
   - Compares 512-d cosine similarity (`threshold ~ 0.42`, configurable via `ARGUS_FACE_THRESHOLD`).
   - Falls back to 96-d 3-zone spatial HSV body ReID (`CrossCameraTracker` algorithm) + clothing color
     when no face is visible.
4. License Plate search:
   - Runs shared Fast-ALPR ONLY when `edge.vehicle_count > 0` and investigation specifies a plate
     (or `LOG_ALL_PLATES=1`), matching within Levenshtein edit distance <= 1.
5. Global Identity Store (`identities` SQLite table):
   - Appends every confirmed camera sighting to build ordered cross-camera timelines:
     `cam1 10:42:03 -> cam3 10:42:51 -> cam5 10:43:30`.
6. Evidence Discipline:
   - Writes search/identity evidence JPEGs ONLY while an investigation is `active`.
"""

from __future__ import annotations

import asyncio
import base64
import logging
import os
import re
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

import cv2
import numpy as np

from .demo_prompts import (
    build_candidate_confirm_prompt,
    build_police_query_prompt,
    format_target_description,
)
from .edge_yolo import EdgeBox, EdgeSnapshot, SharedModelHub
from .event_bus import (
    EventBus,
    crop_with_padding,
    iso_now,
    sanitize_slug,
    save_evidence_jpegs,
)
from .vlm.key_router import GroqVLMService

try:  # Agent 01 delivers argus/agent_flow.py; fall back to the contract's alias if absent.
    from .agent_flow import FlowEmit  # type: ignore[attr-defined]
except Exception:  # pragma: no cover - depends on integration order
    FlowEmit = Callable[..., None]  # type: ignore[misc,assignment]

log = logging.getLogger("argus.live_search")

# --- Agent-flow instrumentation constants (read-only observability) ---------
FLOW_STAGE = "live_search"
FLOW_AGENT_ID = "live-search-investigator"
FLOW_THINKING_MAX = 600
FLOW_CHECK_MAX_PER_S = 2  # hard cap: search_check events per rolling second per investigation
FLOW_FAIL_DEDUPE_S = 5.0  # repeated *failed* checks for the same candidate key are collapsed
FLOW_CANDIDATE_TTL_S = 10.0

COLOR_WORDS = (
    "red",
    "blue",
    "green",
    "yellow",
    "orange",
    "white",
    "black",
    "silver",
    "grey",
    "gray",
)


def extract_visual_signature_96d(
    frame_bgr: np.ndarray,
    bbox: tuple[float, float, float, float] | list[float] | None = None,
) -> np.ndarray | None:
    """96-d 3-zone spatial HSV body ReID vector (same algorithm as CrossCameraTracker)."""
    if frame_bgr is None or frame_bgr.size == 0:
        return None
    h, w = frame_bgr.shape[:2]
    if bbox is not None and len(bbox) == 4:
        x1, y1 = max(0, int(bbox[0])), max(0, int(bbox[1]))
        x2, y2 = min(w, int(bbox[2])), min(h, int(bbox[3]))
        if x2 <= x1 + 6 or y2 <= y1 + 6:
            return None
        crop = frame_bgr[y1:y2, x1:x2]
    else:
        crop = frame_bgr

    if crop.size == 0:
        return None

    crop_std = cv2.resize(crop, (64, 128))
    hsv = cv2.cvtColor(crop_std, cv2.COLOR_BGR2HSV)
    zones = (hsv[0:42, :], hsv[42:85, :], hsv[85:128, :])

    parts: list[np.ndarray] = []
    for z in zones:
        h_hist = cv2.calcHist([z], [0], None, [16], [0, 180])
        s_hist = cv2.calcHist([z], [1], None, [8], [0, 256])
        v_hist = cv2.calcHist([z], [2], None, [8], [0, 256])
        cv2.normalize(h_hist, h_hist)
        cv2.normalize(s_hist, s_hist)
        cv2.normalize(v_hist, v_hist)
        parts.extend((h_hist.flatten(), s_hist.flatten(), v_hist.flatten()))

    vec = np.concatenate(parts).astype(np.float32)
    norm = float(np.linalg.norm(vec))
    if norm <= 1e-6:
        return None
    return vec / norm


def cosine_sim(a: np.ndarray, b: np.ndarray) -> float:
    na = float(np.linalg.norm(a))
    nb = float(np.linalg.norm(b))
    if na <= 1e-6 or nb <= 1e-6:
        return 0.0
    return float(np.dot(a, b) / (na * nb))


def color_match_ratio(crop_bgr: np.ndarray, color_name: str | None) -> float:
    """Compute fraction of pixels in central crop matching named HSV color target."""
    if not color_name or crop_bgr is None or crop_bgr.size == 0:
        return 1.0

    cname = color_name.strip().lower()
    h, w = crop_bgr.shape[:2]
    # Focus on central 72% region to exclude background pavement/walls
    y1, y2 = int(h * 0.14), max(int(h * 0.14) + 2, int(h * 0.86))
    x1, x2 = int(w * 0.14), max(int(w * 0.14) + 2, int(w * 0.86))
    roi = crop_bgr[y1:y2, x1:x2]
    if roi.size == 0:
        roi = crop_bgr

    hsv = cv2.cvtColor(roi, cv2.COLOR_BGR2HSV)
    hue = hsv[:, :, 0]
    sat = hsv[:, :, 1]
    val = hsv[:, :, 2]

    if cname == "red":
        mask = ((hue <= 13) | (hue >= 165)) & (sat >= 65) & (val >= 48)
    elif cname == "blue":
        mask = (hue >= 94) & (hue <= 136) & (sat >= 55) & (val >= 45)
    elif cname == "green":
        mask = (hue >= 36) & (hue <= 88) & (sat >= 50) & (val >= 42)
    elif cname == "yellow":
        mask = (hue >= 16) & (hue <= 35) & (sat >= 65) & (val >= 65)
    elif cname == "orange":
        mask = (hue >= 9) & (hue <= 24) & (sat >= 75) & (val >= 65)
    elif cname == "white":
        mask = (sat <= 52) & (val >= 172)
    elif cname == "black":
        mask = val <= 65
    elif cname in ("silver", "grey", "gray"):
        mask = (sat <= 55) & (val >= 60) & (val <= 188)
    else:
        return 1.0

    return float(np.count_nonzero(mask)) / float(max(1, mask.size))


def _clip_thinking(text: Any) -> str:
    """Contract rule (b): thinking <= 600 chars, truncated with an ellipsis."""
    s = str(text or "").strip()
    if len(s) <= FLOW_THINKING_MAX:
        return s
    return s[: FLOW_THINKING_MAX - 1].rstrip() + "\u2026"


def _safe_float(value: Any) -> float | None:
    try:
        if value is None:
            return None
        return round(float(value), 4)
    except (TypeError, ValueError):
        return None


def normalize_plate_text(text: str) -> str:
    return "".join(ch for ch in text.upper() if ch.isalnum())


def levenshtein_distance(s1: str, s2: str) -> int:
    """Compute edit distance between two normalized plate strings."""
    if s1 == s2:
        return 0
    if not s1:
        return len(s2)
    if not s2:
        return len(s1)
    prev = list(range(len(s2) + 1))
    for i, c1 in enumerate(s1, start=1):
        curr = [i]
        for j, c2 in enumerate(s2, start=1):
            cost = 0 if c1 == c2 else 1
            curr.append(min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost))
        prev = curr
    return prev[-1]


def extract_color_from_text(text: str | None) -> str | None:
    if not text:
        return None
    low = text.lower()
    for c in COLOR_WORDS:
        if re.search(rf"\b{c}\b", low):
            return c
    return None


def decode_reference_image(item: bytes | str) -> np.ndarray | None:
    """Decode raw bytes, base64 data URL, raw base64 string, or local file path into BGR image."""
    raw_bytes: bytes | None = None
    if isinstance(item, (bytes, bytearray)):
        raw_bytes = bytes(item)
    elif isinstance(item, str):
        s = item.strip()
        if not s:
            return None
        if s.startswith("data:image") and "," in s:
            b64_part = s.split(",", 1)[1]
            raw_bytes = base64.b64decode(b64_part)
        else:
            p = Path(s)
            if p.is_file():
                img = cv2.imread(str(p))
                if img is not None:
                    return img
            try:
                raw_bytes = base64.b64decode(s, validate=False)
            except Exception:
                return None

    if not raw_bytes:
        return None
    arr = np.frombuffer(raw_bytes, dtype=np.uint8)
    return cv2.imdecode(arr, cv2.IMREAD_COLOR)


@dataclass
class ActiveInvestigationState:
    id: str
    created: str
    created_mono: float
    status: str
    query_text: str
    parsed_targets: dict[str, Any]
    reference_images: list[str]
    face_embeddings: list[np.ndarray] = field(default_factory=list)
    reid_signatures: list[np.ndarray] = field(default_factory=list)
    ref_dominant_color: str | None = None
    clues: list[dict[str, Any]] = field(default_factory=list)
    match_count: int = 0
    # Per-(camera, key) cooldown timestamps to avoid spamming Groq/SQLite
    cooldowns: dict[str, float] = field(default_factory=dict)
    # --- agent-flow instrumentation state (additive; never read by search logic) ---
    last_thinking: str = ""
    last_step: str = ""
    flow_check_times: list[float] = field(default_factory=list)
    flow_fail_seen: dict[str, float] = field(default_factory=dict)
    candidate_cams: dict[str, float] = field(default_factory=dict)


class LiveSearchEngine:
    """Async cross-camera live search engine hooked into every CameraWorker's edge loop."""

    def __init__(
        self,
        vlm: GroqVLMService,
        event_bus: EventBus,
        mock: bool | None = None,
        face_threshold: float | None = None,
        reid_threshold: float | None = None,
        *,
        flow_emit: FlowEmit | None = None,
    ):
        self._flow_emit = flow_emit
        self._stop_hint: dict[str, Any] = {}
        self.vlm = vlm
        self.event_bus = event_bus
        self.mock = (
            mock
            if mock is not None
            else os.environ.get("MOCK", "0").strip().lower() in ("1", "true")
        )
        self.face_threshold = (
            face_threshold
            if face_threshold is not None
            else float(os.environ.get("ARGUS_FACE_THRESHOLD", "0.42"))
        )
        self.reid_threshold = (
            reid_threshold
            if reid_threshold is not None
            else float(os.environ.get("ARGUS_REID_THRESHOLD", "0.74"))
        )
        self.log_all_plates = os.environ.get("LOG_ALL_PLATES", "0").strip().lower() in (
            "1",
            "true",
        )

        self._active: ActiveInvestigationState | None = None
        self._cam_busy: set[str] = set()
        self._executor = ThreadPoolExecutor(max_workers=2, thread_name_prefix="argus-live-search")

    # ------------------------------------------------------------------ agent-flow emission (read-only)
    _STEP_LABELS = {
        "search_started": "started",
        "search_parsed": "parsed",
        "search_confirm_start": "confirming",
        "search_match": "matched",
        "search_stopped": "stopped",
    }

    def _flow(
        self,
        inv_id: str,
        action: str,
        *,
        state: ActiveInvestigationState | None = None,
        camera_id: str | None = None,
        thinking: Any = None,
        extra: dict[str, Any] | None = None,
        **fields: Any,
    ) -> None:
        """Emit one live_search flow event. Never blocks, never raises, no-op when flow_emit is None.

        Also keeps ``last_step`` / ``last_thinking`` on the investigation state (pure status, independent
        of whether a flow callback is attached).
        """
        clipped = ""
        try:
            clipped = _clip_thinking(thinking)
            if state is not None:
                step = self._STEP_LABELS.get(action)
                if step:
                    state.last_step = step
                if clipped:
                    state.last_thinking = clipped
        except Exception:  # pragma: no cover - defensive
            pass

        emit = self._flow_emit
        if emit is None:
            return
        try:
            payload: dict[str, Any] = {"agent_id": FLOW_AGENT_ID}
            if camera_id:
                payload["camera_id"] = camera_id
            if clipped:
                payload["thinking"] = clipped
            for k, v in fields.items():
                if v is not None:
                    payload[k] = v
            ex: dict[str, Any] = {"investigation_id": inv_id}
            for k, v in (extra or {}).items():
                if v is not None:
                    ex[k] = v
            payload["extra"] = ex
            emit(FLOW_STAGE, action, **payload)
        except Exception as exc:  # emission must never affect the search
            log.debug("flow emit failed (%s): %s", action, exc)

    def _flow_check(
        self,
        inv: ActiveInvestigationState,
        check: str,
        passed: bool,
        camera_id: str,
        confidence: Any = None,
        *,
        dedupe: str | None = None,
        **extra: Any,
    ) -> None:
        """Emit ``search_check`` (check in hsv_prefilter|face|reid|alpr|plate_ocr).

        Throttled to <= 2 events in any rolling second per investigation. A *failed* check is only emitted when
        no other check went out in the last second, so failures can never take the second slot and starve a
        passing check that precedes a confirmation/match. Repeated failed checks for the same
        (check, camera, dedupe-key) are collapsed so the stream is per-candidate, not per-frame.
        """
        try:
            inv.last_step = f"{check}:{'pass' if passed else 'fail'}"
            if self._flow_emit is None:
                return
            now = time.monotonic()
            fail_key = f"{check}:{camera_id}:{dedupe or ''}"
            if (not passed) and dedupe is not None:
                if now - inv.flow_fail_seen.get(fail_key, -1e9) < FLOW_FAIL_DEDUPE_S:
                    return
            window = [t for t in inv.flow_check_times if now - t < 1.0]
            if len(window) >= FLOW_CHECK_MAX_PER_S:
                inv.flow_check_times = window
                return
            if (not passed) and window:
                inv.flow_check_times = window
                return
            window.append(now)
            inv.flow_check_times = window
            if (not passed) and dedupe is not None:
                inv.flow_fail_seen[fail_key] = now
            self._flow(
                inv.id,
                "search_check",
                camera_id=camera_id,
                confidence=_safe_float(confidence),
                extra={"check": check, "passed": bool(passed), **extra},
            )
        except Exception as exc:  # pragma: no cover - defensive
            log.debug("flow check emit failed: %s", exc)

    def _flow_confirm_result(
        self,
        inv: ActiveInvestigationState,
        camera_id: str,
        vlm_res: Any,
        *,
        confirmed: bool,
        confidence: float | None,
        reason: str | None,
    ) -> None:
        """Emit ``search_confirm_result`` for a 4D VLM confirmation (skipped once the investigation ended)."""
        try:
            if self._active is None or self._active.id != inv.id:
                return
            thinking = getattr(vlm_res, "thinking", "") or ""
            inv.last_step = "confirmed" if confirmed else "rejected"
            self._flow(
                inv.id,
                "search_confirm_result",
                state=inv,
                camera_id=camera_id,
                thinking=thinking,
                confirmed=bool(confirmed),
                confidence=_safe_float(confidence),
                reason=(str(reason)[:300] if reason else None),
                latency_ms=_safe_float(getattr(vlm_res, "latency_ms", None)),
                key_index=getattr(vlm_res, "key_index", None),
                vlm_model=getattr(vlm_res, "model", None),
            )
        except Exception as exc:  # pragma: no cover - defensive
            log.debug("flow confirm emit failed: %s", exc)

    async def close(self) -> None:
        self._active = None
        self._executor.shutdown(wait=False, cancel_futures=True)

    def active_summary(self) -> dict[str, Any] | None:
        inv = self._active
        if inv is None or inv.status != "active":
            return None
        return {
            "id": inv.id,
            "created": inv.created,
            "status": inv.status,
            "query_text": inv.query_text,
            "parsed_targets": inv.parsed_targets,
            "reference_images": inv.reference_images,
            "clues": list(inv.clues),
            "match_count": inv.match_count,
            "last_thinking": inv.last_thinking,
            "last_step": inv.last_step,
            "candidate_cameras": self._recent_candidate_cameras(inv),
        }

    @staticmethod
    def _recent_candidate_cameras(inv: ActiveInvestigationState) -> list[str]:
        now = time.monotonic()
        return sorted(c for c, ts in list(inv.candidate_cams.items()) if now - ts <= FLOW_CANDIDATE_TTL_S)

    def has_candidate(self, camera_id: str, edge: EdgeSnapshot) -> bool:
        """Fast synchronous check used by CameraWorker Trigger D."""
        hit = self._has_candidate(camera_id, edge)
        if hit:
            inv = self._active
            if inv is not None:
                try:
                    inv.candidate_cams[camera_id] = time.monotonic()
                except Exception:  # pragma: no cover - defensive
                    pass
        return hit

    def _has_candidate(self, camera_id: str, edge: EdgeSnapshot) -> bool:
        inv = self._active
        if inv is None or inv.status != "active":
            return False
        if inv.face_embeddings:
            return True
        targets = inv.parsed_targets.get("targets") or []
        for t in targets:
            kind = str(t.get("kind") or "")
            if kind == "person" and edge.person_count > 0:
                return True
            if kind == "vehicle" and edge.vehicle_count > 0:
                return True
            if kind == "object" and (len(edge.objects) > 0 or edge.person_count > 0):
                return True
        if inv.reid_signatures:
            return edge.person_count > 0
        return False

    # ------------------------------------------------------------------ lifecycle
    async def start_investigation(
        self,
        query_text: str,
        images: list[bytes | str] | None = None,
    ) -> dict[str, Any]:
        """Parse police query via 4C (`openai/gpt-oss-120b`), extract reference embeddings, and activate."""
        if self._active is not None and self._active.status == "active":
            self._stop_hint = {"superseded": True}
            await self.stop_investigation(self._active.id)

        inv_id = str(uuid.uuid4())
        created = iso_now()
        images = images or []

        self._flow(
            inv_id,
            "search_started",
            description=(query_text.strip()[:300] or "Reference photo search"),
            extra={
                "query_text": query_text.strip()[:300] or None,
                "reference_image_count": len(images),
            },
        )

        # 1. Parse query_text with Prompt 4C
        parsed_targets: dict[str, Any]
        parse_res: Any = None
        parse_source = "reference_photo"
        parse_reason: str | None = None
        if query_text.strip():
            q_clean = query_text.strip()
            res = await self.vlm.parse_police_query(q_clean, build_police_query_prompt(q_clean))
            parse_res = res
            if res.ok and isinstance(res.data.get("targets"), list) and res.data["targets"]:
                parse_source = "4C"
                parsed_targets = {
                    "targets": res.data["targets"],
                    "needs_face_match": bool(res.data.get("needs_face_match")) or bool(images),
                }
            else:
                parse_source = "heuristic"
                parse_reason = (
                    f"4C parse failed ({getattr(res, 'error', None)}); used heuristic parser"
                    if not res.ok
                    else "4C returned no targets; used heuristic parser"
                )
                parsed_targets = self._heuristic_parse_query(query_text.strip(), has_images=bool(images))
        else:
            parsed_targets = {
                "targets": [
                    {
                        "kind": "person",
                        "color": None,
                        "type": "person",
                        "clothing": None,
                        "plate": None,
                        "extra": "Reference photo suspect",
                    }
                ],
                "needs_face_match": True,
            }

        # 2. Decode reference images, save thumbnails, extract Face + ReID embeddings
        ref_urls, face_embs, reid_sigs, dom_color = await asyncio.to_thread(
            self._prepare_reference_images, inv_id, images
        )

        parsed_thinking = _clip_thinking(getattr(parse_res, "thinking", "") if parse_res is not None else "")
        try:
            first_t = (parsed_targets.get("targets") or [{}])[0]
            attrs = {
                k: first_t.get(k)
                for k in ("color", "type", "clothing", "plate", "extra")
                if first_t.get(k) not in (None, "")
            }
            self._flow(
                inv_id,
                "search_parsed",
                thinking=parsed_thinking,
                description=(
                    f"{first_t.get('color') or ''} {first_t.get('type') or first_t.get('kind') or ''}".strip()
                    or None
                ),
                reason=parse_reason,
                latency_ms=_safe_float(getattr(parse_res, "latency_ms", None)),
                key_index=getattr(parse_res, "key_index", None),
                extra={
                    "target": str(first_t.get("kind") or "person"),
                    "attrs": attrs,
                    "target_count": len(parsed_targets.get("targets") or []),
                    "needs_face_match": bool(parsed_targets.get("needs_face_match")),
                    "parse_source": parse_source,
                    "face_embeddings": len(face_embs),
                    "reid_signatures": len(reid_sigs),
                },
            )
        except Exception as exc:  # pragma: no cover - defensive
            log.debug("search_parsed emit failed: %s", exc)

        state = ActiveInvestigationState(
            id=inv_id,
            created=created,
            created_mono=time.monotonic(),
            status="active",
            query_text=query_text.strip(),
            parsed_targets=parsed_targets,
            reference_images=ref_urls,
            face_embeddings=face_embs,
            reid_signatures=reid_sigs,
            ref_dominant_color=dom_color,
            last_thinking=parsed_thinking,
            last_step="parsed",
        )
        self._active = state

        record = {
            "id": state.id,
            "created": state.created,
            "status": state.status,
            "query_text": state.query_text,
            "parsed_targets": state.parsed_targets,
            "reference_images": state.reference_images,
            "clues": list(state.clues),
        }
        await asyncio.to_thread(self.event_bus.store.save_investigation, record)

        await self.event_bus.publish(
            {
                "camera_id": "system",
                "kind": "system",
                "type": "investigation_started",
                "severity": "info",
                "confidence": 1.0,
                "description": (
                    f"Live BOLO started: '{state.query_text or 'Suspect Photo Search'}' "
                    f"({len(face_embs)} face emb, {len(reid_sigs)} ReID sig)."
                ),
                "model": "live_search",
                "investigation_id": inv_id,
            }
        )
        return {**record, "matches": [], "identities": []}

    @staticmethod
    def _merge_parsed_targets(
        existing: dict[str, Any], new_parsed: dict[str, Any]
    ) -> dict[str, Any]:
        merged_targets: list[dict[str, Any]] = [
            dict(t) for t in (existing.get("targets") or []) if isinstance(t, dict)
        ]
        new_targets = [
            dict(t) for t in (new_parsed.get("targets") or []) if isinstance(t, dict)
        ]

        def _combine_str(a: Any, b: Any) -> str | None:
            sa = str(a or "").strip()
            sb = str(b or "").strip()
            if not sa:
                return sb or None
            if not sb or sb.lower() in sa.lower():
                return sa
            return f"{sa}, {sb}"

        for nt in new_targets:
            n_kind = str(nt.get("kind") or "person").lower()
            # Merge into matching kind when adding secondary attributes (or add new target when object/vehicle)
            matched = next(
                (t for t in merged_targets if str(t.get("kind") or "").lower() == n_kind),
                None,
            )
            if matched is None or (
                n_kind == "object" and matched.get("type") and nt.get("type")
                and str(matched["type"]).lower() != str(nt["type"]).lower()
            ):
                if len(merged_targets) < 5:
                    merged_targets.append(nt)
            else:
                if nt.get("color"):
                    matched["color"] = _combine_str(matched.get("color"), nt.get("color"))
                if nt.get("type") and str(nt.get("type")).lower() not in ("person", "vehicle", "object"):
                    if not matched.get("type") or str(matched["type"]).lower() in ("person", "vehicle", "object"):
                        matched["type"] = nt["type"]
                    else:
                        matched["extra"] = _combine_str(matched.get("extra"), nt["type"])
                if nt.get("clothing"):
                    matched["clothing"] = _combine_str(matched.get("clothing"), nt.get("clothing"))
                if nt.get("plate"):
                    matched["plate"] = nt["plate"]
                if nt.get("extra") and str(nt["extra"]) != "Reference photo suspect":
                    if matched.get("extra") == "Reference photo suspect":
                        matched["extra"] = nt["extra"]
                    else:
                        matched["extra"] = _combine_str(matched.get("extra"), nt["extra"])

        return {
            "targets": merged_targets,
            "needs_face_match": bool(
                existing.get("needs_face_match") or new_parsed.get("needs_face_match")
            ),
        }

    async def add_clue(
        self,
        inv_id: str | None = None,
        clue_text: str = "",
        images: list[bytes | str] | None = None,
        source: str = "officer",
    ) -> dict[str, Any]:
        """Accumulate a follow-up clue/photo into the active investigation to strengthen matching."""
        inv = self._active
        if inv is None or inv.status != "active":
            raise ValueError("No active investigation to accumulate clues into")
        if inv_id and inv.id != inv_id:
            raise KeyError(f"Investigation '{inv_id}' is not currently active")

        raw_clue = (clue_text or "").strip()
        clean_clue = re.sub(
            r"^(?:clue|update|hint|evidence|also)\s*[:\-]\s*",
            "",
            raw_clue,
            flags=re.IGNORECASE,
        ).strip()
        images = images or []
        if not clean_clue and not images:
            raise ValueError("Provide clue text and/or at least one reference image")

        new_urls: list[str] = []
        new_face_embs: list[np.ndarray] = []
        new_reid_sigs: list[np.ndarray] = []
        dom_color: str | None = None
        if images:
            start_idx = len(inv.reference_images) + 1
            new_urls, new_face_embs, new_reid_sigs, dom_color = await asyncio.to_thread(
                self._prepare_reference_images, inv.id, images, start_idx
            )
            inv.reference_images.extend(new_urls)
            inv.face_embeddings.extend(new_face_embs)
            inv.reid_signatures.extend(new_reid_sigs)
            if inv.ref_dominant_color is None and dom_color is not None:
                inv.ref_dominant_color = dom_color

        parse_res: Any = None
        parse_source = "photo_clue"
        if clean_clue:
            res = await self.vlm.parse_police_query(
                clean_clue, build_police_query_prompt(clean_clue)
            )
            parse_res = res
            if res.ok and isinstance(res.data.get("targets"), list) and res.data["targets"]:
                parse_source = "4C"
                clue_parsed = {
                    "targets": res.data["targets"],
                    "needs_face_match": bool(res.data.get("needs_face_match")) or bool(images),
                }
            else:
                parse_source = "heuristic"
                clue_parsed = self._heuristic_parse_query(clean_clue, has_images=bool(images))
            inv.parsed_targets = self._merge_parsed_targets(inv.parsed_targets, clue_parsed)
            if not inv.query_text:
                inv.query_text = clean_clue
            elif clean_clue.lower() not in inv.query_text.lower():
                combined_q = f"{inv.query_text} | Clue: {clean_clue}"
                inv.query_text = combined_q[:480]
        elif images:
            inv.parsed_targets["needs_face_match"] = True

        clue_entry = {
            "id": uuid.uuid4().hex[:8],
            "ts": iso_now(),
            "source": source,
            "text": clean_clue or "Additional suspect reference photo",
            "images": new_urls,
            "added_faces": len(new_face_embs),
            "added_reid": len(new_reid_sigs),
        }
        inv.clues.append(clue_entry)
        # Reset camera cooldowns so all cameras immediately re-scan with strengthened evidence
        inv.cooldowns.clear()

        thinking_note = _clip_thinking(getattr(parse_res, "thinking", "") if parse_res is not None else "")
        if thinking_note:
            inv.last_thinking = thinking_note
        inv.last_step = "clue_added"

        try:
            self._flow(
                inv.id,
                "search_parsed",
                state=inv,
                thinking=thinking_note or f"Clue added ({source}): {clue_entry['text'][:180]}",
                description=f"Clue #{len(inv.clues)}: {clue_entry['text'][:180]}",
                extra={
                    "clue": True,
                    "clue_count": len(inv.clues),
                    "parse_source": parse_source,
                    "face_embeddings": len(inv.face_embeddings),
                    "reid_signatures": len(inv.reid_signatures),
                    "added_faces": len(new_face_embs),
                    "added_reid": len(new_reid_sigs),
                },
            )
        except Exception:
            pass

        record = {
            "id": inv.id,
            "created": inv.created,
            "status": inv.status,
            "query_text": inv.query_text,
            "parsed_targets": inv.parsed_targets,
            "reference_images": list(inv.reference_images),
            "clues": list(inv.clues),
        }
        await asyncio.to_thread(self.event_bus.store.save_investigation, record)
        await self.event_bus.publish(
            {
                "camera_id": "system",
                "kind": "system",
                "type": "investigation_updated",
                "severity": "info",
                "confidence": 1.0,
                "description": (
                    f"Clue #{len(inv.clues)} added ({source}): '{clue_entry['text']}' "
                    f"[{len(inv.face_embeddings)} face, {len(inv.reid_signatures)} ReID total]."
                ),
                "model": "live_search",
                "investigation_id": inv.id,
            }
        )
        details = await self.get_investigation_details(inv.id)
        return details if details is not None else {**record, "matches": [], "identities": []}

    async def stop_investigation(self, inv_id: str) -> dict[str, Any] | None:
        if self._active is not None and self._active.id == inv_id:
            self._active.status = "stopped"
            hint, self._stop_hint = self._stop_hint, {}
            self._flow(
                inv_id,
                "search_stopped",
                state=self._active,
                reason="user-stop",
                extra={"match_count": self._active.match_count, **hint},
            )
            inv_record = {
                "id": self._active.id,
                "created": self._active.created,
                "status": "stopped",
                "query_text": self._active.query_text,
                "parsed_targets": self._active.parsed_targets,
                "reference_images": self._active.reference_images,
                "clues": list(self._active.clues),
            }
            self._active = None
            await asyncio.to_thread(self.event_bus.store.save_investigation, inv_record)
            await self.event_bus.publish(
                {
                    "camera_id": "system",
                    "kind": "system",
                    "type": "investigation_stopped",
                    "severity": "info",
                    "confidence": 1.0,
                    "description": f"Investigation {inv_id[:8]} stopped.",
                    "model": "live_search",
                    "investigation_id": inv_id,
                }
            )
            return inv_record

        stored = await asyncio.to_thread(self.event_bus.store.get_investigation, inv_id)
        if stored is None:
            return None
        stored["status"] = "stopped"
        await asyncio.to_thread(self.event_bus.store.save_investigation, stored)
        return stored

    async def get_investigation_details(self, inv_id: str) -> dict[str, Any] | None:
        if self._active is not None and self._active.id == inv_id:
            base = {
                "id": self._active.id,
                "created": self._active.created,
                "status": self._active.status,
                "query_text": self._active.query_text,
                "parsed_targets": self._active.parsed_targets,
                "reference_images": self._active.reference_images,
                "clues": list(self._active.clues),
                "face_count": len(self._active.face_embeddings),
                "reid_count": len(self._active.reid_signatures),
                "last_thinking": self._active.last_thinking,
                "last_step": self._active.last_step,
            }
        else:
            base = await asyncio.to_thread(self.event_bus.store.get_investigation, inv_id)
            if base is None:
                return None

        matches = await asyncio.to_thread(
            self.event_bus.store.query_events, 200, None, None, inv_id
        )
        # Exclude system start/stop messages from matches list
        match_events = [
            e for e in matches if e.get("kind") in ("search_match", "identity_sighting")
        ]
        identities = await asyncio.to_thread(self.event_bus.store.list_identities, inv_id)
        return {
            **base,
            "match_count": len(match_events),
            "matches": match_events,
            "identities": identities,
        }

    def _prepare_reference_images(
        self, inv_id: str, images: list[bytes | str], start_idx: int = 1
    ) -> tuple[list[str], list[np.ndarray], list[np.ndarray], str | None]:
        ref_urls: list[str] = []
        face_embs: list[np.ndarray] = []
        reid_sigs: list[np.ndarray] = []
        dominant_color: str | None = None

        inv_dir = Path(self.event_bus.evidence_dir) / "investigations" / sanitize_slug(inv_id)
        for idx, item in enumerate(images):
            bgr = decode_reference_image(item)
            if bgr is None:
                continue
            inv_dir.mkdir(parents=True, exist_ok=True)
            fname = f"ref_{start_idx + idx}.jpg"
            cv2.imwrite(str(inv_dir / fname), bgr, [int(cv2.IMWRITE_JPEG_QUALITY), 88])
            ref_urls.append(f"/evidence/investigations/{sanitize_slug(inv_id)}/{fname}")

            # Extract InsightFace 512-d embedding (even in mock mode if real photo has a face & buffalo_sc cached!)
            run_real_face = (not self.mock) or (
                os.environ.get("ARGUS_REAL_FACE_IN_MOCK", "1").strip() == "1"
            )
            if run_real_face:
                faces = SharedModelHub.run_face_analysis(bgr, pad_fallback=True)
                if faces:
                    # Pick largest face in reference photo
                    best_face = max(
                        faces,
                        key=lambda f: float((f.bbox[2] - f.bbox[0]) * (f.bbox[3] - f.bbox[1]))
                        if getattr(f, "bbox", None) is not None
                        else 0.0,
                    )
                    emb = getattr(best_face, "normed_embedding", None)
                    if emb is None:
                        emb = getattr(best_face, "embedding", None)
                    if emb is not None:
                        arr = np.asarray(emb, dtype=np.float32)
                        norm = float(np.linalg.norm(arr))
                        if norm > 1e-6:
                            face_embs.append(arr / norm)

            # Always extract 96-d 3-zone spatial HSV body ReID fallback vector
            sig = extract_visual_signature_96d(bgr, None)
            if sig is not None:
                reid_sigs.append(sig)
            if not self.mock:
                try:
                    y_res = SharedModelHub.predict_yolo_n(bgr, conf=0.30, imgsz=480)
                    if y_res is not None and y_res.boxes is not None:
                        y_boxes = y_res.boxes.xyxy.cpu().numpy()
                        y_clss = y_res.boxes.cls.cpu().numpy().astype(int)
                        p_boxes = [b for b, c in zip(y_boxes, y_clss) if c == 0]
                        if p_boxes:
                            largest_pb = max(
                                p_boxes, key=lambda b: float((b[2] - b[0]) * (b[3] - b[1]))
                            )
                            p_sig = extract_visual_signature_96d(bgr, tuple(float(v) for v in largest_pb))
                            if p_sig is not None:
                                reid_sigs.append(p_sig)
                except Exception:
                    pass

            # Detect dominant clothing hue in torso region for fallback filtering
            if dominant_color is None:
                h, w = bgr.shape[:2]
                torso = bgr[int(h * 0.25) : int(h * 0.72), int(w * 0.18) : int(w * 0.82)]
                best_c, best_r = None, 0.20
                for cname in ("red", "blue", "green", "yellow", "white", "black"):
                    r = color_match_ratio(torso, cname)
                    if r > best_r:
                        best_c, best_r = cname, r
                dominant_color = best_c

        return ref_urls, face_embs, reid_sigs, dominant_color

    def _heuristic_parse_query(self, query_text: str, has_images: bool) -> dict[str, Any]:
        color = extract_color_from_text(query_text)
        low = query_text.lower()
        plate = None
        for m in re.finditer(
            r"\b([A-Z]{2}\s*\d{1,2}\s*[A-Z]{1,3}\s*\d{3,4}|[A-Z0-9]{6,10})\b",
            query_text.upper(),
        ):
            cand = normalize_plate_text(m.group(1))
            if any(ch.isdigit() for ch in cand):
                plate = cand
                break

        has_veh = any(w in low for w in ("car", "sedan", "suv", "truck", "van", "motorcycle", "bike", "plate")) or bool(plate)
        has_person = any(p in low for p in ("man", "woman", "person", "suspect", "wearing", "shoes", "shirt", "jacket", "hoodie"))
        has_obj = any(w in low for w in ("backpack", "bag", "suitcase", "package"))

        targets: list[dict[str, Any]] = []
        if has_person or (not has_veh and not has_obj):
            targets.append(
                {
                    "kind": "person",
                    "color": color,
                    "type": "person",
                    "clothing": query_text,
                    "plate": None,
                    "extra": query_text,
                }
            )
        if has_veh:
            t_type = next(
                (w for w in ("motorcycle", "bike", "suv", "sedan", "truck", "van", "car") if w in low),
                "vehicle",
            )
            targets.append(
                {
                    "kind": "vehicle",
                    "color": color if not has_person else None,
                    "type": t_type,
                    "clothing": None,
                    "plate": plate,
                    "extra": query_text,
                }
            )
        elif has_obj and not has_person:
            t_type = next((w for w in ("backpack", "suitcase", "bag", "package") if w in low), "object")
            targets.append(
                {
                    "kind": "object",
                    "color": color,
                    "type": t_type,
                    "clothing": None,
                    "plate": None,
                    "extra": query_text,
                }
            )

        return {
            "targets": targets,
            "needs_face_match": has_images or any(t["kind"] == "person" for t in targets),
        }

    # ------------------------------------------------------------------ per-frame hook
    def on_camera_frame(
        self,
        camera_id: str,
        raw_frame: np.ndarray,
        annotated_frame: np.ndarray,
        edge: EdgeSnapshot,
    ) -> None:
        """Non-blocking hook invoked by CameraWorker after each Edge YOLOv8n pass."""
        inv = self._active
        if (inv is None or inv.status != "active") and not self.log_all_plates:
            return
        if camera_id in self._cam_busy:
            return

        self._cam_busy.add(camera_id)
        asyncio.create_task(
            self._process_frame_async(camera_id, raw_frame, annotated_frame, edge, inv)
        )

    async def _process_frame_async(
        self,
        camera_id: str,
        raw_frame: np.ndarray,
        annotated_frame: np.ndarray,
        edge: EdgeSnapshot,
        inv: ActiveInvestigationState | None,
    ) -> None:
        try:
            now = time.monotonic()
            # Optional passive plate logging if LOG_ALL_PLATES=1 even without an investigation
            if inv is None or inv.status != "active":
                if self.log_all_plates and edge.vehicle_count > 0 and not self.mock:
                    await self._check_plates(
                        camera_id, raw_frame, annotated_frame, edge, None, None, now
                    )
                return

            targets = inv.parsed_targets.get("targets") or []
            for idx, target in enumerate(targets):
                if self._active is None or self._active.id != inv.id:
                    return
                kind = str(target.get("kind") or "person").lower()
                plate_target = target.get("plate")

                if plate_target and edge.vehicle_count > 0:
                    await self._check_plates(
                        camera_id,
                        raw_frame,
                        annotated_frame,
                        edge,
                        inv,
                        normalize_plate_text(str(plate_target)),
                        now,
                    )

                if kind in ("vehicle", "object") and not (plate_target and not target.get("color") and not target.get("type")):
                    await self._check_vehicle_or_object(
                        camera_id, raw_frame, annotated_frame, edge, inv, target, idx, now
                    )
                elif kind == "person":
                    await self._check_person_target(
                        camera_id, raw_frame, annotated_frame, edge, inv, target, idx, now
                    )

            # Also run reference-photo face/ReID if targets didn't include a 'person' entry
            if (inv.face_embeddings or inv.reid_signatures) and not any(
                str(t.get("kind") or "").lower() == "person" for t in targets
            ):
                await self._check_person_target(
                    camera_id,
                    raw_frame,
                    annotated_frame,
                    edge,
                    inv,
                    {"kind": "person", "type": "person", "extra": "Reference photo suspect"},
                    99,
                    now,
                )
        except Exception as e:
            log.debug("[%s] LiveSearch frame error: %s", camera_id, e)
        finally:
            self._cam_busy.discard(camera_id)

    # ------------------------------------------------------------------ Path A: Vehicle / Object
    async def _check_vehicle_or_object(
        self,
        camera_id: str,
        raw_frame: np.ndarray,
        annotated_frame: np.ndarray,
        edge: EdgeSnapshot,
        inv: ActiveInvestigationState,
        target: dict[str, Any],
        target_idx: int,
        now: float,
    ) -> None:
        ckey = f"vo:{camera_id}:{target_idx}"
        if now < inv.cooldowns.get(ckey, 0.0):
            return

        kind = str(target.get("kind") or "vehicle").lower()
        target_color = extract_color_from_text(target.get("color")) or extract_color_from_text(
            target.get("extra")
        )
        target_type = str(target.get("type") or "").lower()

        candidates: list[EdgeBox] = []
        if kind == "vehicle":
            for vb in edge.vehicles:
                if target_type in ("motorcycle", "bike") and vb.label not in ("motorcycle", "bicycle"):
                    continue
                candidates.append(vb)
        else:
            candidates.extend(edge.objects)
            # If searching for a bag/backpack carried by a person and YOLO only boxed the person
            if not candidates and any(w in target_type for w in ("backpack", "bag")):
                candidates.extend(edge.persons)

        if not candidates:
            return

        # HSV Color Histogram Pre-Filter (collect top 3 best-matching survivors)
        survivors: list[tuple[EdgeBox, np.ndarray, float]] = []
        min_ratio = 0.13 if kind == "vehicle" else 0.10
        for eb in candidates:
            crop = crop_with_padding(raw_frame, eb.bbox, pad_ratio=0.18)
            ratio = color_match_ratio(crop, target_color)
            if target_color and ratio < min_ratio:
                self._flow_check(
                    inv, "hsv_prefilter", False, camera_id, ratio,
                    dedupe=f"{target_idx}", color=target_color, min_ratio=min_ratio, label=eb.label,
                )
                continue
            survivors.append((eb, crop, ratio))

        if not survivors:
            return

        if target_color:
            survivors.sort(key=lambda item: item[2], reverse=True)
        survivors = survivors[:3]

        inv.cooldowns[ckey] = now + 5.5
        desc = format_target_description(target)
        prompt = build_candidate_confirm_prompt(desc)

        for eb, vlm_crop, hsv_ratio in survivors:
            self._flow_check(
                inv, "hsv_prefilter", True, camera_id, hsv_ratio,
                color=target_color, label=eb.label,
            )
            self._flow(
                inv.id, "search_confirm_start", state=inv, camera_id=camera_id,
                description=desc, extra={"target": kind, "hsv_ratio": _safe_float(hsv_ratio)},
            )
            vlm_res = await self.vlm.verify_crop(camera_id, vlm_crop, prompt)
            if not vlm_res.ok:
                self._flow_confirm_result(
                    inv, camera_id, vlm_res, confirmed=False, confidence=None,
                    reason=f"VLM error: {getattr(vlm_res, 'error', None)}",
                )
                continue

            # Re-check investigation still active before saving evidence (Section 6 rule)
            if self._active is None or self._active.id != inv.id or inv.status != "active":
                return

            matched = bool(vlm_res.data.get("match", False))
            vlm_conf = float(vlm_res.data.get("confidence", 0.85 if matched else 0.0))
            self._flow_confirm_result(
                inv, camera_id, vlm_res, confirmed=bool(matched and vlm_conf >= 0.50),
                confidence=vlm_conf, reason=vlm_res.data.get("reason"),
            )
            if not matched or vlm_conf < 0.50:
                continue

            reason = str(
                vlm_res.data.get("reason")
                or f"Matched {desc} (HSV color ratio {hsv_ratio:.0%})."
            ).strip()
            type_slug = sanitize_slug(f"{target_color or ''}_{target_type or kind}".strip("_"))

            await self._emit_confirmed_match(
                inv=inv,
                camera_id=camera_id,
                kind="search_match",
                ev_type=type_slug,
                severity="warning",
                confidence=round(max(eb.confidence, vlm_conf), 3),
                description=reason,
                model="live-search-vlm",
                raw_frame=raw_frame,
                annotated_frame=annotated_frame,
                bbox=eb.bbox,
                identity_id=f"target_{inv.id[:8]}_{target_idx}",
                identity_label=desc.title(),
                vlm_meta={
                    "stage": 2,
                    "model": vlm_res.model,
                    "latency_ms": vlm_res.latency_ms,
                    "key_index": vlm_res.key_index,
                },
                flow_thinking=getattr(vlm_res, "thinking", "") or "",
            )
            return

    # ------------------------------------------------------------------ Path B: Person (Face -> ReID -> Clothing 4D)
    async def _check_person_target(
        self,
        camera_id: str,
        raw_frame: np.ndarray,
        annotated_frame: np.ndarray,
        edge: EdgeSnapshot,
        inv: ActiveInvestigationState,
        target: dict[str, Any],
        target_idx: int,
        now: float,
    ) -> None:
        if edge.person_count <= 0 and not (not self.mock and inv.face_embeddings):
            return

        ckey = f"person:{camera_id}:{target_idx}"
        if now < inv.cooldowns.get(ckey, 0.0):
            return

        suspect_id = f"suspect_{inv.id[:8]}"
        suspect_label = (
            f"Suspect ({inv.query_text[:32]})" if inv.query_text else "Reference Photo Suspect"
        )

        # MOCK=1 staggered 3-camera timeline simulation when searching for a suspect across synthetic cams
        if self.mock and (inv.face_embeddings or inv.reid_signatures or inv.reference_images):
            cam_delays = {"cam1": 0.2, "cam3": 1.1, "cam5": 2.0}
            if camera_id in cam_delays and (now - inv.created_mono) >= cam_delays[camera_id]:
                pb = edge.persons[0]
                target_col = (
                    extract_color_from_text(target.get("color"))
                    or extract_color_from_text(target.get("clothing"))
                    or inv.ref_dominant_color
                )
                crop = crop_with_padding(raw_frame, pb.bbox, pad_ratio=0.15)
                if target_col and target_col not in ("blue",) and color_match_ratio(crop, target_col) < 0.08:
                    # Still allow reference-photo match on synthetic cams even if photo clothing wasn't blue
                    if not (inv.face_embeddings or inv.reid_signatures):
                        return

                inv.cooldowns[ckey] = now + 8.5
                sim_conf = 0.89 if inv.face_embeddings else 0.83
                mode_str = (
                    "InsightFace 512-d cosine similarity"
                    if inv.face_embeddings
                    else "Body ReID + clothing profile"
                )
                self._flow_check(
                    inv, "face" if inv.face_embeddings else "reid", True, camera_id, sim_conf,
                    mock=True, mode=mode_str,
                )
                await self._emit_confirmed_match(
                    inv=inv,
                    camera_id=camera_id,
                    kind="identity_sighting" if (inv.face_embeddings or inv.reid_signatures) else "search_match",
                    ev_type="person:suspect",
                    severity="critical" if (inv.face_embeddings or inv.reid_signatures) else "warning",
                    confidence=sim_conf,
                    description=f"Suspect sighted on {camera_id} via {mode_str} (score {sim_conf:.2f}).",
                    model="face-recognition-live" if inv.face_embeddings else "person-reid-search",
                    raw_frame=raw_frame,
                    annotated_frame=annotated_frame,
                    bbox=pb.bbox,
                    identity_id=suspect_id,
                    identity_label=suspect_label,
                    vlm_meta={"stage": 2, "model": "insightface-buffalo_sc", "latency_ms": 28.0, "key_index": -1},
                    flow_thinking=f"Suspect sighted on {camera_id} via {mode_str} (score {sim_conf:.2f}).",
                )
            return

        # 1. Real InsightFace 512-d Face Match (runs on person crops + full-frame close-ups)
        if inv.face_embeddings:
            face_stats: dict[str, Any] = {}
            face_hit = await asyncio.get_running_loop().run_in_executor(
                self._executor,
                self._match_face_in_frame,
                raw_frame,
                edge.persons,
                inv.face_embeddings,
                face_stats,
            )
            self._flow_check(
                inv, "face", face_hit is not None, camera_id,
                face_hit[0] if face_hit is not None else face_stats.get("best_sim"),
                dedupe=f"{target_idx}", threshold=self.face_threshold,
                faces_detected=face_stats.get("faces"),
            )
            if face_hit is not None:
                best_sim, matched_bbox, emb_list = face_hit
                inv.cooldowns[ckey] = now + 6.5
                if self._active is None or self._active.id != inv.id or inv.status != "active":
                    return
                await self._emit_confirmed_match(
                    inv=inv,
                    camera_id=camera_id,
                    kind="identity_sighting",
                    ev_type="person:suspect",
                    severity="critical",
                    confidence=round(best_sim, 3),
                    description=(
                        f"InsightFace biometric match on {camera_id} "
                        f"(cosine similarity {best_sim:.2f} >= {self.face_threshold:.2f})."
                    ),
                    model="face-recognition-live",
                    raw_frame=raw_frame,
                    annotated_frame=annotated_frame,
                    bbox=matched_bbox,
                    identity_id=suspect_id,
                    identity_label=suspect_label,
                    embedding=emb_list,
                    vlm_meta={"stage": 2, "model": "insightface-buffalo_sc", "latency_ms": 34.0, "key_index": -1},
                    flow_thinking=(
                        f"InsightFace biometric match on {camera_id} "
                        f"(cosine similarity {best_sim:.2f} >= {self.face_threshold:.2f})."
                    ),
                )
                return
            if edge.person_count <= 0:
                inv.cooldowns[ckey] = now + 1.5
                return

        if not edge.persons:
            return

        # 2. Body ReID 96-d Spatial HSV Signature + Clothing Color (when face not matched)
        if inv.reid_signatures:
            target_col = (
                extract_color_from_text(target.get("color"))
                or extract_color_from_text(target.get("clothing"))
                or inv.ref_dominant_color
            )
            best_reid_sim = 0.0
            best_pb: EdgeBox | None = None
            for pb in edge.persons:
                sig = extract_visual_signature_96d(raw_frame, pb.bbox)
                if sig is None:
                    continue
                sim = max(cosine_sim(sig, ref_s) for ref_s in inv.reid_signatures)
                if target_col:
                    p_crop = crop_with_padding(raw_frame, pb.bbox, pad_ratio=0.05)
                    if color_match_ratio(p_crop, target_col) < 0.09:
                        sim *= 0.82
                if sim > best_reid_sim:
                    best_reid_sim = sim
                    best_pb = pb

            if best_pb is not None:
                self._flow_check(
                    inv, "reid", best_reid_sim >= self.reid_threshold, camera_id, best_reid_sim,
                    dedupe=f"{target_idx}", threshold=self.reid_threshold,
                )
            if best_pb is not None and best_reid_sim >= self.reid_threshold:
                inv.cooldowns[ckey] = now + 6.5
                if self._active is None or self._active.id != inv.id or inv.status != "active":
                    return
                await self._emit_confirmed_match(
                    inv=inv,
                    camera_id=camera_id,
                    kind="identity_sighting",
                    ev_type="person:reid_match",
                    severity="warning",
                    confidence=round(best_reid_sim, 3),
                    description=(
                        f"Body ReID appearance fallback match on {camera_id} "
                        f"(face occluded; HSV spatial similarity {best_reid_sim:.2f})."
                    ),
                    model="person-reid-search",
                    raw_frame=raw_frame,
                    annotated_frame=annotated_frame,
                    bbox=best_pb.bbox,
                    identity_id=suspect_id,
                    identity_label=suspect_label,
                    vlm_meta={"stage": 2, "model": "reid-hsv-96d", "latency_ms": 4.0, "key_index": -1},
                    flow_thinking=(
                        f"Body ReID appearance fallback match on {camera_id} "
                        f"(face occluded; HSV spatial similarity {best_reid_sim:.2f})."
                    ),
                )
                return

        # 3. Descriptive Person Query (clothing/text BOLO — runs standalone or when face/ReID inconclusive)
        has_text_desc = bool(
            inv.query_text.strip()
            or target.get("color")
            or target.get("clothing")
            or (target.get("extra") and str(target.get("extra")) != "Reference photo suspect")
        )
        if has_text_desc:
            clothing_col = extract_color_from_text(target.get("color")) or extract_color_from_text(
                target.get("clothing")
            )
            person_survivors: list[tuple[EdgeBox, np.ndarray, float | None]] = []
            for pb in edge.persons:
                crop = crop_with_padding(raw_frame, pb.bbox, pad_ratio=0.20)
                cand_ratio: float | None = None
                if clothing_col:
                    ratio = color_match_ratio(crop, clothing_col)
                    if ratio < 0.10:
                        self._flow_check(
                            inv, "hsv_prefilter", False, camera_id, ratio,
                            dedupe=f"{target_idx}", color=clothing_col, min_ratio=0.10, label="person",
                        )
                        continue
                    cand_ratio = ratio
                person_survivors.append((pb, crop, cand_ratio))

            if not person_survivors:
                return

            if clothing_col:
                person_survivors.sort(key=lambda item: float(item[2] or 0.0), reverse=True)
            person_survivors = person_survivors[:3]

            inv.cooldowns[ckey] = now + 6.5
            desc = format_target_description(target)
            for candidate_pb, candidate_crop, cand_ratio in person_survivors:
                self._flow_check(
                    inv, "hsv_prefilter", True, camera_id, cand_ratio, color=clothing_col, label="person",
                )
                self._flow(
                    inv.id, "search_confirm_start", state=inv, camera_id=camera_id,
                    description=desc, extra={"target": "person", "hsv_ratio": _safe_float(cand_ratio)},
                )
                vlm_res = await self.vlm.verify_crop(
                    camera_id, candidate_crop, build_candidate_confirm_prompt(desc)
                )
                if not vlm_res.ok:
                    self._flow_confirm_result(
                        inv, camera_id, vlm_res, confirmed=False, confidence=None,
                        reason=f"VLM error: {getattr(vlm_res, 'error', None)}",
                    )
                    continue
                matched_p = bool(vlm_res.data.get("match"))
                flow_conf = _safe_float(vlm_res.data.get("confidence", 0.82))
                self._flow_confirm_result(
                    inv, camera_id, vlm_res, confirmed=bool(matched_p and (flow_conf or 0.0) >= 0.50),
                    confidence=flow_conf, reason=vlm_res.data.get("reason"),
                )
                if not matched_p:
                    continue
                vlm_conf = float(vlm_res.data.get("confidence", 0.82))
                if vlm_conf < 0.50:
                    continue
                if self._active is None or self._active.id != inv.id or inv.status != "active":
                    return

                await self._emit_confirmed_match(
                    inv=inv,
                    camera_id=camera_id,
                    kind="search_match",
                    ev_type="person:bolo",
                    severity="warning",
                    confidence=round(vlm_conf, 3),
                    description=str(vlm_res.data.get("reason") or f"Matched person BOLO: {desc}"),
                    model="person-reid-search",
                    raw_frame=raw_frame,
                    annotated_frame=annotated_frame,
                    bbox=candidate_pb.bbox,
                    identity_id=suspect_id,
                    identity_label=suspect_label,
                    vlm_meta={
                        "stage": 2,
                        "model": vlm_res.model,
                        "latency_ms": vlm_res.latency_ms,
                        "key_index": vlm_res.key_index,
                    },
                    flow_thinking=getattr(vlm_res, "thinking", "") or "",
                )
                return

    def _match_face_in_frame(
        self,
        raw_frame: np.ndarray,
        persons: list[EdgeBox],
        ref_embeddings: list[np.ndarray],
        stats: dict[str, Any] | None = None,
    ) -> tuple[float, tuple[float, float, float, float], list[float]] | None:
        """Run InsightFace on person regions (and full frame if close-up) and compare cosine similarity."""
        faces = SharedModelHub.run_face_analysis(raw_frame)
        best_sim = -1.0
        best_bbox: tuple[float, float, float, float] | None = None
        best_emb: np.ndarray | None = None

        for f in faces:
            emb = getattr(f, "normed_embedding", None)
            if emb is None:
                emb = getattr(f, "embedding", None)
            if emb is None:
                continue
            arr = np.asarray(emb, dtype=np.float32)
            norm = float(np.linalg.norm(arr))
            if norm <= 1e-6:
                continue
            arr = arr / norm
            sim = max(cosine_sim(arr, ref_e) for ref_e in ref_embeddings)
            if sim > best_sim:
                best_sim = sim
                fb = getattr(f, "bbox", None)
                if fb is not None and len(fb) >= 4:
                    best_bbox = (float(fb[0]), float(fb[1]), float(fb[2]), float(fb[3]))
                else:
                    best_bbox = persons[0].bbox
                best_emb = arr

        # If full-frame det_size=(320,320) missed a smaller face inside a person bbox, probe top person crops
        if best_sim < self.face_threshold:
            fh, fw = raw_frame.shape[:2]
            for pb in persons[:4]:
                crop = crop_with_padding(raw_frame, pb.bbox, pad_ratio=0.18)
                bw = pb.bbox[2] - pb.bbox[0]
                bh = pb.bbox[3] - pb.bbox[1]
                x_off = max(0, int(pb.bbox[0] - bw * 0.18))
                y_off = max(0, int(pb.bbox[1] - bh * 0.18))
                sub_faces = SharedModelHub.run_face_analysis(crop, pad_fallback=True)
                for f in sub_faces:
                    emb = getattr(f, "normed_embedding", None)
                    if emb is None:
                        emb = getattr(f, "embedding", None)
                    if emb is None:
                        continue
                    arr = np.asarray(emb, dtype=np.float32)
                    norm = float(np.linalg.norm(arr))
                    if norm <= 1e-6:
                        continue
                    arr = arr / norm
                    sim = max(cosine_sim(arr, ref_e) for ref_e in ref_embeddings)
                    if sim > best_sim:
                        best_sim = sim
                        fb = getattr(f, "bbox", None)
                        if fb is not None and len(fb) >= 4 and crop.shape[1] > 0:
                            # Clamp mapped bbox to frame bounds (in case pad_fallback was used)
                            fx1 = max(0.0, min(float(fw), x_off + float(fb[0])))
                            fy1 = max(0.0, min(float(fh), y_off + float(fb[1])))
                            fx2 = max(fx1 + 2.0, min(float(fw), x_off + float(fb[2])))
                            fy2 = max(fy1 + 2.0, min(float(fh), y_off + float(fb[3])))
                            best_bbox = (fx1, fy1, fx2, fy2)
                        else:
                            best_bbox = pb.bbox
                        best_emb = arr

        if stats is not None:
            stats["faces"] = len(faces)
            stats["best_sim"] = best_sim if best_sim > -1.0 else None
        if best_sim >= self.face_threshold and best_bbox is not None and best_emb is not None:
            return best_sim, best_bbox, [round(float(x), 4) for x in best_emb[:32]]
        return None

    # ------------------------------------------------------------------ Path C: Plates (ALPR + Levenshtein <= 1)
    async def _check_plates(
        self,
        camera_id: str,
        raw_frame: np.ndarray,
        annotated_frame: np.ndarray,
        edge: EdgeSnapshot,
        inv: ActiveInvestigationState | None,
        target_plate: str | None,
        now: float,
    ) -> None:
        ckey = f"plate:{camera_id}:{target_plate or 'all'}"
        if inv is not None and now < inv.cooldowns.get(ckey, 0.0):
            return

        if self.mock and inv is not None and target_plate and camera_id in ("cam2", "cam4"):
            inv.cooldowns[ckey] = now + 9.0
            vb = edge.vehicles[0]
            self._flow_check(inv, "alpr", True, camera_id, 0.93, mock=True, plates_found=1)
            self._flow_check(inv, "plate_ocr", True, camera_id, 0.93, mock=True, distance=0)
            await self._emit_confirmed_match(
                inv=inv,
                camera_id=camera_id,
                kind="search_match",
                ev_type=f"plate:{target_plate}",
                severity="critical",
                confidence=0.93,
                description=f"ALPR plate match '{target_plate}' (edit distance 0) on {camera_id}.",
                model="alpr-webcam",
                raw_frame=raw_frame,
                annotated_frame=annotated_frame,
                bbox=vb.bbox,
                identity_id=f"plate_{target_plate}",
                identity_label=f"Plate {target_plate}",
                vlm_meta={"stage": 2, "model": "fast-alpr-onnx", "latency_ms": 22.0, "key_index": -1},
                flow_thinking=f"ALPR plate match '{target_plate}' (edit distance 0) on {camera_id}.",
            )
            return

        if self.mock:
            return

        plates = await asyncio.get_running_loop().run_in_executor(
            self._executor, SharedModelHub.run_alpr, raw_frame
        )
        if inv is not None:
            self._flow_check(
                inv, "alpr", bool(plates), camera_id,
                max((float(p.get("confidence", 0.0)) for p in plates), default=None) if plates else None,
                dedupe="det", plates_found=len(plates),
            )
        if not plates:
            return

        for p in plates:
            ocr_plate = normalize_plate_text(p["plate"])
            bbox = p.get("bbox") or (edge.vehicles[0].bbox if edge.vehicles else None)
            conf = float(p.get("confidence", 0.85))

            if target_plate:
                dist = levenshtein_distance(ocr_plate, target_plate)
                if inv is not None:
                    self._flow_check(
                        inv, "plate_ocr", dist <= 1, camera_id, conf,
                        dedupe="ocr", distance=dist,
                    )
                if dist <= 1 and inv is not None and inv.status == "active":
                    inv.cooldowns[ckey] = now + 8.0
                    await self._emit_confirmed_match(
                        inv=inv,
                        camera_id=camera_id,
                        kind="search_match",
                        ev_type=f"plate:{ocr_plate}",
                        severity="critical",
                        confidence=conf,
                        description=(
                            f"ALPR matched plate '{ocr_plate}' against BOLO '{target_plate}' "
                            f"(Levenshtein edit distance {dist})."
                        ),
                        model="alpr-webcam",
                        raw_frame=raw_frame,
                        annotated_frame=annotated_frame,
                        bbox=bbox,
                        identity_id=f"plate_{target_plate}",
                        identity_label=f"Vehicle Plate {target_plate}",
                        vlm_meta={"stage": 2, "model": "fast-alpr-onnx", "latency_ms": 26.0, "key_index": -1},
                        flow_thinking=(
                            f"ALPR matched plate '{ocr_plate}' against BOLO '{target_plate}' "
                            f"(Levenshtein edit distance {dist})."
                        ),
                    )
                    return

    # ------------------------------------------------------------------ Unified Evidence + Identity + Event Emitter
    async def _emit_confirmed_match(
        self,
        inv: ActiveInvestigationState,
        camera_id: str,
        kind: str,
        ev_type: str,
        severity: str,
        confidence: float,
        description: str,
        model: str,
        raw_frame: np.ndarray,
        annotated_frame: np.ndarray,
        bbox: tuple[float, float, float, float] | None,
        identity_id: str,
        identity_label: str,
        embedding: list[float] | None = None,
        vlm_meta: dict[str, Any] | None = None,
        flow_thinking: str = "",
    ) -> None:
        if self._active is None or self._active.id != inv.id or inv.status != "active":
            return

        ev_frame = annotated_frame.copy()
        if bbox is not None:
            x1, y1, x2, y2 = [int(v) for v in bbox]
            cv2.rectangle(ev_frame, (x1, y1), (x2, y2), (245, 200, 30), 2)
            cv2.putText(
                ev_frame,
                f"MATCH: {ev_type} ({confidence:.2f})",
                (max(6, x1), max(20, y1 - 8)),
                cv2.FONT_HERSHEY_SIMPLEX,
                0.52,
                (245, 200, 30),
                2,
                cv2.LINE_AA,
            )

        evidence_paths = await asyncio.to_thread(
            save_evidence_jpegs,
            self.event_bus.evidence_dir,
            camera_id,
            f"match_{ev_type}",
            ev_frame,
            raw_frame,
            bbox,
        )

        ts_now = iso_now()
        await asyncio.to_thread(
            self.event_bus.store.upsert_identity_sighting,
            identity_id,
            identity_label,
            camera_id,
            ts_now,
            confidence,
            evidence_paths,
            embedding,
            inv.id,
        )

        inv.match_count += 1
        self._flow(
            inv.id,
            "search_match",
            state=inv,
            camera_id=camera_id,
            confidence=_safe_float(confidence),
            confirmed=True,
            thinking=flow_thinking or description,
            description=description,
            extra={
                "kind": kind,
                "type": ev_type,
                "model": model,
                "match_count": inv.match_count,
            },
        )
        await self.event_bus.publish(
            {
                "ts": ts_now,
                "camera_id": camera_id,
                "kind": kind,
                "type": ev_type,
                "severity": severity,
                "confidence": confidence,
                "description": description,
                "model": model,
                "evidence": evidence_paths,
                "bbox": list(bbox) if bbox else None,
                "investigation_id": inv.id,
                "track_id": identity_id,
                "vlm": vlm_meta
                or {"stage": 2, "model": self.vlm.active_vision_model, "latency_ms": 0.0, "key_index": -1},
            }
        )
