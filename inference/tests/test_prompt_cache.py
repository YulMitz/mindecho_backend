"""Tests for OpenSpec change `add-anthropic-prompt-caching`.

Covers:
  - Default-off Anthropic prompt cache → string system prompt unchanged.
  - Flag enabled + eligible (>= 4096-token estimated) prefix → typed system
    blocks with cache_control on the final stable block.
  - Flag enabled + under-threshold prefix → no cache_control attached.
  - Gemini path unchanged regardless of the flag.
  - Anthropic provider preserves cache_creation_input_tokens /
    cache_read_input_tokens when SDK usage exposes them.
  - Provider returns existing input/output token fields when no cache keys
    are present.

Provider SDKs are stubbed (same pattern as test_router_errors.py) so the
tests never make live API calls.
"""

from __future__ import annotations

import asyncio
import os
import sys
import types
import unittest
from unittest import mock

_HERE = os.path.dirname(os.path.abspath(__file__))
_INFERENCE_ROOT = os.path.dirname(_HERE)
if _INFERENCE_ROOT not in sys.path:
    sys.path.insert(0, _INFERENCE_ROOT)


def _install_stub(modname: str, attrs: dict | None = None) -> None:
    mod = types.ModuleType(modname)
    for k, v in (attrs or {}).items():
        setattr(mod, k, v)
    sys.modules[modname] = mod


if "google" not in sys.modules:
    _install_stub("google")
if "google.genai" not in sys.modules:
    genai_stub = types.ModuleType("google.genai")
    genai_stub.types = types.SimpleNamespace(
        Content=lambda **kw: kw,
        Part=lambda **kw: kw,
        GenerateContentConfig=lambda **kw: kw,
    )
    genai_stub.Client = lambda **kw: types.SimpleNamespace(
        aio=types.SimpleNamespace(
            chats=types.SimpleNamespace(create=lambda **k: None),
        )
    )
    sys.modules["google.genai"] = genai_stub
    sys.modules["google"].genai = genai_stub  # type: ignore[attr-defined]
if "anthropic" not in sys.modules:
    anthropic_stub = types.ModuleType("anthropic")
    anthropic_stub.AsyncAnthropic = lambda **kw: types.SimpleNamespace(
        messages=types.SimpleNamespace(create=lambda **k: None)
    )
    sys.modules["anthropic"] = anthropic_stub
if "frontmatter" not in sys.modules:
    fm = types.ModuleType("frontmatter")
    fm.load = lambda path: types.SimpleNamespace(metadata={}, content="")
    sys.modules["frontmatter"] = fm

from src import router  # noqa: E402
from src.models import GenerateRequest, Message  # noqa: E402
from src.providers import anthropic as anthropic_provider  # noqa: E402


def _make_req(provider: str = "ANTHROPIC", chatbot_type: str = "INITIAL") -> GenerateRequest:
    return GenerateRequest(
        session_id="s",
        chatbot_type=chatbot_type,
        message="hello",
        conversation_history=[Message(role="user", content="prior")],
        provider=provider,
        prompt_options={},
    )


class CapturedCall:
    """Spy that records args passed to the Anthropic adapter."""

    def __init__(self) -> None:
        self.system = None
        self.history = None
        self.message = None

    async def __call__(self, system, history, message):
        self.system = system
        self.history = history
        self.message = message
        return {"text": "ok", "model": "claude-haiku-4-5-20251001", "usage": {"input_tokens": 1, "output_tokens": 1}}


class TestAnthropicSystemBuilder(unittest.TestCase):
    """Direct unit coverage of the helper that decides string vs blocks."""

    def test_flag_off_returns_string(self):
        with mock.patch.dict(os.environ, {"ANTHROPIC_PROMPT_CACHE_ENABLED": ""}, clear=False):
            result = router._build_anthropic_system("base", "knowledge" * 10000, "BASE+KB")
        self.assertEqual(result, "BASE+KB")

    def test_flag_on_under_threshold_returns_string(self):
        # base ~10 tokens, no knowledge → far below 4096-token floor.
        with mock.patch.dict(os.environ, {"ANTHROPIC_PROMPT_CACHE_ENABLED": "true"}, clear=False):
            result = router._build_anthropic_system("base prompt", "", "base prompt")
        self.assertEqual(result, "base prompt")

    def test_flag_on_eligible_with_knowledge_returns_blocks(self):
        # 4096 tokens ≈ 16384 chars at the chars/4 estimate. Build a big
        # knowledge string so total >= floor.
        big_knowledge = "k" * (4096 * 4 + 100)
        with mock.patch.dict(os.environ, {"ANTHROPIC_PROMPT_CACHE_ENABLED": "yes"}, clear=False):
            result = router._build_anthropic_system("base", big_knowledge, "ignored")
        self.assertIsInstance(result, list)
        self.assertEqual(len(result), 2)
        self.assertEqual(result[0], {"type": "text", "text": "base"})
        self.assertEqual(result[1]["type"], "text")
        self.assertEqual(result[1]["text"], big_knowledge)
        self.assertEqual(result[1]["cache_control"], {"type": "ephemeral"})

    def test_flag_on_eligible_without_knowledge_caches_base(self):
        big_base = "b" * (4096 * 4 + 50)
        with mock.patch.dict(os.environ, {"ANTHROPIC_PROMPT_CACHE_ENABLED": "1"}, clear=False):
            result = router._build_anthropic_system(big_base, "", "ignored")
        self.assertEqual(result, [
            {"type": "text", "text": big_base, "cache_control": {"type": "ephemeral"}}
        ])


