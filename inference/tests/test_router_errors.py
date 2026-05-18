"""Router error-propagation tests.

Asserts that:
  - generation provider failures surface as HTTP 502 with a structured detail
    matching the ProviderError shape;
  - knowledge_selection failures do NOT block response generation and produce
    structured warning logs.

Avoids hard-importing provider SDKs by stubbing them — same pattern used in
tests/test_router_semaphore.py.
"""

from __future__ import annotations

import asyncio
import logging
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
            models=types.SimpleNamespace(generate_content=lambda **k: None),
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

from fastapi import HTTPException  # noqa: E402

from src import router  # noqa: E402
from src.models import GenerateRequest, Message  # noqa: E402


def _make_req(provider: str = "GEMINI", chatbot_type: str = "INITIAL") -> GenerateRequest:
    # INITIAL skips knowledge selection entirely — perfect for isolating the
    # generation-failure path.
    return GenerateRequest(
        session_id="s",
        chatbot_type=chatbot_type,
        message="hello",
        conversation_history=[Message(role="user", content="prior")],
        provider=provider,
        prompt_options={},
    )


class FakeProviderError(Exception):
    def __init__(self, message: str, status_code: int):
        super().__init__(message)
        self.status_code = status_code


class TestRouterGenerationErrors(unittest.IsolatedAsyncioTestCase):
    async def test_generation_failure_raises_http_502_with_structured_detail(self):
        async def boom(*_a, **_k):
            raise FakeProviderError("provider exploded", status_code=503)

        with mock.patch.object(router.providers.gemini, "generate", side_effect=boom):
            with self.assertRaises(HTTPException) as ctx:
                await router.generate(_make_req(provider="GEMINI"))

        exc = ctx.exception
        self.assertEqual(exc.status_code, 502)
        detail = exc.detail
        self.assertIsInstance(detail, dict)
        self.assertEqual(detail["error_type"], "llm_provider_error")
        self.assertEqual(detail["provider"], "GEMINI")
        self.assertEqual(detail["phase"], "generation")
        self.assertEqual(detail["status_code"], 503)
        self.assertEqual(detail["category"], "server")
        self.assertTrue(detail["retryable"])
        # Model resolution should produce the configured Gemini model name.
        self.assertTrue(detail["model"])

    async def test_anthropic_generation_failure_carries_provider_field(self):
        async def boom(*_a, **_k):
            raise FakeProviderError("anthropic 401", status_code=401)

        with mock.patch.object(router.providers.anthropic, "generate", side_effect=boom):
            with self.assertRaises(HTTPException) as ctx:
                await router.generate(_make_req(provider="ANTHROPIC"))

        detail = ctx.exception.detail
        self.assertEqual(detail["provider"], "ANTHROPIC")
        self.assertEqual(detail["category"], "auth")
        self.assertFalse(detail["retryable"])


class TestRouterKnowledgeSelectionErrors(unittest.IsolatedAsyncioTestCase):
    async def test_selector_failure_does_not_block_generation(self):
        # Force pick_knowledge to fail; generation should still succeed and
        # the router should NOT raise.
        async def boom_selector(*_a, **_k):
            raise FakeProviderError("selector 429", status_code=429)

        async def ok_generate(*_a, **_k):
            return {"text": "ok", "model": "fake-model", "usage": None}

        with (
            mock.patch.object(router, "pick_knowledge", side_effect=boom_selector),
            mock.patch.object(router.providers.gemini, "generate", side_effect=ok_generate),
            self.assertLogs(router.logger, level="WARNING") as cm,
        ):
            resp = await router.generate(_make_req(provider="GEMINI", chatbot_type="CBT"))

        self.assertEqual(resp.text, "ok")
        # The warning record carries normalized provider-error metadata via
        # `extra={"provider_error": ...}`.
        records = [r for r in cm.records if hasattr(r, "provider_error")]
        self.assertTrue(records, "expected at least one selector warning with provider_error")
        meta = records[-1].provider_error
        self.assertEqual(meta["phase"], "knowledge_selection")
        self.assertEqual(meta["category"], "rate_limit")
        # And the response carries the sanitized warning so Node can alert.
        self.assertIsNotNone(resp.selector_warning)
        self.assertEqual(resp.selector_warning["phase"], "knowledge_selection")
        self.assertEqual(resp.selector_warning["category"], "rate_limit")


if __name__ == "__main__":
    unittest.main()
