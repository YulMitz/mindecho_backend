"""Unit tests for inference/src/provider_errors.py."""

from __future__ import annotations

import os
import sys
import unittest

_HERE = os.path.dirname(os.path.abspath(__file__))
_INFERENCE_ROOT = os.path.dirname(_HERE)
if _INFERENCE_ROOT not in sys.path:
    sys.path.insert(0, _INFERENCE_ROOT)

from src.provider_errors import normalize_provider_error  # noqa: E402


# ── Fake exception shapes mimicking SDK error objects ────────────────────────

class FakeAnthropicAPIStatusError(Exception):
    """Mimics anthropic.APIStatusError shape."""

    def __init__(self, message: str, *, status_code: int, body: dict | None = None):
        super().__init__(message)
        self.status_code = status_code
        self.body = body or {}


class FakeGeminiAPIError(Exception):
    """Mimics google.genai.errors.APIError — uses `code`/`status` strings."""

    def __init__(self, message: str, *, code: int | str, status: str | None = None):
        super().__init__(message)
        self.code = code
        self.status = status


class FakeResponse:
    def __init__(self, status_code: int):
        self.status_code = status_code


class FakeResponseWrappedError(Exception):
    """Some SDKs nest the HTTP status under .response.status_code."""

    def __init__(self, message: str, *, status_code: int):
        super().__init__(message)
        self.response = FakeResponse(status_code)


class FakeAPITimeoutError(Exception):
    """Class name carries the 'Timeout' token."""


class FakeAPIConnectionError(Exception):
    """Class name carries the 'Connection' token."""


# ── Tests ────────────────────────────────────────────────────────────────────


