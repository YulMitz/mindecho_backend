"""
Tests for GenerateRequest provider validation.

OpenSpec change `improve-inference-availability-reliability`, section 2
cardinality guard: `provider` is used directly as a Prometheus label, so the
request model must normalise it and reject anything outside the closed set
{GEMINI, ANTHROPIC}. Without this an external caller could manufacture
unbounded label series (reviewer supplemental finding 2b).

No live provider keys required.
"""

from __future__ import annotations

import os
import sys
import unittest

_HERE = os.path.dirname(os.path.abspath(__file__))
_INFERENCE_ROOT = os.path.dirname(_HERE)
if _INFERENCE_ROOT not in sys.path:
    sys.path.insert(0, _INFERENCE_ROOT)

from pydantic import ValidationError

from src.models import GenerateRequest, SUPPORTED_PROVIDERS


def _base(**overrides):
    payload = dict(
        session_id="s1",
        chatbot_type="CBT",
        message="hi",
        conversation_history=[],
    )
    payload.update(overrides)
    return payload


class ProviderValidationTests(unittest.TestCase):
    def test_default_is_gemini(self):
        req = GenerateRequest(**_base())
        self.assertEqual(req.provider, "GEMINI")

    def test_supported_set(self):
        self.assertEqual(SUPPORTED_PROVIDERS, frozenset({"GEMINI", "ANTHROPIC"}))

    def test_accepts_supported_providers(self):
        for p in ("GEMINI", "ANTHROPIC"):
            self.assertEqual(GenerateRequest(**_base(provider=p)).provider, p)

    def test_normalises_casing_and_whitespace(self):
        # Lower/mixed case + surrounding whitespace collapse to the canonical
        # closed-set label so cardinality stays fixed.
        self.assertEqual(GenerateRequest(**_base(provider="gemini")).provider, "GEMINI")
        self.assertEqual(GenerateRequest(**_base(provider=" Anthropic ")).provider, "ANTHROPIC")

    def test_rejects_unknown_provider(self):
        # The core cardinality guard: an arbitrary string cannot become a label.
        with self.assertRaises(ValidationError):
            GenerateRequest(**_base(provider="OPENAI"))
        with self.assertRaises(ValidationError):
            GenerateRequest(**_base(provider="'; DROP TABLE"))
        with self.assertRaises(ValidationError):
            GenerateRequest(**_base(provider=""))

    def test_rejects_non_string(self):
        with self.assertRaises(ValidationError):
            GenerateRequest(**_base(provider=123))


if __name__ == "__main__":
    unittest.main()
