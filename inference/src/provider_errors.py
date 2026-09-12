"""
LLM provider error normalization.

Converts arbitrary SDK exceptions (Anthropic, Gemini, httpx, asyncio) into a
JSON-safe dict so the inference service can hand structured error context back
to the Node controller for centralized logging + Discord alerts.

Shape (see openspec/changes/catch-errors-from-llm-providers/design.md, Decision 1):

    {
      "error_type":     "llm_provider_error",
      "provider":       "GEMINI" | "ANTHROPIC",
      "model":          "<configured model name>" or None,
      "phase":          "generation" | "knowledge_selection",
      "status_code":    int | None,
      "provider_code":  str | None,
      "category":       "rate_limit" | "auth" | "quota" | "timeout" |
                        "network" | "server" | "bad_request" | "blocked" |
                        "unknown",
      "retryable":      bool,
      "exception_class": str,
      "message":        "<sanitized short text>",
    }

We deliberately avoid hard-importing provider SDKs — the helper inspects
duck-typed attributes so it remains usable even if a SDK isn't installed in
a unit-test environment.
"""

from __future__ import annotations

import re
from typing import Any

# Structural safety filter for `provider_code` (Option B — see
# docs/provider-alert-context-sanitization.md). Provider SDK exception fields
# like `error_code`, `reason`, `type`, and `body.error.type` are *supposed* to
# be short stable identifiers ("rate_limit_error", "INVALID_ARGUMENT",
# "PERMISSION_DENIED"), but in practice some SDKs put arbitrary free-form text —
# including request bodies, prompts, Authorization headers, or API keys
# retried-on-failure — in the very same fields. This filter bounds the field to
# short identifier shapes so multi-line payloads, whitespace-bearing blobs,
# JWTs, and known credential/token prefixes cannot reach Discord context. It is
# a shape/length/known-prefix check, NOT a closed allowlist and NOT a semantic
# secret detector: an unknown-prefix ≤40-char identifier-shaped token (e.g.
# `hunter2`, `DIARY_ENTRY`) is accepted with residual risk. We forward
# provider_code only when the trimmed candidate matches the identifier
# allowlist: ASCII alphanumerics + dot/dash/underscore/colon, 1..40 chars, no
# internal whitespace, AND not matching a known secret/token prefix.
_PROVIDER_CODE_ALLOW = re.compile(r"^[A-Za-z0-9_.:\-]{1,40}$")
_PROVIDER_CODE_MAX = 40
# Common API-key / token prefixes. Real provider error codes never start with
# these. Match is case-insensitive.
_PROVIDER_CODE_DENY_PREFIXES = (
    "sk-", "sk_", "pk-", "pk_", "rk-", "rk_",
    "ghp_", "ghs_", "gho_", "ghu_", "ghr_",
    "xoxb-", "xoxa-", "xoxp-", "xoxs-", "xoxr-",
    "eyj",   # JWT header base64 prefix ("eyJ...")
    "bearer",
    "basic",
    "token",
    "key-",
    "api-",
    "aws_",
    "akia",  # AWS access key id prefix
)

# Aligns with retry_utils._TRANSIENT_STATUSES; kept duplicated rather than
# imported to avoid a cycle if retry_utils ever wants to call this helper.
_TRANSIENT_STATUSES = {408, 425, 429, 500, 502, 503, 504}

_NETWORK_TOKENS = ("Connection", "APIConnection", "Network")
_TIMEOUT_TOKENS = ("Timeout",)

_MAX_MESSAGE_CHARS = 500

# Stable, category-safe human-readable messages. We deliberately do NOT echo
# raw `str(exc)` text into the normalized `message` field, because provider
# SDK exceptions can embed arbitrary content — request bodies, full prompts,
# response snippets, and (in the worst case) Authorization headers logged by
# the SDK on retry. So the `message` field itself carries no free-form provider
# text. Operators get diagnosis context from `category`, `status_code`,
# `provider_code`, and `exception_class` — narrow, structured fields.
# `category`/`status_code`/`exception_class` are derived internal values;
# `provider_code` is a bounded identifier under the Option-B filter (see the
# `_sanitize_provider_code` docstring for its accepted residual).
_CATEGORY_MESSAGES = {
    "rate_limit": "Provider rate limit exceeded.",
    "auth": "Provider authentication failed.",
    "quota": "Provider quota exhausted.",
    "timeout": "Provider request timed out.",
    "network": "Network error reaching provider.",
    "server": "Provider returned a server error.",
    "bad_request": "Provider rejected the request.",
    "blocked": "Provider blocked the request due to safety policy.",
    "unknown": "Provider call failed.",
}


def _extract_status(exc: BaseException) -> int | None:
    """Pull an HTTP status code out of provider SDK exceptions if available."""
    for attr in ("status_code", "code", "status"):
        val = getattr(exc, attr, None)
        if isinstance(val, bool):  # bool is subclass of int — skip
            continue
        if isinstance(val, int):
            return val
        if isinstance(val, str) and val.isdigit():
            return int(val)
    response = getattr(exc, "response", None)
    if response is not None:
        sc = getattr(response, "status_code", None)
        if isinstance(sc, int):
            return sc
    return None


