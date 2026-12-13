# RETURN NOTES — Agent 03 · VLM Thinking Capture & Prompts

## 1. Summary of what I built
`VLMCallResult.thinking` (default ""), filled from JSON "thinking" > message `reasoning`/`reasoning_content` > `<think>` block,
whitespace-collapsed and capped at 600 chars with "…". New helper `extract_thinking(raw, message) -> (clean, thinking)`.
All four prompts ask for the field. Mock paths return context-aware thinking, also mirrored in `data["thinking"]`.
`reasoning_effort="none"` for Qwen is unchanged; `raw_text` and parser input are unchanged.

## 2. Files
### New
- live-vlm-webui/tests/unit/test_vlm_thinking.py
### Modified
- live-vlm-webui/src/live_vlm_webui/argus/vlm/key_router.py
- live-vlm-webui/src/live_vlm_webui/argus/demo_prompts.py

schemas.py, router.py, prompts.py untouched: replies are read with dict.get and parse_decision ignores extra keys.

### New JSON field per prompt
- Stage-1 (4A): `"thinking": "<1-2 short plain-text sentences: what you saw and why you chose these models>"`
- Stage-2 (4B, static and dynamic): `{"confirmed":bool,"reason":str,"thinking":str}` + 1-2 sentence instruction
- Query parse (4C): `"thinking":str` + 1-2 sentence instruction
- Candidate confirm (4D): `{"match":bool,"confidence":0-1,"reason":str,"thinking":str}` + instruction

### Captured mock thinking
- Stage-1: Mock scene shows Perimeter gate checkpoint with close-range subject near barrier; waking realtime-weapon-detection, pose-anomaly-live.
- Stage-2: Mock verify: realtime-weapon-detection evidence consistent. Subject is holding a dark handgun-shaped object in right hand.
- Stage-2 dynamic: Mock verify: 'Is it packed?' evidence consistent. Visual inspection of close-up crop confirms active violation/anomaly.
- 4D: Mock verify: candidate 'red sedan' evidence consistent. Color profile and vehicle/subject silhouette closely match the BOLO target.
- 4C: Mock BOLO parse: red sedan (kind: vehicle); face match not needed.

## 3. How to test / verify
`cd live-vlm-webui && MOCK=1 PYTHONPATH=src python -m pytest tests/unit -q`
Observed: **34 passed, 4 failed, 1 skipped. The whole suite is NOT green in this sandbox.**
test_key_router.py (unchanged) and test_vlm_thinking.py: all pass.
The unmodified code fails the same 4 tests:
- test_step2 `test_real_edge_yolo_and_pool_8gb_ram_safety`: needs Argus/ models and images; ultralytics also not installable (disk full).
- test_step5 (both tests): Argus/person-reid-search/target_person.jpg not in the handoff.
- test_step7: demo_data/suspect_ref.jpg not in the handoff.
The skip is test_argus_glue (Argus models repository absent).
Please rerun these 4 in the real repository. No call to the real Groq API was made (HTTP paths use httpx.MockTransport).

## 4. Contract adherence
- Deviations from CONTRACT: none in names/shapes. One change beyond the mission text: max_tokens raised
  (Stage-1 300→400, Stage-2/4D 150→220, 4C 220→300) so the extra field is less likely to truncate the JSON.
  This may add output tokens, latency and rate-limit usage.
- There is no cache-hit path or separate JSON-repair path in GroqVLMService; tolerant JSON extraction is part of the success path.
- Error results (HTTP, no keys, malformed payload, invalid JSON) carry thinking="".
- CONTRACT_FEEDBACK: none.

## 5. REQUESTED_CHANGES_FOR_OTHERS
None. Consumers should read `result.thinking`, not `result.data["thinking"]` (the latter is not truncated).

## 6. Stubs I used locally
None.

## 7. Known gaps / follow-ups / risks
- Real-model compliance, latency and truncation rate with the longer prompts are unmeasured.
- "thinking" is last in each schema, so it is an explanation written after the verdict, not reasoning that precedes it.
- Existing behaviour, not changed: if a model rejects `reasoning_effort`, the retry omits it, which may turn provider reasoning on.
