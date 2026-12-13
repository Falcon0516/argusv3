"""
whatsapp_handler.py — ARGUS WhatsApp Command, Guardrail Q&A, Clue Accumulation,
and Suspect Alert Bridge.

Mounts onto ARGUS FastAPI (`api_server.py` on port 8000) AND supports standalone
mode (`python whatsapp_handler.py` on port 8001).

Capabilities:
  - POST /webhook   — Twilio WhatsApp webhook (text, Sarvam voice notes, image+caption, clue accumulation, ARGUS system Q&A, /status, /stop)
  - GET  /audio/{f} — Serves Sarvam TTS `.mp4`/`.wav` audio files for Twilio delivery
  - GET  /api/whatsapp/status — Safe operational telemetry for dashboard / ops check
  - Cooldown-throttled outbound alerts when ARGUS identifies a suspect (`search_match` / `identity_sighting`):
      sends 1 annotated evidence frame + Groq NL description + Sarvam TTS speech audio
      to BOTH `OFFICE_WHATSAPP_TO` and the triggering WhatsApp sender (`From`).
"""

from __future__ import annotations

import asyncio
import base64
from collections import deque
from contextlib import asynccontextmanager
import logging
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
from typing import Any, Callable
import uuid

from dotenv import load_dotenv
from fastapi import APIRouter, FastAPI, Form, Request
from fastapi.responses import FileResponse, JSONResponse, Response
import requests
from twilio.rest import Client as TwilioClient

try:
    from . import ai_services
except ImportError:
    import ai_services  # type: ignore[no-redef]

load_dotenv(Path(__file__).resolve().parent / ".env", override=False)

logger = logging.getLogger("argus.whatsapp")

AUDIO_TMP_DIR = Path(tempfile.gettempdir()) / "argus_whatsapp_audio"
AUDIO_TMP_DIR.mkdir(parents=True, exist_ok=True)


def _normalize_whatsapp_addr(raw: str | None) -> str:
    s = (raw or "").strip()
    if not s:
        return ""
    if s.lower().startswith("whatsapp:"):
        num = s.split(":", 1)[1]
    else:
        num = s
    # Strip spaces, dashes, parentheses so formats like "whatsapp: +91 9999900000" become "whatsapp:+919999900000"
    cleaned = "".join(ch for ch in num if ch.isdigit() or ch == "+")
    if not cleaned:
        return s
    if not cleaned.startswith("+"):
        cleaned = f"+{cleaned}"
    return f"whatsapp:{cleaned}"


def _mask_addr(addr: str | None) -> str | None:
    s = (addr or "").strip()
    if not s:
        return None
    if len(s) <= 8:
        return "***"
    return f"{s[:12]}...{s[-4:]}"


def _convert_wav_to_whatsapp_audio(wav_path: str, mp4_path: str) -> bool:
    """Convert WAV to M4A/AAC (.mp4) so WhatsApp plays inline voice notes cleanly."""
    if sys.platform == "darwin" and shutil.which("afconvert"):
        try:
            subprocess.run(
                ["afconvert", "-f", "m4af", "-d", "aac", wav_path, mp4_path],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                check=True,
            )
            return True
        except Exception as e:
            logger.warning("macOS afconvert failed: %s", e)
    elif shutil.which("ffmpeg"):
        try:
            subprocess.run(
                ["ffmpeg", "-y", "-i", wav_path, "-c:a", "aac", "-b:a", "64k", mp4_path],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                check=True,
            )
            return True
        except Exception as e:
            logger.warning("FFmpeg conversion failed: %s", e)
    return False