class TestNormalizeProviderError(unittest.TestCase):
    def test_anthropic_status_error_429_is_rate_limit_and_retryable(self):
        exc = FakeAnthropicAPIStatusError(
            "rate limit",
            status_code=429,
            body={"error": {"type": "rate_limit_error"}},
        )
        out = normalize_provider_error(
            exc, provider="ANTHROPIC", model="claude-haiku-4-5", phase="generation"
        )
        self.assertEqual(out["error_type"], "llm_provider_error")
        self.assertEqual(out["provider"], "ANTHROPIC")
        self.assertEqual(out["model"], "claude-haiku-4-5")
        self.assertEqual(out["phase"], "generation")
        self.assertEqual(out["status_code"], 429)
        self.assertEqual(out["category"], "rate_limit")
        self.assertTrue(out["retryable"])
        self.assertEqual(out["provider_code"], "rate_limit_error")
        self.assertEqual(out["exception_class"], "FakeAnthropicAPIStatusError")

    def test_anthropic_401_is_auth_not_retryable(self):
        exc = FakeAnthropicAPIStatusError("invalid api key", status_code=401)
        out = normalize_provider_error(
            exc, provider="ANTHROPIC", model="m", phase="generation"
        )
        self.assertEqual(out["category"], "auth")
        self.assertFalse(out["retryable"])

    def test_anthropic_500_is_server_and_retryable(self):
        exc = FakeAnthropicAPIStatusError("upstream", status_code=500)
        out = normalize_provider_error(
            exc, provider="ANTHROPIC", model="m", phase="generation"
        )
        self.assertEqual(out["category"], "server")
        self.assertTrue(out["retryable"])

    def test_gemini_int_code_5xx_classified_as_server(self):
        exc = FakeGeminiAPIError("internal", code=503, status="UNAVAILABLE")
        out = normalize_provider_error(
            exc, provider="GEMINI", model="gemini-2.0-flash", phase="generation"
        )
        self.assertEqual(out["status_code"], 503)
        self.assertEqual(out["category"], "server")
        self.assertTrue(out["retryable"])

    def test_gemini_string_digit_code_extracted(self):
        exc = FakeGeminiAPIError("bad", code="429")
        out = normalize_provider_error(
            exc, provider="GEMINI", model="m", phase="knowledge_selection"
        )
        self.assertEqual(out["status_code"], 429)
        self.assertEqual(out["category"], "rate_limit")
        self.assertEqual(out["phase"], "knowledge_selection")

    def test_nested_response_status_code_extracted(self):
        exc = FakeResponseWrappedError("oops", status_code=502)
        out = normalize_provider_error(
            exc, provider="GEMINI", model="m", phase="generation"
        )
        self.assertEqual(out["status_code"], 502)
        self.assertEqual(out["category"], "server")
        self.assertTrue(out["retryable"])

    def test_timeout_class_name_classified_as_timeout_retryable(self):
        exc = FakeAPITimeoutError("deadline exceeded")
        out = normalize_provider_error(
            exc, provider="ANTHROPIC", model="m", phase="generation"
        )
        self.assertEqual(out["category"], "timeout")
        self.assertTrue(out["retryable"])
        self.assertIsNone(out["status_code"])

    def test_connection_class_name_classified_as_network_retryable(self):
        exc = FakeAPIConnectionError("conn refused")
        out = normalize_provider_error(
            exc, provider="GEMINI", model="m", phase="generation"
        )
        self.assertEqual(out["category"], "network")
        self.assertTrue(out["retryable"])

    def test_unknown_exception_shape_falls_back_to_unknown(self):
        exc = ValueError("something weird")
        out = normalize_provider_error(
            exc, provider="GEMINI", model="m", phase="generation"
        )
        self.assertEqual(out["category"], "unknown")
        self.assertFalse(out["retryable"])
        self.assertEqual(out["exception_class"], "ValueError")
        # Spec: raw exception text MUST NOT appear in the normalized message.
        # Diagnostic richness lives in `exception_class` + structured fields.
        self.assertNotIn("something weird", out["message"])
        self.assertEqual(out["message"], "Provider call failed.")

    def test_message_is_sanitized_single_line_and_capped(self):
        big = "boom\n" + ("x" * 10_000)
        exc = ValueError(big)
        out = normalize_provider_error(
            exc, provider="GEMINI", model="m", phase="generation"
        )
        self.assertNotIn("\n", out["message"])
        self.assertNotIn("xxxx", out["message"])  # no raw payload echoed
        self.assertLessEqual(len(out["message"]), 500)

    def test_message_does_not_leak_secrets_or_user_content(self):
        """Spec llm-provider-error-observability: alerts MUST NOT include API
        keys, authorization headers, full prompts, or full user message
        content. Provider SDKs frequently embed these in str(exc); the
        normalizer must strip them all by keying off `category` only."""
        secret_blobs = [
            "sk-live-DEADBEEFCAFEBABE0123456789abcdef",  # OpenAI-shaped key
            "Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig",   # bearer header
            "Authorization: Bearer api-key-xyz123",
            "x-api-key: abcd1234",
            "user said: my SSN is 123-45-6789 and my password is hunter2",
            '{"messages":[{"role":"user","content":"DIARY ENTRY: ..."}]}',
        ]
        for blob in secret_blobs:
            exc = ValueError(blob)
            out = normalize_provider_error(
                exc, provider="GEMINI", model="m", phase="generation"
            )
            self.assertNotIn(blob, out["message"], f"leaked: {blob!r}")
            # Spot-check a few damning fragments individually too.
            for needle in ("sk-live", "Bearer ", "api-key", "hunter2", "SSN", "DIARY"):
                if needle in blob:
                    self.assertNotIn(
                        needle,
                        out["message"],
                        f"leaked needle {needle!r} from {blob!r}",
                    )

    def test_message_is_one_of_known_category_strings(self):
        """Defensive: every normalized message must be drawn from the fixed
        whitelist so nothing provider-supplied can ever appear."""
        from src.provider_errors import _CATEGORY_MESSAGES  # noqa: WPS433
        allowed = set(_CATEGORY_MESSAGES.values())
        for status in (None, 400, 401, 408, 429, 500, 502, 503):
            exc = FakeAnthropicAPIStatusError("arbitrary text " * 50, status_code=status or 0)
            if status is None:
                exc = ValueError("arbitrary text")
            out = normalize_provider_error(
                exc, provider="ANTHROPIC", model="m", phase="generation"
            )
            self.assertIn(out["message"], allowed)

    def test_blocked_safety_keyword_classified_when_no_status(self):
        exc = ValueError("Response blocked due to safety policy")
        out = normalize_provider_error(
            exc, provider="GEMINI", model="m", phase="generation"
        )
        self.assertEqual(out["category"], "blocked")

    def test_408_is_timeout_category(self):
        exc = FakeAnthropicAPIStatusError("request timeout", status_code=408)
        out = normalize_provider_error(
            exc, provider="ANTHROPIC", model="m", phase="generation"
        )
        self.assertEqual(out["category"], "timeout")
        self.assertTrue(out["retryable"])

    def test_400_is_bad_request_not_retryable(self):
        exc = FakeAnthropicAPIStatusError("invalid input", status_code=400)
        out = normalize_provider_error(
            exc, provider="ANTHROPIC", model="m", phase="generation"
        )
        self.assertEqual(out["category"], "bad_request")
        self.assertFalse(out["retryable"])


