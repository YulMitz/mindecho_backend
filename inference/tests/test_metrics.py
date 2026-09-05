"""
Tests for inference-side metrics instrumentation.

OpenSpec change `improve-inference-availability-reliability`, section 2:
  - 2.6 semaphore wait gauge/histogram + provider call/duration counters
  - 2.7 Anthropic prompt-cache hit/miss counters
  - 2.8 cardinality guard: no metric label carries the correlation id, user
        text, or a user identifier

These tests do NOT require live provider keys. They stub the provider SDK
modules before importing the router, then patch `providers.gemini.generate`
and `pick_knowledge` so `router.generate` runs end-to-end in-process.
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


# ── Stub provider SDKs so imports succeed without keys (mirrors semaphore test) ─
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

from src import metrics  # noqa: E402
from src import router  # noqa: E402
from src.models import GenerateRequest  # noqa: E402
from src.request_context import request_id_var  # noqa: E402


def _counter_value(counter, **labels) -> float:
    """Read a prometheus_client counter/gauge value for a given label set."""
    return counter.labels(**labels)._value.get()


def _make_request(provider: str = "GEMINI", chatbot_type: str = "INITIAL"):
    # INITIAL skips knowledge selection (no corpus), keeping the happy path
    # to a single generation call. THERAPY modes exercise the selector too.
    return GenerateRequest(
        session_id="sid-1",
        chatbot_type=chatbot_type,
        message="hello",
        conversation_history=[],
        provider=provider,
    )


class ProviderCallMetricsTests(unittest.TestCase):
    def test_successful_generation_increments_call_and_duration(self):
        async def scenario():
            before = _counter_value(
                metrics.llm_provider_calls_total,
                provider="GEMINI",
                phase="generation",
                outcome="success",
            )
            with mock.patch.object(
                router.providers.gemini,
                "generate",
                new=mock.AsyncMock(return_value={"text": "hi", "model": "m", "usage": {}}),
            ):
                await router.generate(_make_request())
            after = _counter_value(
                metrics.llm_provider_calls_total,
                provider="GEMINI",
                phase="generation",
                outcome="success",
            )
            self.assertEqual(after - before, 1.0)
            # duration histogram recorded at least one observation
            samples = {
                s.name: s.value
                for m in metrics.llm_call_duration_seconds.collect()
                for s in m.samples
            }
            self.assertIn("llm_call_duration_seconds_count", samples)

        asyncio.run(scenario())

    def test_generation_error_increments_error_outcome(self):
        async def scenario():
            before = _counter_value(
                metrics.llm_provider_calls_total,
                provider="GEMINI",
                phase="generation",
                outcome="error",
            )
            with mock.patch.object(
                router.providers.gemini,
                "generate",
                new=mock.AsyncMock(side_effect=RuntimeError("boom")),
            ):
                from fastapi import HTTPException

                with self.assertRaises(HTTPException):
                    await router.generate(_make_request())
            after = _counter_value(
                metrics.llm_provider_calls_total,
                provider="GEMINI",
                phase="generation",
                outcome="error",
            )
            self.assertEqual(after - before, 1.0)

        asyncio.run(scenario())

    def test_semaphore_permit_released_after_request(self):
        async def scenario():
            with mock.patch.object(
                router.providers.gemini,
                "generate",
                new=mock.AsyncMock(return_value={"text": "hi", "usage": {}}),
            ):
                await router.generate(_make_request())
            # Waiting gauge must be back at zero (incremented then decremented).
            self.assertEqual(metrics.inference_semaphore_waiting._value.get(), 0.0)

        asyncio.run(scenario())


class PromptCacheMetricsTests(unittest.TestCase):
    def test_cache_hit_and_miss_counted_from_usage(self):
        hit_before = _counter_value(metrics.anthropic_prompt_cache_events_total, kind="hit")
        miss_before = _counter_value(metrics.anthropic_prompt_cache_events_total, kind="miss")
        metrics.record_prompt_cache_from_usage(
            {"cache_read_input_tokens": 10, "cache_creation_input_tokens": 5}
        )
        self.assertEqual(
            _counter_value(metrics.anthropic_prompt_cache_events_total, kind="hit") - hit_before,
            1.0,
        )
        self.assertEqual(
            _counter_value(metrics.anthropic_prompt_cache_events_total, kind="miss") - miss_before,
            1.0,
        )

    def test_no_increment_for_absent_or_bad_usage(self):
        hit_before = _counter_value(metrics.anthropic_prompt_cache_events_total, kind="hit")
        metrics.record_prompt_cache_from_usage(None)
        metrics.record_prompt_cache_from_usage({})
        metrics.record_prompt_cache_from_usage({"cache_read_input_tokens": 0})
        self.assertEqual(
            _counter_value(metrics.anthropic_prompt_cache_events_total, kind="hit"),
            hit_before,
        )


class CardinalityGuardTests(unittest.TestCase):
    """Spec 2.8: no metric label may carry the correlation id or user data."""

    FORBIDDEN_LABELS = {"request_id", "requestId", "correlation_id", "user_id",
                        "userId", "message", "text", "prompt", "session_id"}

    def test_no_metric_label_leaks_correlation_id_or_user_data(self):
        async def scenario():
            request_id_var.set("11111111-2222-4333-8444-555555555555")
            with mock.patch.object(
                router.providers.gemini,
                "generate",
                new=mock.AsyncMock(return_value={"text": "hi", "usage": {}}),
            ):
                await router.generate(_make_request())

        asyncio.run(scenario())

        offending = []
        for collector in (
            metrics.llm_provider_calls_total,
            metrics.llm_provider_retries_total,
            metrics.llm_call_duration_seconds,
            metrics.inference_semaphore_wait_seconds,
            metrics.inference_semaphore_waiting,
            metrics.anthropic_prompt_cache_events_total,
        ):
            for metric in collector.collect():
                for sample in metric.samples:
                    for label_name, label_value in sample.labels.items():
                        if label_name in self.FORBIDDEN_LABELS:
                            offending.append((sample.name, label_name))
                        # No label VALUE should ever equal the bound request id.
                        if label_value == "11111111-2222-4333-8444-555555555555":
                            offending.append((sample.name, label_value))
        self.assertEqual(offending, [], f"leaky labels: {offending}")


if __name__ == "__main__":
    unittest.main()
