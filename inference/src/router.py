import asyncio
import logging
import os
import time

from fastapi import APIRouter, HTTPException

from .models import GenerateRequest, GenerateResponse
from .prompts import get_system_prompt
from .knowledge import pick_knowledge
from .provider_errors import normalize_provider_error
from .request_context import get_request_id
from . import metrics
from . import providers

logger = logging.getLogger(__name__)

router = APIRouter()

THERAPY_MODES = {"CBT", "MBT", "MBCT", "DBT"}

# Phase 2.2 — bound the number of in-flight outbound LLM work per worker
# process. Excess requests await the semaphore instead of fanning out and
# tripping provider rate limits. With uvicorn workers=4 (Phase 1.4), the
# effective ceiling is MAX_CONCURRENT_LLM_CALLS * 4. Tune via env.
#
# Scope: ONE acquire wraps the entire /generate request (Step 1 selector +
# Step 2 generation). This caps in-flight *requests* rather than individual
# LLM calls, which avoids the two-stage wave pattern where every request
# clears Step 1 before any reaches Step 2. Trade-off: a request that would
# fire 1-3 sequential LLM calls now holds one slot for the full duration,
# so the env value should be tuned with that in mind.
_DEFAULT_MAX_CONCURRENT_LLM_CALLS = 20


def _resolve_max_concurrent_llm_calls() -> int:
    """Parse MAX_CONCURRENT_LLM_CALLS from env, with safe fallbacks.

    Bad / missing values fall back to the default rather than crashing app
    startup or — worse — silently building a Semaphore(0) that deadlocks
    every request.
    """
    raw = os.environ.get("MAX_CONCURRENT_LLM_CALLS")
    if raw is None or raw == "":
        return _DEFAULT_MAX_CONCURRENT_LLM_CALLS
    try:
        value = int(raw)
    except (TypeError, ValueError):
        logger.warning(
            "Invalid MAX_CONCURRENT_LLM_CALLS=%r (not an integer); "
            "falling back to default %d",
            raw,
            _DEFAULT_MAX_CONCURRENT_LLM_CALLS,
        )
        return _DEFAULT_MAX_CONCURRENT_LLM_CALLS
    if value <= 0:
        logger.warning(
            "Non-positive MAX_CONCURRENT_LLM_CALLS=%r would deadlock the "
            "endpoint; falling back to default %d",
            raw,
            _DEFAULT_MAX_CONCURRENT_LLM_CALLS,
        )
        return _DEFAULT_MAX_CONCURRENT_LLM_CALLS
    return value


# ── Anthropic prompt-cache config ─────────────────────────────────────────────
#
# OpenSpec change `add-anthropic-prompt-caching`. Default OFF. When enabled
# AND the static system prefix (base prompt + reference knowledge) is large
# enough to clear Anthropic's documented 4,096-token prompt-cache floor for
# `claude-haiku-4-5-20251001`, the Anthropic Step 2 request is sent as typed
# system blocks with `cache_control: {"type": "ephemeral"}` on the final
# stable block. Conversation history and the latest user message stay in
# `messages` and are NEVER included in a cached block. Gemini is unaffected.
ANTHROPIC_PROMPT_CACHE_MIN_TOKENS = 4096
_PROMPT_CACHE_TRUTHY = {"1", "true", "yes", "on"}


def _anthropic_prompt_cache_enabled() -> bool:
    raw = os.environ.get("ANTHROPIC_PROMPT_CACHE_ENABLED")
    if not isinstance(raw, str):
        return False
    return raw.strip().lower() in _PROMPT_CACHE_TRUTHY


def _estimated_tokens(text: str) -> int:
    """Rough local token estimate (chars/4). Conservative, no tokenizer dep."""
    if not isinstance(text, str) or not text:
        return 0
    return len(text) // 4


_MAX_CONCURRENT_LLM_CALLS = _resolve_max_concurrent_llm_calls()
_llm_semaphore = asyncio.Semaphore(_MAX_CONCURRENT_LLM_CALLS)
logger.info(
    f"LLM concurrency semaphore initialized: max={_MAX_CONCURRENT_LLM_CALLS} "
    f"per worker (whole-request scope)"
)


