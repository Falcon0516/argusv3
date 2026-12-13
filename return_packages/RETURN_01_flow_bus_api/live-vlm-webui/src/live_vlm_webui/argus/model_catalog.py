"""Model catalog for the Agent Arena (CONTRACT ModelCatalogEntry) + pool-key parsing."""

from __future__ import annotations

from typing import Any

_FALLBACK_IDENTITY_ONLY = frozenset(
    {"face-recognition-live", "person-reid-search", "person-tracking-live", "alpr-webcam"}
)


def identity_only_models() -> frozenset[str]:
    try:
        from .camera_worker import IDENTITY_ONLY_MODELS

        return frozenset(IDENTITY_ONLY_MODELS)
    except Exception:
        return _FALLBACK_IDENTITY_ONLY


def split_pool_key(key: str) -> tuple[str, str | None]:
    """'model@cam1' -> ('model', 'cam1'); 'model' -> ('model', None)."""
    key = str(key or "")
    if "@" in key:
        model, cam = key.split("@", 1)
        return model, (cam or None)
    return key, None


def build_model_catalog(registry: Any) -> list[dict[str, Any]]:
    identity_only = identity_only_models()
    out: list[dict[str, Any]] = []
    for s in registry.specs():
        labels = sorted(s.alert_labels) if s.alert_labels else []
        out.append(
            {
                "name": s.name,
                "kind": s.kind,
                "severity": s.severity,
                "stateful": bool(s.stateful),
                "router_hint": s.router_hint,
                "alert_labels": labels,
                "identity_only": s.name in identity_only,
                "avatar_path": f"/avatars/models/{s.name}.png",
            }
        )
    return out
