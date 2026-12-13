# ARGUS V2 — Agent Arena Overhaul · Orchestration Guide

## The 10 sessions (all can run in parallel — they only share `CONTRACT/`)
| # | Zip | Layer | Owns (existing) | Creates |
|---|-----|-------|-----------------|---------|
| 01 | `ARGUS_HANDOFF_01_flow_bus_api.zip` | BE | `api_server.py`, `app.py` | `agent_flow.py`, `model_catalog.py` |
| 02 | `…02_pool_lifecycle.zip` | BE | `pool.py` | — |
| 03 | `…03_vlm_thinking.zip` | BE | `vlm/key_router.py`, `demo_prompts.py` (+ additive `schemas/router/prompts`) | — |
| 04 | `…04_camera_worker_flow.zip` | BE | `camera_worker.py` | — |
| 05 | `…05_live_search_flow.zip` | BE | `live_search.py` | — |
| 06 | `…06_fe_data_layer_assets.zip` | FE | `lib/types.ts`, `context/EventStreamContext.tsx` | `lib/avatars.ts`, `lib/flowStore.ts`, `hooks/*`, `AvatarImage.tsx`, **all 46 assets** |
| 07 | `…07_fe_theme_shell.zip` | FE | `globals.css`, `tailwind.config.ts`, `TopNav.tsx`, `layout.tsx` | `app/agents/*`, `components/agents/ui/*` |
| 08 | `…08_fe_agent_arena.zip` | FE | `app/page.tsx` | `components/agents/arena/*` |
| 09 | `…09_fe_agent_pool.zip` | FE | `app/system/page.tsx` | `components/agents/pool/*` |
| 10 | `…10_fe_live_workflow.zip` | FE | `app/investigate/page.tsx` | `components/agents/workflow/*` |

## How to run each session
1. Start a fresh Claude session, attach one zip.
2. Say: **"Extract the zip and execute PROMPT.md."**
3. Collect the `RETURN_<NN>_<name>.zip` it produces.

## Why parallel is safe
- Exactly one owner per existing file; new files are confined to disjoint prefixes — `tools/package_return.py` refuses to build a return zip that violates this, so the ten return zips can never collide.
- All cross-agent interfaces (event schema, Python callbacks, TS hooks/props, CSS class names) are frozen in `CONTRACT/CONTRACT.md`.

## Integration (give to the main codebase agent with the 10 return zips)
Apply order: **06 → 07 → 01 → 02 → 03 → 04 → 05 → 08 → 09 → 10**, then:
1. Extract each return zip over the repo root (paths are repo-relative; no file appears in two zips).
2. Read every `RETURN_NOTES.md`; apply all `REQUESTED_CHANGES_FOR_OTHERS`; resolve `CONTRACT_FEEDBACK`.
3. Backend: `cd live-vlm-webui && MOCK=1 PYTHONPATH=src pytest tests/unit -q`.
4. Frontend: `cd dashboard && npm ci && npx tsc --noEmit && npm run build`.
5. Run `./start_demo.sh` with `MOCK=1`; open `/agents`; confirm: thought bubbles show real Stage-1/2 text, pool bays animate on a forced eviction (3+ models across cameras), graph pulses match the trace.
6. Check `curl :8000/api/agent-flow`, `/api/pool`, `/api/models`; `/ws/agent-flow` streams.
7. Contract smoke: every event in `CONTRACT/event_examples.jsonl` renders in graph + trace; every stage/action in the CONTRACT §2.2 table is emitted by at least one backend path.