# ── provider_code sanitization regression tests ──────────────────────────────


class _FakeWithAttr(Exception):
    """Generic exception with arbitrary attribute names + values."""

    def __init__(self, message: str = "", **attrs):
        super().__init__(message)
        for k, v in attrs.items():
            setattr(self, k, v)


_PROVIDER_CODE_LEAK_BLOBS = [
    # API keys / bearer tokens / auth headers
    "sk-live_abcdef0123456789",
    "Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig",
    "Authorization: Bearer sk-live_abc",
    "x-api-key: abcd1234efgh5678",
    # User-message / prompt content
    "user said: my SSN is 123-45-6789 and password=hunter2",
    '{"messages":[{"role":"user","content":"DIARY ENTRY: ..."}]}',
    # Multi-line / whitespace payloads (common when SDK echoes request body)
    "rate_limit_error\nAuthorization: Bearer sk-live_abc",
    "  rate limit exceeded for tier free  ",
    # Overlong identifier (>40 chars — production rejects above _PROVIDER_CODE_MAX)
    "x" * 200,
    # Non-ASCII / unicode payload
    "錯誤：使用者輸入包含 Authorization Bearer token",
]


class TestProviderCodeSanitization(unittest.TestCase):
    """provider_code Option-B structural filter (see
    docs/provider-alert-context-sanitization.md).

    The filter drops non-identifier-shaped values (whitespace/newline/
    punctuation/over-length) and values with a KNOWN secret/credential prefix,
    so Authorization headers, bearer tokens, API keys, multi-line request
    bodies, and prefixed keys cannot reach normalized output. It is NOT a
    semantic secret detector: an unknown-prefix ≤40-char identifier-shaped token
    (e.g. `hunter2`, `DIARY_ENTRY`) is an ACCEPTED RESIDUAL and passes through
    verbatim (see test_unknown_prefix_identifier_is_accepted_residual)."""

    def test_safe_identifiers_are_preserved(self):
        cases = [
            ("rate_limit_error", "rate_limit_error"),
            ("INVALID_ARGUMENT", "INVALID_ARGUMENT"),
            ("PERMISSION_DENIED", "PERMISSION_DENIED"),
            ("model.not_found", "model.not_found"),
            ("rpc:UNAVAILABLE", "rpc:UNAVAILABLE"),
            ("error-001", "error-001"),
        ]
        for raw, expected in cases:
            exc = _FakeWithAttr("x", error_code=raw)
            out = normalize_provider_error(
                exc, provider="GEMINI", model="m", phase="generation"
            )
            self.assertEqual(out["provider_code"], expected, f"raw={raw!r}")

    def test_whitespace_is_trimmed_then_internal_whitespace_rejected(self):
        """Whitespace boundary (finding 2): leading/trailing whitespace is
        stripped and the inner identifier accepted; INTERNAL whitespace is
        rejected to None; whitespace-only trims to empty -> None."""
        for raw in (" rate_limit_error ", "\trate_limit_error\n"):
            exc = _FakeWithAttr("x", error_code=raw)
            out = normalize_provider_error(
                exc, provider="GEMINI", model="m", phase="generation"
            )
            self.assertEqual(out["provider_code"], "rate_limit_error", f"raw={raw!r}")
        for raw in ("rate limit error", "rate_limit\nerror", "   "):
            exc = _FakeWithAttr("x", error_code=raw)
            out = normalize_provider_error(
                exc, provider="GEMINI", model="m", phase="generation"
            )
            self.assertIsNone(out["provider_code"], f"raw={raw!r}")

    def test_unknown_prefix_identifier_is_accepted_residual(self):
        """Accepted residual (option B): a <=40-char identifier-shaped token with
        an UNKNOWN prefix is NOT dropped, even if a human would call it secret /
        user content. Documents the real contract boundary, not a bug."""
        for raw in ("hunter2", "DIARY_ENTRY", "PROVIDER_CODE_LEAK_user_secret"):
            exc = _FakeWithAttr("x", error_code=raw)
            out = normalize_provider_error(
                exc, provider="GEMINI", model="m", phase="generation"
            )
            self.assertEqual(out["provider_code"], raw, f"raw={raw!r}")

    def test_malicious_payloads_are_dropped_to_none_via_error_code(self):
        for blob in _PROVIDER_CODE_LEAK_BLOBS:
            exc = _FakeWithAttr("x", error_code=blob)
            out = normalize_provider_error(
                exc, provider="GEMINI", model="m", phase="generation"
            )
            self.assertIsNone(
                out["provider_code"],
                f"provider_code leaked from error_code={blob!r}",
            )

    def test_malicious_payloads_are_dropped_to_none_via_reason_and_type(self):
        for attr in ("reason", "type"):
            for blob in _PROVIDER_CODE_LEAK_BLOBS:
                exc = _FakeWithAttr("x", **{attr: blob})
                out = normalize_provider_error(
                    exc, provider="GEMINI", model="m", phase="generation"
                )
                self.assertIsNone(
                    out["provider_code"],
                    f"leaked via {attr}={blob!r}",
                )

    def test_anthropic_body_error_type_is_sanitized(self):
        for blob in _PROVIDER_CODE_LEAK_BLOBS:
            exc = FakeAnthropicAPIStatusError(
                "x", status_code=400, body={"error": {"type": blob}}
            )
            out = normalize_provider_error(
                exc, provider="ANTHROPIC", model="m", phase="generation"
            )
            self.assertIsNone(
                out["provider_code"],
                f"leaked via body.error.type={blob!r}",
            )

    def test_anthropic_body_error_type_safe_value_kept(self):
        exc = FakeAnthropicAPIStatusError(
            "x", status_code=429, body={"error": {"type": "rate_limit_error"}}
        )
        out = normalize_provider_error(
            exc, provider="ANTHROPIC", model="m", phase="generation"
        )
        self.assertEqual(out["provider_code"], "rate_limit_error")

    def test_known_leak_blobs_never_contribute_secret_substrings(self):
        """Belt-and-braces for the KNOWN leak blobs only: every payload in
        `_PROVIDER_CODE_LEAK_BLOBS` (auth headers, bearer tokens, multi-line
        request bodies, over-length values) is dropped, so these damning
        fragments never survive. This does NOT claim provider_code can never
        contain any secret — an unknown-prefix identifier-shaped token is an
        accepted residual (test_unknown_prefix_identifier_is_accepted_residual)."""
        for blob in _PROVIDER_CODE_LEAK_BLOBS:
            exc = _FakeWithAttr("x", error_code=blob)
            out = normalize_provider_error(
                exc, provider="GEMINI", model="m", phase="generation"
            )
            pc = out["provider_code"] or ""
            for needle in ("sk-live", "Bearer ", "api-key", "hunter2",
                           "SSN", "DIARY", "Authorization"):
                self.assertNotIn(needle, pc,
                                 f"leaked needle {needle!r} from {blob!r}")

    def test_non_string_provider_code_inputs_become_none(self):
        for bogus in (12345, ["rate_limit"], {"type": "x"}, b"bytes", True, 1.5):
            exc = _FakeWithAttr("x", error_code=bogus)
            out = normalize_provider_error(
                exc, provider="GEMINI", model="m", phase="generation"
            )
            self.assertIsNone(out["provider_code"], f"bogus={bogus!r}")


if __name__ == "__main__":
    unittest.main()