def _sanitize_provider_code(raw: Any) -> str | None:
    """Return the trimmed candidate only if it matches the strict allowlist.

    Provider SDKs occasionally cram free-form payloads (request bodies, full
    prompts, even Authorization headers retried on failure) into fields named
    `error_code` / `reason` / `type` / `body.error.type`. Forwarding those
    verbatim into the Discord alert context would violate spec
    `llm-provider-error-observability` Scenario "Alerting does not leak
    sensitive content". So we only accept short ASCII identifiers: leading and
    trailing whitespace is stripped first, then the trimmed candidate must
    match the identifier allowlist (`_PROVIDER_CODE_ALLOW`), whose charset
    excludes whitespace — so any INTERNAL whitespace/newline is rejected to
    `None`. Anything with punctuation outside `_.:-`, non-ASCII bytes, longer
    than `_PROVIDER_CODE_MAX` (40) chars, or a known-secret prefix is also
    dropped to `None`. Operators still get the HTTP `status_code`, `category`,
    and `exception_class` for diagnosis.

    NOTE (option B, accepted residual): this is a shape/length/known-prefix
    filter, NOT a semantic secret detector. A ≤40-char identifier-shaped token
    with an unknown prefix can still pass through — see
    `docs/provider-alert-context-sanitization.md`.
    """
    if not isinstance(raw, str):
        return None
    candidate = raw.strip()
    if not candidate:
        return None
    if len(candidate) > _PROVIDER_CODE_MAX:
        return None
    if not _PROVIDER_CODE_ALLOW.match(candidate):
        return None
    lower = candidate.lower()
    for deny in _PROVIDER_CODE_DENY_PREFIXES:
        if lower.startswith(deny):
            return None
    return candidate


def _extract_provider_code(exc: BaseException) -> str | None:
    """Pull a provider-specific string code/reason if exposed AND shape-safe.

    All candidate values are passed through `_sanitize_provider_code`, a
    shape/length/known-prefix filter (option B, accepted residual). It drops
    long, multi-token, punctuation-heavy, or known-secret-prefixed payloads —
    so malformed SDK exceptions carrying request bodies, full prompts, or
    `Authorization: Bearer ...` blobs are rejected to `None`. It is NOT a
    semantic secret detector: a <=40-char identifier-shaped token with an
    unknown prefix (e.g. `hunter2`, `DIARY_ENTRY`) still passes verbatim. See
    `docs/provider-alert-context-sanitization.md`.
    """
    for attr in ("error_code", "reason", "type"):
        val = getattr(exc, attr, None)
        sanitized = _sanitize_provider_code(val)
        if sanitized is not None:
            return sanitized
    # Anthropic SDK errors expose `.body` dict with `error.type`
    body = getattr(exc, "body", None)
    if isinstance(body, dict):
        err = body.get("error")
        if isinstance(err, dict):
            for key in ("type", "code"):
                sanitized = _sanitize_provider_code(err.get(key))
                if sanitized is not None:
                    return sanitized
    return None


def _classify(exc: BaseException, status: int | None) -> str:
    """Map exception + status to a stable category string."""
    name = type(exc).__name__
    if any(tok in name for tok in _TIMEOUT_TOKENS):
        return "timeout"
    if any(tok in name for tok in _NETWORK_TOKENS):
        return "network"

    if status is None:
        # Try inspect message for blocked/safety signals before falling back.
        msg = str(exc).lower()
        if "blocked" in msg or "safety" in msg or "prohibited" in msg:
            return "blocked"
        return "unknown"

    if status == 401 or status == 403:
        return "auth"
    if status == 429:
        # Some providers use 429 for both quota and rate-limit; prefer
        # rate_limit unless the message strongly indicates quota.
        msg = str(exc).lower()
        if "quota" in msg or "billing" in msg:
            return "quota"
        return "rate_limit"
    if status == 408 or status == 504:
        return "timeout"
    if 500 <= status < 600:
        return "server"
    if 400 <= status < 500:
        return "bad_request"
    return "unknown"


def _is_retryable(exc: BaseException, status: int | None, category: str) -> bool:
    """Mirror retry_utils._is_transient. Used as an observability hint only."""
    if category in ("timeout", "network"):
        return True
    if status is None:
        return False
    return status in _TRANSIENT_STATUSES


def _sanitize_message(category: str) -> str:
    """Return a stable, category-keyed message safe for logs/alerts.

    NOTE: This intentionally ignores the raw exception text. Provider SDKs
    routinely embed prompts, response bodies, and occasionally auth headers
    in their exception messages on retry; echoing `str(exc)` into a field
    that flows to Discord alerts and structured logs would violate spec
    `llm-provider-error-observability` (Scenario "Alerting does not leak
    sensitive content"). Diagnostic richness comes from the structured
    sibling fields (`category`, `status_code`, `provider_code`,
    `exception_class`), not from free-form text.
    """
    msg = _CATEGORY_MESSAGES.get(category, _CATEGORY_MESSAGES["unknown"])
    if len(msg) > _MAX_MESSAGE_CHARS:
        msg = msg[: _MAX_MESSAGE_CHARS - 1] + "…"
    return msg


def normalize_provider_error(
    exc: BaseException,
    *,
    provider: str,
    model: str | None,
    phase: str,
) -> dict[str, Any]:
    """Build a JSON-safe ProviderError dict from an SDK/HTTP exception.

    Args:
        exc: The exception raised by the provider SDK or call site.
        provider: "GEMINI" or "ANTHROPIC" (uppercase canonical).
        model: Configured model name, if known.
        phase: "generation" or "knowledge_selection".
    """
    status = _extract_status(exc)
    category = _classify(exc, status)
    return {
        "error_type": "llm_provider_error",
        "provider": provider,
        "model": model,
        "phase": phase,
        "status_code": status,
        "provider_code": _extract_provider_code(exc),
        "category": category,
        "retryable": _is_retryable(exc, status, category),
        "exception_class": type(exc).__name__,
        "message": _sanitize_message(category),
    }