@router.post("/generate", response_model=GenerateResponse)
async def generate(req: GenerateRequest) -> GenerateResponse:
    history = [{"role": m.role, "content": m.content} for m in req.conversation_history]
    rid = get_request_id()
    logger.info(
        "generate request received [request_id=%s] session=%s chatbot_type=%s provider=%s",
        rid,
        req.session_id,
        req.chatbot_type,
        req.provider,
    )

    # Single semaphore acquire wraps the entire request — Step 1 selector and
    # Step 2 generation share one slot. `async with` guarantees the permit is
    # released even on exceptions raised from either step.
    #
    # Instrumentation (spec 2.6): measure time spent waiting for the permit so
    # "slow because queued" is distinguishable from "slow because the provider
    # is slow". The waiting gauge is incremented before the (potentially
    # blocking) acquire and decremented once the permit is held.
    metrics.inference_semaphore_waiting.inc()
    _wait_started = time.perf_counter()
    try:
        await _llm_semaphore.acquire()
    finally:
        metrics.inference_semaphore_waiting.dec()
        metrics.inference_semaphore_wait_seconds.observe(
            time.perf_counter() - _wait_started
        )
    try:
        # Step 1: knowledge selection (skipped for INITIAL mode — no corpus)
        knowledge_context = ""
        selector_warning: dict | None = None
        if req.chatbot_type in THERAPY_MODES:
            _sel_started = time.perf_counter()
            try:
                knowledge_context = await pick_knowledge(
                    chatbot_type=req.chatbot_type,
                    conversation_history=history,
                    message=req.message,
                    provider=req.provider,
                )
                metrics.llm_provider_calls_total.labels(
                    provider=req.provider, phase="knowledge_selection", outcome="success"
                ).inc()
            except Exception as e:
                metrics.llm_provider_calls_total.labels(
                    provider=req.provider, phase="knowledge_selection", outcome="error"
                ).inc()
                # Selector failures are non-blocking: we continue generation
                # without RAG context. But we still want them to be visible.
                # Log the normalized error as structured `extra` and surface
                # it back to Node as `selector_warning` so Node can emit a
                # sanitized Discord warning alert without exposing prompts
                # or user content.
                selector_warning = normalize_provider_error(
                    e,
                    provider=req.provider,
                    model=_selector_model_for(req.provider),
                    phase="knowledge_selection",
                )
                logger.warning(
                    "Knowledge selection failed (non-blocking) [request_id=%s]: %s",
                    rid,
                    selector_warning.get("message"),
                    extra={"provider_error": selector_warning},
                )
            finally:
                metrics.llm_call_duration_seconds.labels(
                    provider=req.provider, phase="knowledge_selection"
                ).observe(time.perf_counter() - _sel_started)

        # Build system prompt with optional knowledge context appended.
        # We keep base_system_prompt and reference_knowledge_text as separate
        # strings so the Anthropic path can optionally repackage them as typed
        # system blocks with cache_control. The Gemini and default-off
        # Anthropic paths continue to send the concatenated string verbatim.
        base_system_prompt = get_system_prompt(req.chatbot_type, req.prompt_options)
        reference_knowledge_text = ""
        if knowledge_context:
            reference_knowledge_text = (
                f"**Reference Knowledge**\n"
                f"The following summaries from therapy literature are relevant to this conversation. "
                f"Use them to inform your approach, but do not reference them directly to the person.\n\n"
                f"{knowledge_context}"
            )
        system_prompt = (
            f"{base_system_prompt}\n\n{reference_knowledge_text}"
            if reference_knowledge_text
            else base_system_prompt
        )

        # Step 2: therapy response generation
        _gen_started = time.perf_counter()
        try:
            if req.provider == "ANTHROPIC":
                anthropic_system = _build_anthropic_system(
                    base_system_prompt, reference_knowledge_text, system_prompt
                )
                result = await providers.anthropic.generate(anthropic_system, history, req.message)
            else:
                result = await providers.gemini.generate(system_prompt, history, req.message)
            metrics.llm_provider_calls_total.labels(
                provider=req.provider, phase="generation", outcome="success"
            ).inc()
            # Anthropic prompt-cache observability (spec 2.7): read hit/miss
            # from the provider usage fields without changing the cache config.
            metrics.record_prompt_cache_from_usage(result.get("usage"))
        except Exception as e:
            metrics.llm_provider_calls_total.labels(
                provider=req.provider, phase="generation", outcome="error"
            ).inc()
            normalized = normalize_provider_error(
                e,
                provider=req.provider,
                model=_generation_model_for(req.provider),
                phase="generation",
            )
            logger.error(
                "Provider generation failed [request_id=%s]: %s",
                rid,
                normalized.get("message"),
                extra={"provider_error": normalized},
            )
            # Structured detail: Node parses `detail` to preserve provider
            # metadata across the service boundary instead of losing it to
            # `str(e)`. See design.md Decision 2.
            raise HTTPException(status_code=502, detail=normalized)
        finally:
            metrics.llm_call_duration_seconds.labels(
                provider=req.provider, phase="generation"
            ).observe(time.perf_counter() - _gen_started)
    finally:
        # Release the concurrency permit acquired above, even on exceptions
        # raised from either pipeline step.
        _llm_semaphore.release()

    return GenerateResponse(
        text=result["text"],
        model=result.get("model"),
        usage=result.get("usage"),
        selector_warning=selector_warning,
    )