class ArgusWhatsAppBridge:
    """Stateful WhatsApp + Sarvam dispatcher bridging Twilio with ARGUS LiveSearchEngine."""

    def __init__(self, runtime_getter: Callable[[], Any | None] | None = None) -> None:
        self._runtime_getter = runtime_getter or (lambda: None)
        self.user_sessions: dict[str, dict[str, Any]] = {}
        self.last_sender: str = ""
        self.last_language: str = "en"
        self.last_public_base_url: str = os.getenv("NGROK_PUBLIC_URL", "").strip().rstrip("/")
        self.alert_cooldown_s: float = float(os.getenv("WHATSAPP_ALERT_COOLDOWN_S", "25.0"))
        self.global_cooldown_s: float = float(os.getenv("WHATSAPP_GLOBAL_COOLDOWN_S", "8.0"))
        self._pair_cooldowns: dict[tuple[str, str], float] = {}
        self._global_last_alert: float = 0.0
        self._inv_context: dict[str, dict[str, Any]] = {}
        self._recent_prompt_by_phone: dict[str, tuple[float, str, str]] = {}
        self.alerts_sent: int = 0
        self.recent_alerts: deque[dict[str, Any]] = deque(maxlen=20)
        self._standalone_backend_url: str = os.getenv("BACKEND_BASE_URL", "http://127.0.0.1:8000").rstrip("/")

    # ------------------------------------------------------------------ config
    @property
    def twilio_sid(self) -> str:
        return os.getenv("TWILIO_ACCOUNT_SID", "").strip()

    @property
    def twilio_token(self) -> str:
        return os.getenv("TWILIO_AUTH_TOKEN", "").strip()

    @property
    def twilio_from(self) -> str:
        return _normalize_whatsapp_addr(os.getenv("TWILIO_WHATSAPP_FROM", "whatsapp:+14155238886"))

    @property
    def office_to(self) -> str:
        raw = (
            os.getenv("OFFICE_WHATSAPP_TO")
            or os.getenv("ARGUS_OFFICE_WHATSAPP_TO")
            or os.getenv("WHATSAPP_OFFICE_TO")
            or ""
        )
        return _normalize_whatsapp_addr(raw)

    def public_base_url(self) -> str:
        env_url = (os.getenv("NGROK_PUBLIC_URL") or os.getenv("PUBLIC_BASE_URL") or "").strip().rstrip("/")
        if self.last_public_base_url and (
            not env_url or "your-ngrok" in env_url or self.last_public_base_url != env_url
        ):
            return self.last_public_base_url
        return env_url or self.last_public_base_url

    def capture_public_url(self, request: Request) -> None:
        fwd_host = (request.headers.get("x-forwarded-host") or "").split(",")[0].strip()
        fwd_proto = (request.headers.get("x-forwarded-proto") or "https").split(",")[0].strip()
        if fwd_host:
            self.last_public_base_url = f"{fwd_proto}://{fwd_host}".rstrip("/")
            return
        base = str(request.base_url).rstrip("/")
        if base and not any(local in base for local in ("localhost", "127.0.0.1", "0.0.0.0", "testserver")):
            self.last_public_base_url = base

    def _get_session(self, phone: str) -> dict[str, Any]:
        if phone not in self.user_sessions:
            self.user_sessions[phone] = {"language": "en", "history": []}
        return self.user_sessions[phone]

    # ------------------------------------------------------------------ Twilio helpers
    def send_whatsapp_message(self, to: str, body: str, media_url: str | None = None) -> bool:
        norm_to = _normalize_whatsapp_addr(to)
        if os.getenv("PYTEST_CURRENT_TEST"):
            logger.debug("Pytest active — skipping live Twilio send to %s", _mask_addr(norm_to))
            return False
        if not norm_to or not self.twilio_sid or not self.twilio_token:
            logger.debug("Twilio send skipped (missing creds or recipient)")
            return False
        try:
            client = TwilioClient(self.twilio_sid, self.twilio_token)
            kwargs: dict[str, Any] = {
                "from_": self.twilio_from,
                "to": norm_to,
                "body": body or " ",
            }
            if media_url and media_url.startswith(("http://", "https://")):
                kwargs["media_url"] = [media_url]
            msg = client.messages.create(**kwargs)
            logger.info("Twilio WhatsApp sent: SID=%s to=%s media=%s", msg.sid, _mask_addr(norm_to), bool(media_url))
            return True
        except Exception:
            logger.exception("Failed to send Twilio WhatsApp message to %s", _mask_addr(norm_to))
            return False

    def _download_twilio_media(self, media_url: str) -> bytes:
        auth = (self.twilio_sid, self.twilio_token) if (self.twilio_sid and self.twilio_token) else None
        resp = requests.get(media_url, auth=auth, timeout=30)
        resp.raise_for_status()
        return resp.content

    def _synthesize_public_audio(self, text: str, language: str) -> str | None:
        base = self.public_base_url()
        if not base or not base.startswith(("http://", "https://")):
            return None
        tts_bytes = ai_services.text_to_speech(text, language)
        if not tts_bytes:
            return None
        audio_id = uuid.uuid4().hex
        wav_name = f"argus_{audio_id}.wav"
        wav_path = str(AUDIO_TMP_DIR / wav_name)
        mp4_name = f"argus_{audio_id}.mp4"
        mp4_path = str(AUDIO_TMP_DIR / mp4_name)
        with open(wav_path, "wb") as f:
            f.write(tts_bytes)
        if _convert_wav_to_whatsapp_audio(wav_path, mp4_path):
            return f"{base}/audio/{mp4_name}"
        return f"{base}/audio/{wav_name}"

    # ------------------------------------------------------------------ ARGUS bridge
    async def _get_active_investigation(self) -> dict[str, Any] | None:
        rt = self._runtime_getter()
        if rt is not None and rt.search_engine is not None:
            return rt.search_engine.active_summary()
        try:
            resp = await asyncio.to_thread(
                requests.get, f"{self._standalone_backend_url}/api/investigations", timeout=10
            )
            return resp.json().get("active") if resp.ok else None
        except Exception:
            return None

    async def _gather_live_context(self) -> str:
        rt = self._runtime_getter()
        snap: dict[str, Any] | None = None
        recent: list[dict[str, Any]] = []
        if rt is not None:
            snap = rt.system_snapshot()
            try:
                recent = await asyncio.to_thread(rt.event_bus.store.query_events, 6, None, None, None)
            except Exception:
                recent = []
        else:
            try:
                sr = await asyncio.to_thread(requests.get, f"{self._standalone_backend_url}/api/system", timeout=8)
                if sr.ok:
                    snap = sr.json()
                er = await asyncio.to_thread(requests.get, f"{self._standalone_backend_url}/api/events?limit=6", timeout=8)
                if er.ok:
                    recent = er.json().get("events") or []
            except Exception:
                pass
        return ai_services.build_argus_live_context(snap, recent)

    async def _start_search(
        self,
        *,
        query_text: str,
        images: list[bytes] | None,
        phone: str,
        language: str,
    ) -> dict[str, Any]:
        rt = self._runtime_getter()
        if rt is not None and rt.search_engine is not None:
            inv = await rt.search_engine.start_investigation(
                query_text=query_text,
                images=list(images or []),
            )
            cam_count = len(rt.cameras)
        else:
            payload = {
                "query_text": query_text,
                "images": [base64.b64encode(img).decode("ascii") for img in (images or [])],
            }
            resp = await asyncio.to_thread(
                requests.post,
                f"{self._standalone_backend_url}/api/investigations",
                json=payload,
                timeout=30,
            )
            resp.raise_for_status()
            inv = resp.json()
            cam_count = 0

        inv_id = str(inv.get("id") or "")
        if inv_id:
            self._inv_context[inv_id] = {
                "from_phone": _normalize_whatsapp_addr(phone),
                "language": language,
                "query_text": query_text,
            }
        self._recent_prompt_by_phone[phone] = (time.monotonic(), query_text, language)
        inv["_cam_count"] = cam_count
        return inv

    async def _add_clue(
        self,
        *,
        inv_id: str,
        clue_text: str,
        images: list[bytes] | None,
        phone: str,
        language: str,
    ) -> dict[str, Any]:
        rt = self._runtime_getter()
        if rt is not None and rt.search_engine is not None:
            inv = await rt.search_engine.add_clue(
                inv_id=inv_id,
                clue_text=clue_text,
                images=list(images or []),
                source="whatsapp",
            )
            cam_count = len(rt.cameras)
        else:
            payload = {
                "clue_text": clue_text,
                "images": [base64.b64encode(img).decode("ascii") for img in (images or [])],
                "source": "whatsapp",
            }
            resp = await asyncio.to_thread(
                requests.post,
                f"{self._standalone_backend_url}/api/investigations/{inv_id}/clues",
                json=payload,
                timeout=30,
            )
            resp.raise_for_status()
            inv = resp.json()
            cam_count = 0

        ctx = self._inv_context.setdefault(inv_id, {})
        ctx["from_phone"] = _normalize_whatsapp_addr(phone)
        ctx["language"] = language
        ctx["query_text"] = str(inv.get("query_text") or ctx.get("query_text") or "")
        inv["_cam_count"] = cam_count
        return inv

    async def _stop_active_search(self) -> dict[str, Any] | None:
        rt = self._runtime_getter()
        if rt is not None and rt.search_engine is not None:
            summary = rt.search_engine.active_summary()
            if not summary:
                return None
            return await rt.search_engine.stop_investigation(summary["id"])
        resp = await asyncio.to_thread(
            requests.get, f"{self._standalone_backend_url}/api/investigations", timeout=10
        )
        active = resp.json().get("active") if resp.ok else None
        if not active:
            return None
        stop_r = await asyncio.to_thread(
            requests.post,
            f"{self._standalone_backend_url}/api/investigations/{active['id']}/stop",
            timeout=10,
        )
        return stop_r.json() if stop_r.ok else active

    def _format_started_reply(self, inv: dict[str, Any], query_text: str, *, extra_note: str = "") -> str:
        targets = (inv.get("parsed_targets") or {}).get("targets") or []
        t_desc = ", ".join(
            f"{t.get('color') or ''} {t.get('type') or t.get('kind') or 'target'}"
            f"{(' (' + str(t.get('clothing')) + ')') if t.get('clothing') else ''}"
            f"{(' [' + str(t.get('plate')) + ']') if t.get('plate') else ''}".strip()
            for t in targets
        ) or (query_text or "Reference photo suspect")
        cam_note = f" across {inv['_cam_count']} camera(s)" if inv.get("_cam_count") else ""
        lines = [
            f"ARGUS BOLO Activated (ID {str(inv.get('id', ''))[:8]}){cam_note}.",
            f"Target: {t_desc}",
        ]
        if extra_note:
            lines.append(extra_note)
        lines.append("Send more clues or photos anytime to strengthen this search. Reply /stop to cancel.")
        return "\n".join(lines)

    def _format_clue_reply(self, inv: dict[str, Any], clue_text: str, *, extra_note: str = "") -> str:
        clues = inv.get("clues") or []
        targets = (inv.get("parsed_targets") or {}).get("targets") or []
        t_desc = ", ".join(
            f"{t.get('color') or ''} {t.get('type') or t.get('kind') or 'target'}"
            f"{(' wearing ' + str(t.get('clothing'))) if t.get('clothing') else ''}"
            f"{(' [' + str(t.get('plate')) + ']') if t.get('plate') else ''}".strip()
            for t in targets
        )
        face_n = inv.get("face_count")
        reid_n = inv.get("reid_count")
        sig_note = ""
        if face_n is not None and reid_n is not None:
            sig_note = f" | Profile: {face_n} face, {reid_n} ReID sig(s)"
        lines = [
            f"Clue #{len(clues)} accumulated into BOLO {str(inv.get('id', ''))[:8]}{sig_note}.",
            f"Strengthened target: {t_desc or clue_text}",
        ]
        if extra_note:
            lines.append(extra_note)
        lines.append("Cameras are re-scanning immediately with the updated evidence profile.")
        return "\n".join(lines)

    # ------------------------------------------------------------------ Unified Dispatcher
    async def _dispatch_message(
        self,
        *,
        phone: str,
        raw_text: str,
        language: str,
        image_bytes: bytes | None = None,
        voice_transcript: str | None = None,
        speak_reply: bool = False,
    ) -> dict[str, Any]:
        session = self._get_session(phone)
        session["language"] = language
        self.last_language = language

        active_inv = await self._get_active_investigation()
        has_active = active_inv is not None
        active_query = str(active_inv.get("query_text") or "") if active_inv else ""

        classified = await asyncio.to_thread(
            ai_services.classify_whatsapp_message,
            raw_text,
            language=language,
            has_image=image_bytes is not None,
            has_active_search=has_active,
            active_query=active_query,
        )
        intent = classified["intent"]
        eng_query = str(classified.get("english_query") or "").strip()

        vision_note = ""
        if image_bytes is not None and intent in ("START_SEARCH", "ADD_CLUE"):
            b64_img = base64.b64encode(image_bytes).decode("ascii")
            vision_note = await asyncio.to_thread(
                ai_services.analyze_suspect_image, b64_img, raw_text, language
            )

        action_res: dict[str, Any]
        reply_text: str

        if intent == "OUT_OF_SCOPE":
            reply_text = ai_services.guardrail_refusal_message(
                str(classified.get("reason") or "off_topic"), language
            )
            action_res = {"action": "guardrail_refused", "intent": intent, "reply": reply_text}

        elif intent == "GREETING":
            reply_text = ai_services.greeting_help_message(language, active_query or None)
            action_res = {"action": "greeting", "intent": intent, "reply": reply_text}

        elif intent == "STOP_SEARCH":
            stopped = await self._stop_active_search()
            reply_text = (
                f"ARGUS BOLO {stopped['id'][:8]} stopped."
                if stopped
                else "No active ARGUS search to stop."
            )
            action_res = {"action": "stop", "intent": intent, "reply": reply_text}

        elif intent == "SYSTEM_QUERY":
            live_ctx = await self._gather_live_context()
            reply_text = await asyncio.to_thread(
                ai_services.answer_system_query,
                raw_text or "/status",
                language,
                live_ctx,
                session["history"],
            )
            action_res = {"action": "system_query", "intent": intent, "reply": reply_text}

        elif intent == "ADD_CLUE" and active_inv is not None:
            clue_text = eng_query
            if not clue_text and image_bytes is None:
                clue_text = raw_text
            updated = await self._add_clue(
                inv_id=active_inv["id"],
                clue_text=clue_text,
                images=[image_bytes] if image_bytes is not None else None,
                phone=phone,
                language=language,
            )
            extra = f"Visual note: {vision_note}" if vision_note else ""
            reply_text = self._format_clue_reply(updated, clue_text, extra_note=extra)
            action_res = {
                "action": "clue_added",
                "intent": intent,
                "investigation_id": updated.get("id"),
                "clue_count": len(updated.get("clues") or []),
                "reply": reply_text,
            }

        else:
            # START_SEARCH (with optional image + caption, pairing recent prompt if photo sent alone)
            final_query = eng_query
            if image_bytes is not None and not final_query:
                recent = self._recent_prompt_by_phone.get(phone)
                if recent and (time.monotonic() - recent[0]) <= 90.0:
                    final_query = recent[1]
            inv = await self._start_search(
                query_text=final_query,
                images=[image_bytes] if image_bytes is not None else None,
                phone=phone,
                language=language,
            )
            extra = f"Visual note: {vision_note}" if vision_note else ""
            reply_text = self._format_started_reply(inv, final_query, extra_note=extra)
            action_res = {
                "action": (
                    "search_started_voice"
                    if voice_transcript is not None
                    else ("search_started_image" if image_bytes is not None else "search_started")
                ),
                "intent": intent,
                "investigation_id": inv.get("id"),
                "query_text": final_query,
                "reply": reply_text,
            }

        if voice_transcript is not None:
            action_res["transcript"] = voice_transcript
            outbound_text = f"Voice: _{voice_transcript}_\n\n{reply_text}"
        else:
            outbound_text = reply_text

        session["history"].append({"role": "user", "content": raw_text or "[Photo upload]"})
        session["history"].append({"role": "assistant", "content": reply_text})
        if len(session["history"]) > 12:
            session["history"] = session["history"][-12:]

        await asyncio.to_thread(self.send_whatsapp_message, phone, outbound_text)
        if speak_reply:
            audio_url = await asyncio.to_thread(self._synthesize_public_audio, reply_text, language)
            if audio_url:
                await asyncio.to_thread(self.send_whatsapp_message, phone, "ARGUS Voice Dispatch", audio_url)
                action_res["audio_url"] = audio_url
        return action_res

    # ------------------------------------------------------------------ Inbound entrypoints
    async def handle_text_message(self, phone: str, body: str) -> dict[str, Any]:
        language = await asyncio.to_thread(ai_services.detect_language, body)
        return await self._dispatch_message(
            phone=phone,
            raw_text=body,
            language=language,
            speak_reply=False,
        )

    async def handle_image_message(self, phone: str, body: str, media_url: str) -> dict[str, Any]:
        session = self._get_session(phone)
        language = (
            await asyncio.to_thread(ai_services.detect_language, body)
            if body.strip()
            else str(session.get("language") or "en")
        )
        try:
            image_bytes = await asyncio.to_thread(self._download_twilio_media, media_url)
        except Exception:
            logger.exception("Failed downloading WhatsApp image")
            await asyncio.to_thread(
                self.send_whatsapp_message,
                phone,
                "Could not download the reference image. Please resend.",
            )
            return {"action": "error", "error": "media_download_failed"}

        return await self._dispatch_message(
            phone=phone,
            raw_text=body,
            language=language,
            image_bytes=image_bytes,
            speak_reply=False,
        )

    async def handle_voice_message(
        self, phone: str, body: str, media_url: str, content_type: str
    ) -> dict[str, Any]:
        ext = ".ogg" if "ogg" in content_type else (".wav" if "wav" in content_type else ".mp3")
        tmp_path = str(AUDIO_TMP_DIR / f"inbound_{uuid.uuid4().hex}{ext}")
        try:
            audio_data = await asyncio.to_thread(self._download_twilio_media, media_url)
            with open(tmp_path, "wb") as f:
                f.write(audio_data)
            transcript = await asyncio.to_thread(ai_services.transcribe_audio, tmp_path)
        except Exception:
            logger.exception("Failed processing inbound voice note")
            transcript = ""
        finally:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass

        if not transcript:
            msg = "Sorry, could not transcribe your voice note. Please try again."
            await asyncio.to_thread(self.send_whatsapp_message, phone, msg)
            return {"action": "error", "error": "stt_failed"}

        language = await asyncio.to_thread(ai_services.detect_language, transcript)
        combined = f"{transcript} ({body.strip()})".strip() if body.strip() else transcript
        return await self._dispatch_message(
            phone=phone,
            raw_text=combined,
            language=language,
            voice_transcript=transcript,
            speak_reply=True,
        )

    # ------------------------------------------------------------------ Outbound alerts
    async def handle_search_event(self, ev: dict[str, Any]) -> None:
        """Cooldown-throttled alert with 1 evidence photo + NL description + Sarvam speech to BOTH office & sender."""
        if ev.get("kind") not in ("search_match", "identity_sighting"):
            return

        inv_id = str(ev.get("investigation_id") or "")
        cam_id = str(ev.get("camera_id") or "")
        now = time.monotonic()

        pair_key = (inv_id, cam_id)
        if now < self._pair_cooldowns.get(pair_key, 0.0):
            return
        if (now - self._global_last_alert) < self.global_cooldown_s:
            return

        ctx = self._inv_context.get(inv_id, {})
        sender_phone = str(ctx.get("from_phone") or self.last_sender or "").strip()
        office_phone = self.office_to
        recipients: list[str] = []
        for addr in (office_phone, sender_phone):
            norm = _normalize_whatsapp_addr(addr)
            if norm and norm not in recipients:
                recipients.append(norm)

        if not recipients:
            return

        self._pair_cooldowns[pair_key] = now + self.alert_cooldown_s
        self._global_last_alert = now

        rt = self._runtime_getter()
        cam_name = None
        if rt is not None:
            w = rt.get_camera(cam_id)
            if w is not None:
                cam_name = w.name

        query_text = str(ctx.get("query_text") or "")
        if not query_text and rt is not None and rt.search_engine is not None:
            active = rt.search_engine.active_summary()
            if active and active.get("id") == inv_id:
                query_text = str(active.get("query_text") or "")

        language = str(ctx.get("language") or self.last_language or "en")
        nl_text, spoken_text = await asyncio.to_thread(
            ai_services.describe_suspect_match,
            ev,
            query_text,
            language,
            camera_name=cam_name,
        )

        ev_media = ev.get("evidence") or {}
        rel_img = ev_media.get("frame") or ev_media.get("crop")
        base_url = self.public_base_url()
        img_url = f"{base_url}{rel_img}" if (rel_img and base_url.startswith(("http://", "https://"))) else None
        tts_url = await asyncio.to_thread(self._synthesize_public_audio, spoken_text, language)

        sent_ok = 0
        for rcpt in recipients:
            ok_img = await asyncio.to_thread(self.send_whatsapp_message, rcpt, nl_text, img_url)
            if ok_img:
                sent_ok += 1
            if tts_url:
                await asyncio.to_thread(self.send_whatsapp_message, rcpt, "Voice Alert", tts_url)

        self.alerts_sent += 1
        self.recent_alerts.appendleft(
            {
                "ts": ev.get("ts"),
                "investigation_id": inv_id,
                "camera_id": cam_id,
                "recipients": [_mask_addr(r) for r in recipients],
                "delivered": sent_ok,
                "has_image": bool(img_url),
                "has_tts": bool(tts_url),
                "description": nl_text[:280],
            }
        )

    def status_dict(self) -> dict[str, Any]:
        return {
            "twilio_configured": bool(self.twilio_sid and self.twilio_token),
            "sarvam_configured": bool(os.getenv("SARVAM_API_KEY", "").strip()),
            "office_to": _mask_addr(self.office_to),
            "last_sender": _mask_addr(self.last_sender),
            "from_number": _mask_addr(self.twilio_from),
            "public_url": self.public_base_url() or None,
            "cooldown_s": self.alert_cooldown_s,
            "alerts_sent": self.alerts_sent,
            "recent_alerts": list(self.recent_alerts)[:5],
        }


