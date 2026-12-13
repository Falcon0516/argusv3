# Project ARGUS v3 — 6-Camera Live VLM Surveillance Grid

Real-time multi-camera surveillance, two-stage VLM routing, specialist vision pipeline, cross-camera person/face/plate investigation (`LiveSearchEngine`), and Twilio WhatsApp + Sarvam AI voice/chat copilot.

## Included Model Weights

The repository includes all custom & YOLO model weights under 100 MB:
- `live-vlm-webui/yolov8n.pt` (YOLOv8n edge sentry)
- `live-vlm-webui/yolov8n-pose.pt` (pose estimation)
- `live-vlm-webui/yolov8s-worldv2.pt` (open-vocabulary YOLO-World)
- `Argus/fire-and-smoke-detection/models/fire_smoke.pt`
- `Argus/realtime-weapon-detection/models/weapon.pt`
- `Argus/shoplifting-detection/models/shoplifting.pt`
- `Argus/vandal-vision/models/vandalism.pth`

> **Note:** CLIP `ViT-B-32.pt` (~338 MB) is excluded from Git due to GitHub's 100 MB file limit and downloads automatically on first YOLO-World run if needed.

---

## Teammate Setup

### 1. Clone the repository
```bash
git clone https://github.com/Falcon0516/argusv3.git
cd argusv3
```

### 2. Python backend environment (Python 3.10–3.12 recommended)
```bash
python3 -m venv live-vlm-webui/.venv
source live-vlm-webui/.venv/bin/activate
pip install --upgrade pip
pip install -r requirements.txt
```

### 3. Next.js Dashboard dependencies
```bash
cd dashboard
npm install
npm run build
cd ..
```

### 4. Configure environment variables
Copy the templates and fill in your API keys (Groq, Twilio, Sarvam, etc.):
```bash
cp .env.example .env
cp live-vlm-webui/.env.example live-vlm-webui/.env
cp whatsapp_feature/.env.example whatsapp_feature/.env
```
If using Groq key rotation, you can also configure `live-vlm-webui/keys.json`.

### 5. Run Project ARGUS
```bash
./start_demo.sh             # Live mode (FastAPI :8000, Dashboard :3000, optional ngrok)
./start_demo.sh --no-ngrok  # Live mode without ngrok
./start_demo.sh --mock      # Offline simulation (no cameras or API keys needed)
./start_demo.sh --dev       # Next.js dev server with hot reload
```

Open **http://localhost:3000** for the dashboard and **http://localhost:8000/docs** for the FastAPI docs.
Twilio WhatsApp webhook endpoint: `POST /api/whatsapp/webhook` (and `/webhook/whatsapp`).