# ── Provider model lookup helpers ────────────────────────────────────────────
#
# The selector uses dedicated model names (knowledge.SELECTION_MODEL_*); the
# generation step uses the provider's configured model. We expose tiny
# resolvers so error normalization always reports an accurate model field
# without duplicating the env-name parsing already done in each provider
# module.

def _build_anthropic_system(
    base_system_prompt: str,
    reference_knowledge_text: str,
    fallback_string_prompt: str,
):
    """Return the `system` argument for the Anthropic adapter.

    Default (flag off) → returns the existing concatenated string so the SDK
    request shape is unchanged. When the prompt-cache flag is enabled AND the
    static prefix (base + reference knowledge) is estimated at or above the
    4,096-token Anthropic prompt-cache floor, returns typed text blocks with
    `cache_control: {"type": "ephemeral"}` on the final stable block.

    Never pads — sub-threshold prefixes fall back to the string form.
    Conversation history and the latest user message are managed by the
    caller in `messages` and are NEVER included here.
    """
    if not _anthropic_prompt_cache_enabled():
        return fallback_string_prompt

    estimated = _estimated_tokens(base_system_prompt) + _estimated_tokens(reference_knowledge_text)
    if estimated < ANTHROPIC_PROMPT_CACHE_MIN_TOKENS:
        return fallback_string_prompt

    if reference_knowledge_text:
        return [
            {"type": "text", "text": base_system_prompt},
            {
                "type": "text",
                "text": reference_knowledge_text,
                "cache_control": {"type": "ephemeral"},
            },
        ]
    # No knowledge bundle, but the base prompt alone is above the floor.
    return [
        {
            "type": "text",
            "text": base_system_prompt,
            "cache_control": {"type": "ephemeral"},
        }
    ]


def _generation_model_for(provider: str) -> str | None:
    try:
        if provider == "ANTHROPIC":
            return providers.anthropic.get_model_name()
        return providers.gemini.get_model_name()
    except Exception:  # pragma: no cover — defensive only
        return None


def _selector_model_for(provider: str) -> str | None:
    # Import lazily to avoid widening the router's import surface.
    try:
        from . import knowledge  # noqa: WPS433
        if provider == "ANTHROPIC":
            return knowledge.SELECTION_MODEL_ANTHROPIC
        return knowledge.SELECTION_MODEL_GEMINI
    except Exception:  # pragma: no cover — defensive only
        return None
