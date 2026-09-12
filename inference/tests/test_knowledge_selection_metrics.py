"""Per-call knowledge-selector metrics tests.

OpenSpec change `improve-inference-availability-reliability`, section 2.6 —
regression for the reviewer finding that a swallowed Step-0 summary failure
followed by a successful Step-1 selection was mis-recorded as a single
`knowledge_selection success Δ=1, error Δ=0` even though TWO provider calls
were made and one failed.

`knowledge._instrumented_selection_call` now records each actual selector
provider call independently, so the counts reflect one error (summary) + one
success (selection).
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


if "frontmatter" not in sys.modules:
    fm = types.ModuleType("frontmatter")
    fm.load = lambda path: types.SimpleNamespace(metadata={}, content="")
    sys.modules["frontmatter"] = fm

from src import knowledge  # noqa: E402
from src import metrics  # noqa: E402


def _counter_value(counter, **labels) -> float:
    return counter.labels(**labels)._value.get()


class KnowledgeSelectionPerCallMetricsTests(unittest.TestCase):
    def test_summary_error_then_selection_success_counted_independently(self):
        async def scenario():
            # Build a fake two-entry index so pick_knowledge proceeds past the
            # empty-index short circuit and into both selector calls.
            fake_index = [
                {"_name": "a", "_body": "body-a", "description": "A"},
            ]

            provider = "GEMINI"
            err_before = _counter_value(
                metrics.llm_provider_calls_total,
                provider=provider,
                phase="knowledge_selection",
                outcome="error",
            )
            ok_before = _counter_value(
                metrics.llm_provider_calls_total,
                provider=provider,
                phase="knowledge_selection",
                outcome="success",
            )

            # First selector call (Step-0 summary) raises; second call (Step-1
            # selection) returns a valid JSON array selecting no known file.
            calls = {"n": 0}

            async def fake_selection_llm(system, user, prov, max_tokens):
                calls["n"] += 1
                if calls["n"] == 1:
                    raise RuntimeError("summary provider 500")
                return "[]"

            # A 2+ message history is required to trigger the Step-0 summary.
            history = [
                {"role": "user", "content": "hi"},
                {"role": "model", "content": "hello"},
            ]

            with (
                mock.patch.object(knowledge, "get_index", return_value=fake_index),
                mock.patch.object(
                    knowledge, "_call_selection_llm", side_effect=fake_selection_llm
                ),
            ):
                result = await knowledge.pick_knowledge(
                    chatbot_type="CBT",
                    conversation_history=history,
                    message="tell me more",
                    provider=provider,
                )

            # Both selector provider calls were made.
            self.assertEqual(calls["n"], 2)
            # Selection returned [] → no knowledge context.
            self.assertEqual(result, "")

            err_after = _counter_value(
                metrics.llm_provider_calls_total,
                provider=provider,
                phase="knowledge_selection",
                outcome="error",
            )
            ok_after = _counter_value(
                metrics.llm_provider_calls_total,
                provider=provider,
                phase="knowledge_selection",
                outcome="success",
            )
            # Exactly one error (summary) and one success (selection) — NOT a
            # single aggregate success that hides the failure.
            self.assertEqual(err_after - err_before, 1.0)
            self.assertEqual(ok_after - ok_before, 1.0)

        asyncio.run(scenario())


class SummaryFailureLogSanitizationTests(unittest.TestCase):
    """Reviewer data-leak finding: a swallowed Step-0 summary provider failure
    logged `str(e)` verbatim, so an exception carrying an Authorization header,
    the prompt, or therapy text would land in the logs. The handler must route
    the exception through the sanitize boundary and log only stable,
    allowlisted fields (category / status / exception class)."""

    def test_summary_failure_log_does_not_leak_raw_exception_text(self):
        import logging

        async def scenario():
            fake_index = [
                {"_name": "a", "_body": "body-a", "description": "A"},
            ]

            secret = "Authorization Bearer FAKE_SECRET user_prompt=SENSITIVE_THERAPY_TEXT"

            calls = {"n": 0}

            async def fake_selection_llm(system, user, prov, max_tokens):
                calls["n"] += 1
                if calls["n"] == 1:
                    # Provider SDK exception embedding auth + prompt text.
                    raise RuntimeError(secret)
                return "[]"

            history = [
                {"role": "user", "content": "hi"},
                {"role": "model", "content": "hello"},
            ]

            with self.assertLogs(knowledge.logger, level="WARNING") as cm:
                with (
                    mock.patch.object(
                        knowledge, "get_index", return_value=fake_index
                    ),
                    mock.patch.object(
                        knowledge,
                        "_call_selection_llm",
                        side_effect=fake_selection_llm,
                    ),
                ):
                    await knowledge.pick_knowledge(
                        chatbot_type="CBT",
                        conversation_history=history,
                        message="tell me more",
                        provider="GEMINI",
                    )

            joined = "\n".join(cm.output)
            # The summary failure WAS logged...
            self.assertIn("Conversation summary failed", joined)
            # ...but NONE of the sensitive substrings leaked.
            for needle in [
                "Authorization",
                "Bearer",
                "FAKE_SECRET",
                "SENSITIVE_THERAPY_TEXT",
                "user_prompt",
                secret,
            ]:
                self.assertNotIn(needle, joined)
            # And a stable, allowlisted field IS present.
            self.assertIn("category=", joined)

        asyncio.run(scenario())


if __name__ == "__main__":
    unittest.main()
