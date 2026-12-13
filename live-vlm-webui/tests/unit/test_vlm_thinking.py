"""VLM thinking capture: extraction, truncation, prompts, real HTTP paths and MOCK=1."""

from __future__ import annotations

import json

import httpx
import numpy as np
import pytest

from live_vlm_webui.argus.demo_prompts import (
    STATIC_VERIFY_PROMPTS,
    build_candidate_confirm_prompt,
    build_police_query_prompt,
    build_stage1_router_prompt,
    get_stage2_verify_prompt,
)
from live_vlm_webui.argus.vlm.key_router import (
    DEFAULT_FALLBACK_MODEL,
    DEFAULT_PRIMARY_MODEL,
    GroqVLMService,
    VLMCallResult,
    extract_thinking,
)

FRAME = np.zeros((64, 64, 3), dtype=np.uint8)
KEYS = [f"gsk_live_test_{i:02d}_abcdefgh" for i in range(10)]


class _Registry:
    def specs(self):
        return []


def _reply(content, **message):
    return httpx.Response(200, json={"choices": [{"message": {"content": content, **message}}]})


def _service(handler):
    return GroqVLMService(keys=KEYS, mock=False, transport=httpx.MockTransport(handler))


def test_default_is_empty():
    assert VLMCallResult({}, "", "m", 1, 0, 0.0).thinking == ""


def test_think_block():
    clean, thinking = extract_thinking('<THINK>saw\n  a bag</think>{"a":1}')
    assert (clean, thinking) == ('{"a":1}', "saw a bag")


def test_json_key_and_reasoning_fields():
    assert extract_thinking('{"thinking":"from json"}')[1] == "from json"
    assert extract_thinking("{}", {"reasoning": "r"})[1] == "r"
    assert extract_thinking("{}", {"reasoning_content": "rc"})[1] == "rc"


def test_priority_order():
    msg = {"reasoning": "field"}
    assert extract_thinking('<think>block</think>{"thinking":"json"}', msg)[1] == "json"
    assert extract_thinking("<think>block</think>{}", msg)[1] == "field"
    assert extract_thinking("<think>block</think>{}", {})[1] == "block"


@pytest.mark.parametrize("value", [None, 5, ["x"], "   "])
def test_unusable_json_value_falls_through(value):
    raw = json.dumps({"thinking": value})
    assert extract_thinking(raw, {"reasoning": "field"})[1] == "field"


def test_truncation():
    long = extract_thinking(json.dumps({"thinking": "x" * 900}))[1]
    assert len(long) == 600 and long.endswith("\u2026")
    assert extract_thinking(json.dumps({"thinking": "y" * 600}))[1] == "y" * 600


def test_every_prompt_asks_for_thinking():
    prompts = [
        *STATIC_VERIFY_PROMPTS.values(),
        build_stage1_router_prompt(_Registry()),
        get_stage2_verify_prompt("other", dynamic_verify={"other": "Is it open?"}),
        build_police_query_prompt("red car"),
        build_candidate_confirm_prompt("red car"),
    ]
    assert all('"thinking"' in p for p in prompts)


@pytest.mark.asyncio
@pytest.mark.parametrize("first_status", [401, 429])
async def test_retry_still_yields_thinking(first_status):
    calls = []

    def handler(request):
        calls.append(1)
        if len(calls) == 1:
            return httpx.Response(first_status, json={"error": {}})
        return _reply('{"confirmed":true}', reasoning="after retry")

    svc = _service(handler)
    try:
        res = await svc.verify_crop("cam1", FRAME, "q")
        assert res.ok and res.thinking == "after retry" and len(calls) == 2
    finally:
        await svc.close()


@pytest.mark.asyncio
async def test_fallback_flip_keeps_thinking_and_qwen_reasoning_stays_off():
    bodies = []
    fb_model = "test/fallback-vision-model"

    def handler(request):
        bodies.append(json.loads(request.content))
        if bodies[-1]["model"] == DEFAULT_PRIMARY_MODEL:
            return httpx.Response(404, json={"error": {"code": "model_not_found"}})
        return _reply('<think>x</think>{"confirmed":true,"thinking":"saw flame"}')

    svc = GroqVLMService(
        keys=KEYS,
        mock=False,
        fallback_model=fb_model,
        transport=httpx.MockTransport(handler),
    )
    try:
        res = await svc.verify_crop("cam1", FRAME, "q")
        assert res.model == fb_model and res.fallback_used
        assert res.thinking == "saw flame"
        assert res.data["confirmed"] is True
        assert bodies[0]["reasoning_effort"] == "none"
    finally:
        await svc.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("status,content", [(400, ""), (500, ""), (200, "<think>hm</think>nope")])
async def test_error_paths_have_empty_thinking(status, content):
    def handler(request):
        if status == 200:
            return _reply(content, reasoning="ignored")
        return httpx.Response(status, json={"error": {}})

    svc = _service(handler)
    try:
        res = await svc.verify_crop("cam1", FRAME, "q")
        assert not res.ok and res.thinking == ""
    finally:
        await svc.close()


@pytest.mark.asyncio
async def test_mock_thinking_is_contextual():
    weapon = get_stage2_verify_prompt("realtime-weapon-detection")
    packed = get_stage2_verify_prompt("o", {"o": "Is it packed?"})
    svc = GroqVLMService(mock=True)
    try:
        s1 = await svc.route_scene("cam6", FRAME, "p")
        s2 = await svc.verify_crop("cam6", FRAME, weapon)
        dyn = await svc.verify_crop("cam3", FRAME, packed)
        s4d = await svc.verify_crop("cam2", FRAME, build_candidate_confirm_prompt("red sedan"))
        q = await svc.parse_police_query("Find a red sedan")
    finally:
        await svc.close()
    assert s1.thinking.startswith("Mock scene shows")
    assert "realtime-weapon-detection" in s1.thinking
    assert s2.thinking.startswith("Mock verify: realtime-weapon-detection evidence consistent")
    assert "Is it packed?" in dyn.thinking
    assert "red sedan" in s4d.thinking
    assert q.thinking.startswith("Mock BOLO parse: red sedan")
    for res in (s1, s2, dyn, s4d, q):
        assert res.data["thinking"] == res.thinking
        print(res.thinking)