def create_whatsapp_router(bridge: ArgusWhatsAppBridge) -> APIRouter:
    """Create FastAPI router for `/webhook`, `/audio/{filename}`, and `/api/whatsapp/status`."""
    router = APIRouter(tags=["whatsapp"])

    @router.get("/api/whatsapp/status")
    async def whatsapp_status() -> dict[str, Any]:
        return bridge.status_dict()

    @router.get("/audio/{filename}")
    async def serve_audio(filename: str):
        safe_name = Path(filename).name
        file_path = AUDIO_TMP_DIR / safe_name
        if not file_path.is_file():
            return JSONResponse({"error": "File not found"}, status_code=404)
        if safe_name.endswith(".wav"):
            media_type = "audio/wav"
        elif safe_name.endswith(".mp4"):
            media_type = "audio/mp4"
        else:
            media_type = "audio/mpeg"
        return FileResponse(str(file_path), media_type=media_type, filename=safe_name)

    @router.post("/webhook")
    async def twilio_webhook(
        request: Request,
        From: str = Form(""),
        Body: str = Form(""),
        NumMedia: int = Form(0),
        MediaUrl0: str = Form(""),
        MediaContentType0: str = Form(""),
    ):
        bridge.capture_public_url(request)
        phone = _normalize_whatsapp_addr(From)
        if phone:
            bridge.last_sender = phone
        body = Body.strip()
        ctype = MediaContentType0.strip().lower()
        logger.info(
            "WhatsApp Inbound | from=%s | body=%r | media=%d | type=%s",
            _mask_addr(phone),
            body[:60],
            NumMedia,
            ctype,
        )

        result: dict[str, Any] = {"status": "ok"}
        try:
            if NumMedia > 0 and ctype.startswith("image/"):
                result = await bridge.handle_image_message(phone, body, MediaUrl0)
            elif NumMedia > 0 and ctype.startswith("audio/"):
                result = await bridge.handle_voice_message(phone, body, MediaUrl0, ctype)
            elif body:
                result = await bridge.handle_text_message(phone, body)
            else:
                await asyncio.to_thread(
                    bridge.send_whatsapp_message,
                    phone,
                    ai_services.greeting_help_message(bridge.last_language),
                )
        except Exception:
            logger.exception("Unhandled WhatsApp webhook error from %s", _mask_addr(phone))
            await asyncio.to_thread(
                bridge.send_whatsapp_message,
                phone,
                "ARGUS dispatch encountered an error processing your request. Please retry.",
            )

        if "application/json" in (request.headers.get("accept") or "").lower():
            return JSONResponse({"status": "ok", **result})
        return Response(
            content='<?xml version="1.0" encoding="UTF-8"?><Response></Response>',
            media_type="application/xml",
        )

    return router


# ---------------------------------------------------------------------------
# Standalone FastAPI server (optional port 8001 if run directly)
# ---------------------------------------------------------------------------
_standalone_bridge = ArgusWhatsAppBridge()


@asynccontextmanager
async def _standalone_lifespan(_app: FastAPI):
    logger.info("Standalone ARGUS WhatsApp Service online | public_url=%s", _standalone_bridge.public_base_url())
    yield


app = FastAPI(title="ARGUS WhatsApp Voice & Alert Gateway", version="2.0.0", lifespan=_standalone_lifespan)
app.include_router(create_whatsapp_router(_standalone_bridge))


@app.get("/health")
async def health_check() -> dict[str, Any]:
    return {"status": "ok", "service": "argus-whatsapp", **_standalone_bridge.status_dict()}


if __name__ == "__main__":
    import uvicorn

    port = int(os.getenv("WHATSAPP_PORT", os.getenv("PORT", "8001")))
    uvicorn.run(app, host="0.0.0.0", port=port)
