#!/usr/bin/env bash
# 1-Command Launcher for Project ARGUS 6-Camera Live Demo (8GB RAM Mac Optimized)
#
# Usage:
#   ./start_demo.sh --mock    # Run offline simulation (MOCK=1, no cameras or Groq keys needed)
#   ./start_demo.sh           # Run LIVE mode (real YOLOv8n + specialists + Groq 20-key router + ngrok)
#   ./start_demo.sh --dev     # Run Next.js in dev hot-reload mode instead of low-RAM production server
#   ./start_demo.sh --no-ngrok # Skip auto-starting ngrok tunnel

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
VENV_PY="${ROOT_DIR}/live-vlm-webui/.venv/bin/python"
DASH_DIR="${ROOT_DIR}/dashboard"

MOCK_MODE="${MOCK:-0}"
DEV_UI=0
USE_NGROK="${USE_NGROK:-1}"

for arg in "$@"; do
  case "$arg" in
    --mock)
      MOCK_MODE="1"
      ;;
    --live)
      MOCK_MODE="0"
      ;;
    --dev)
      DEV_UI=1
      ;;
    --no-ngrok)
      USE_NGROK=0
      ;;
  esac
done

export MOCK="$MOCK_MODE"
export PYTHONPATH="${ROOT_DIR}/live-vlm-webui/src"
export ARGUS_DEVICE="${ARGUS_DEVICE:-cpu}"
export ARGUS_TORCH_THREADS="${ARGUS_TORCH_THREADS:-2}"
export ARGUS_MAX_LOADED_MODELS="${ARGUS_MAX_LOADED_MODELS:-3}"
export ARGUS_VRAM_SAFETY_MARGIN_MB="${ARGUS_VRAM_SAFETY_MARGIN_MB:-900}"

echo "=================================================================="
echo "  PROJECT ARGUS — 6-Camera Live VLM Surveillance Grid"
echo "  Mode: $( [[ "$MOCK" == "1" ]] && echo "MOCK=1 (Offline Simulation)" || echo "LIVE (Hardware + Groq 20-Key Pool)" )"
echo "  8GB Mac Guards: device=${ARGUS_DEVICE} | max_loaded=${ARGUS_MAX_LOADED_MODELS} | torch_threads=${ARGUS_TORCH_THREADS}"
echo "=================================================================="

API_PID=""
UI_PID=""
NGROK_PID=""
cleanup() {
  echo ""
  echo "[ARGUS] Shutting down services..."
  [[ -n "$NGROK_PID" ]] && kill "$NGROK_PID" 2>/dev/null || true
  [[ -n "$UI_PID" ]] && kill "$UI_PID" 2>/dev/null || true
  [[ -n "$API_PID" ]] && kill "$API_PID" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

# 1. Build Next.js production bundle if missing or if dashboard/src changed (uses ~85MB RAM vs ~650MB in `next dev`)
if [[ "$DEV_UI" -eq 0 ]]; then
  if [[ ! -f "${DASH_DIR}/.next/BUILD_ID" ]] || [[ -n "$(find "${DASH_DIR}/src" -type f -newer "${DASH_DIR}/.next/BUILD_ID" 2>/dev/null)" ]]; then
    echo "[ARGUS] Building Next.js production bundle for low-RAM serving..."
    (cd "$DASH_DIR" && NODE_OPTIONS="--max-old-space-size=1024" npm run build)
  fi
fi

# 2. Launch FastAPI Backend (:8000)
echo "[ARGUS] Starting FastAPI Orchestrator on http://localhost:8000 ..."
"$VENV_PY" -m live_vlm_webui.argus.api_server &
API_PID=$!

# 3. Launch Next.js Dashboard (:3000)
echo "[ARGUS] Starting Next.js Dashboard on http://localhost:3000 ..."
if [[ "$DEV_UI" -eq 1 ]]; then
  (cd "$DASH_DIR" && NODE_OPTIONS="--max-old-space-size=512" ./node_modules/.bin/next dev -p 3000) &
  UI_PID=$!
else
  (cd "$DASH_DIR" && NODE_OPTIONS="--max-old-space-size=384" ./node_modules/.bin/next start -p 3000) &
  UI_PID=$!
fi

# 4. Launch ngrok tunnel (:8000 -> Twilio WhatsApp webhook) if installed
NGROK_INFO=""
if [[ "$USE_NGROK" -eq 1 ]] && command -v ngrok >/dev/null 2>&1; then
  WA_ENV="${ROOT_DIR}/whatsapp_feature/.env"
  NGROK_CFG_URL="${NGROK_PUBLIC_URL:-}"
  if [[ -z "$NGROK_CFG_URL" && -f "$WA_ENV" ]]; then
    NGROK_CFG_URL="$(grep -E '^NGROK_PUBLIC_URL=' "$WA_ENV" | head -n1 | cut -d= -f2- | tr -d '[:space:]')"
  fi
  NGROK_HOST="${NGROK_CFG_URL#https://}"
  NGROK_HOST="${NGROK_HOST#http://}"
  NGROK_HOST="${NGROK_HOST%%/*}"

  pkill -f "ngrok http .*8000" 2>/dev/null || true
  : > /tmp/argus_ngrok.log
  if [[ -n "$NGROK_HOST" && "$NGROK_HOST" != *"your-ngrok"* ]]; then
    echo "[ARGUS] Starting ngrok tunnel (--url=https://${NGROK_HOST}) ..."
    ngrok http --url="https://${NGROK_HOST}" 8000 --log=stdout >/tmp/argus_ngrok.log 2>&1 &
    NGROK_PID=$!
    sleep 1.2
    if ! kill -0 "$NGROK_PID" 2>/dev/null; then
      echo "[ARGUS] Static ngrok domain unavailable; falling back to ephemeral ngrok http 8000 ..."
      ngrok http 8000 --log=stdout >/tmp/argus_ngrok.log 2>&1 &
      NGROK_PID=$!
      sleep 1.5
    fi
  else
    echo "[ARGUS] Starting ephemeral ngrok tunnel on port 8000 ..."
    ngrok http 8000 --log=stdout >/tmp/argus_ngrok.log 2>&1 &
    NGROK_PID=$!
    sleep 1.5
  fi
  LIVE_NGROK_URL="$(grep -oE 'https://[a-zA-Z0-9.-]+\.ngrok[-a-zA-Z0-9.]*' /tmp/argus_ngrok.log | head -n1 || true)"
  if [[ -n "$LIVE_NGROK_URL" ]]; then
    NGROK_INFO="${LIVE_NGROK_URL}/webhook"
  elif [[ -n "$NGROK_HOST" ]]; then
    NGROK_INFO="https://${NGROK_HOST}/webhook (check /tmp/argus_ngrok.log)"
  fi
fi

echo ""
echo "[ARGUS] Ready:"
echo "  -> Dashboard : http://localhost:3000"
echo "  -> API / Docs: http://localhost:8000/docs"
[[ -n "$NGROK_INFO" ]] && echo "  -> Twilio Webhook: ${NGROK_INFO}"
echo "  Press Ctrl+C to stop all services."
echo ""

wait