class TestRouterAnthropicCachePath(unittest.IsolatedAsyncioTestCase):
    async def test_flag_off_anthropic_receives_string(self):
        spy = CapturedCall()
        with mock.patch.dict(os.environ, {"ANTHROPIC_PROMPT_CACHE_ENABLED": ""}, clear=False), \
             mock.patch.object(router.providers.anthropic, "generate", new=spy):
            await router.generate(_make_req(provider="ANTHROPIC"))
        self.assertIsInstance(spy.system, str)
        self.assertNotIn("cache_control", str(spy.system))

    async def test_flag_off_gemini_receives_string(self):
        async def fake_gemini(system, history, message):
            self.assertIsInstance(system, str)
            return {"text": "g", "model": "gemini-2.0-flash", "usage": {"input_tokens": 1, "output_tokens": 1}}

        with mock.patch.dict(os.environ, {"ANTHROPIC_PROMPT_CACHE_ENABLED": "true"}, clear=False), \
             mock.patch.object(router.providers.gemini, "generate", new=fake_gemini):
            await router.generate(_make_req(provider="GEMINI"))

    async def test_flag_on_under_threshold_no_cache_control(self):
        spy = CapturedCall()
        with mock.patch.dict(os.environ, {"ANTHROPIC_PROMPT_CACHE_ENABLED": "true"}, clear=False), \
             mock.patch.object(router.providers.anthropic, "generate", new=spy):
            await router.generate(_make_req(provider="ANTHROPIC"))
        # Real base system prompt is short for INITIAL → falls back to string.
        self.assertIsInstance(spy.system, str)


class TestAnthropicProviderUsage(unittest.IsolatedAsyncioTestCase):
    async def test_usage_includes_cache_fields_when_present(self):
        class FakeUsage:
            input_tokens = 100
            output_tokens = 50
            cache_creation_input_tokens = 200
            cache_read_input_tokens = 300

        class FakeContent:
            text = "hi"

        fake_response = types.SimpleNamespace(content=[FakeContent()], usage=FakeUsage())

        async def fake_create(**_kw):
            return fake_response

        with mock.patch.object(anthropic_provider._client.messages, "create", side_effect=fake_create):
            result = await anthropic_provider.generate("sys", [], "msg")

        self.assertEqual(result["usage"]["input_tokens"], 100)
        self.assertEqual(result["usage"]["output_tokens"], 50)
        self.assertEqual(result["usage"]["cache_creation_input_tokens"], 200)
        self.assertEqual(result["usage"]["cache_read_input_tokens"], 300)

    async def test_usage_omits_cache_fields_when_absent(self):
        class FakeUsage:
            input_tokens = 7
            output_tokens = 8

        class FakeContent:
            text = "hi"

        fake_response = types.SimpleNamespace(content=[FakeContent()], usage=FakeUsage())

        async def fake_create(**_kw):
            return fake_response

        with mock.patch.object(anthropic_provider._client.messages, "create", side_effect=fake_create):
            result = await anthropic_provider.generate("sys", [], "msg")

        self.assertEqual(result["usage"], {"input_tokens": 7, "output_tokens": 8})
        self.assertNotIn("cache_creation_input_tokens", result["usage"])
        self.assertNotIn("cache_read_input_tokens", result["usage"])

    async def test_provider_accepts_list_system_blocks(self):
        captured: dict = {}

        class FakeUsage:
            input_tokens = 1
            output_tokens = 1

        class FakeContent:
            text = "ok"

        async def fake_create(**kw):
            captured.update(kw)
            return types.SimpleNamespace(content=[FakeContent()], usage=FakeUsage())

        blocks = [
            {"type": "text", "text": "base"},
            {"type": "text", "text": "kb", "cache_control": {"type": "ephemeral"}},
        ]
        with mock.patch.object(anthropic_provider._client.messages, "create", side_effect=fake_create):
            await anthropic_provider.generate(blocks, [], "msg")

        self.assertEqual(captured["system"], blocks)


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
