import asyncio
import contextlib
import logging
import os
import time

from fastapi import APIRouter, HTTPException, Request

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


# ── Client-disconnect cancellation config ────────────────────────────────────
#
# OpenSpec `improve-inference-availability-reliability` section 4, task 4.4.
# When the Node backend aborts its request to /generate (its
# INFERENCE_REQUEST_TIMEOUT_MS AbortController fired, or the client hung up),
# the underlying socket closes. We await ASGI `http.disconnect` alongside the
# generation task and cancel it on disconnect so the concurrency permit is
# released rather than held until the abandoned provider call completes.
# The earlier poll configuration below is retained for compatibility only.
_DEFAULT_DISCONNECT_POLL_SECONDS = 0.5


def _resolve_disconnect_poll_seconds() -> float:
    raw = os.environ.get("INFERENCE_DISCONNECT_POLL_SECONDS")
    if raw is None or raw == "":
        return _DEFAULT_DISCONNECT_POLL_SECONDS
    try:
        value = float(raw)
    except (TypeError, ValueError):
        logger.warning(
            "Invalid INFERENCE_DISCONNECT_POLL_SECONDS=%r (not a number); "
            "falling back to default %.3f",
            raw,
            _DEFAULT_DISCONNECT_POLL_SECONDS,
        )
        return _DEFAULT_DISCONNECT_POLL_SECONDS
    if value <= 0:
        logger.warning(
            "Non-positive INFERENCE_DISCONNECT_POLL_SECONDS=%r would busy-loop; "
            "falling back to default %.3f",
            raw,
            _DEFAULT_DISCONNECT_POLL_SECONDS,
        )
        return _DEFAULT_DISCONNECT_POLL_SECONDS
    return value


_DISCONNECT_POLL_SECONDS = _resolve_disconnect_poll_seconds()


class ClientDisconnected(Exception):
    """Raised internally when the caller hangs up before generation finishes.

    Surfaced by the disconnect watcher so `generate` can stop pipeline work,
    release the semaphore permit, and return a distinguishable 499-style
    outcome rather than running the abandoned request to completion.
    """


async def _watch_disconnect(
    request: Request,
    poll_seconds: float = None,  # vestigial; see note below.
) -> None:
    """Return when the client disconnects.

    Awaits the ASGI receive channel for an ``http.disconnect`` message. Runs
    concurrently with the generation task; a socket close driven by the Node
    AbortController (task 4.2) surfaces as ``http.disconnect`` and returns here
    so the caller can cancel the paired generation task. Never raises.

    Why NOT ``Request.is_disconnected()`` (the S8 root cause): its
    implementation opens a pre-cancelled ``anyio.CancelScope`` on EVERY poll
    tick. Racing that anyio-cancellation machinery against the outbound
    provider httpx call via raw asyncio (``asyncio.ensure_future`` +
    ``asyncio.wait``) under uvicorn starves the outbound connection — the
    provider request never leaves the process, so every ``/generate`` hangs
    until the Node backend's INFERENCE_REQUEST_TIMEOUT_MS budget fires (504,
    inference logs show only health checks). Blocking on ``receive()`` is
    Starlette's own disconnect primitive and adds no concurrent cancel scopes,
    so the outbound call proceeds normally while still detecting a hang-up.

    ``poll_seconds`` / ``_DISCONNECT_POLL_SECONDS`` /
    ``INFERENCE_DISCONNECT_POLL_SECONDS`` are now vestigial (no polling
    interval); retained only for signature/config back-compat.
    """
    while True:
        message = await request.receive()
        if message.get("type") == "http.disconnect":
            return


async def _acquire_or_disconnect(
    semaphore: asyncio.Semaphore,
    request: Request,
) -> bool:
    """Acquire ``semaphore`` unless the client disconnects while queued first.

    Task 4.4 (queue phase): under saturation a request can block on
    ``semaphore.acquire()`` before any generation work starts. The existing
    disconnect watcher only runs *after* the permit is held, so an abandoned
    request could occupy a queue slot indefinitely. Here we race the acquire
    against the disconnect watcher.

    Returns True when the permit was acquired (caller owns it and MUST release
    it), False when the client disconnected first (NO permit is held).

    Leak safety: ``asyncio.wait`` with FIRST_COMPLETED does not cancel the
    pending task, so if the disconnect wins we must cancel the acquire task —
    and because ``Semaphore.acquire`` can resolve concurrently with our cancel
    request, we detect that ``acquire_task`` actually completed and immediately
    release the permit it took. This guarantees no permit is stranded.
    """
    acquire_task = asyncio.ensure_future(semaphore.acquire())
    disconnect_task = asyncio.ensure_future(_watch_disconnect(request))
    try:
        done, _pending = await asyncio.wait(
            {acquire_task, disconnect_task},
            return_when=asyncio.FIRST_COMPLETED,
        )
    except asyncio.CancelledError:
        # The endpoint coroutine was cancelled while queued (e.g. shutdown).
        # Tear both children down; if the acquire slipped through, release it.
        disconnect_task.cancel()
        with contextlib.suppress(asyncio.CancelledError, Exception):
            await disconnect_task
        if not _reclaim_acquired_permit(acquire_task, semaphore):
            acquire_task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await acquire_task
        raise

    # Tie semantics: DISCONNECT WINS. ``asyncio.wait(FIRST_COMPLETED)`` can
    # return with BOTH tasks in ``done`` when the permit is granted and the
    # disconnect is observed in the same event-loop step. An already-observed
    # queue disconnect must never become a started (let alone successful)
    # generation, so we check the disconnect first and, on a tie, reclaim the
    # permit the acquire grabbed rather than proceeding. This guarantees a
    # queued-then-disconnected request is dropped and the permit is reclaimed
    # exactly once.
    if disconnect_task in done:
        # Disconnect won (or tied with acquire). If the acquire also completed
        # it is holding a permit — reclaim it exactly once. If it is still
        # pending, cancel it, then reclaim once more in case the permit was
        # granted between the cancel request and it taking effect.
        if not _reclaim_acquired_permit(acquire_task, semaphore):
            acquire_task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await acquire_task
            _reclaim_acquired_permit(acquire_task, semaphore)
        return False

    # Only the acquire completed — the normal path. Stop the watcher and, if the
    # acquire raised, propagate that (nothing to release).
    disconnect_task.cancel()
    with contextlib.suppress(asyncio.CancelledError):
        await disconnect_task
    acquire_task.result()  # re-raise any acquire exception
    return True


def _reclaim_acquired_permit(
    acquire_task: "asyncio.Future",
    semaphore: asyncio.Semaphore,
) -> bool:
    """Release a permit if ``acquire_task`` finished by actually acquiring it.

    Returns True when a permit was reclaimed (i.e. the acquire had genuinely
    succeeded), False otherwise. Cancelled/failed acquires hold no permit.
    """
    if not acquire_task.done():
        return False
    if acquire_task.cancelled():
        return False
    if acquire_task.exception() is not None:
        return False
    # acquire() returns True on success; the permit is held → give it back.
    semaphore.release()
    return True


async def _run_generation(req: GenerateRequest, rid: str) -> "GenerateResponse":
    """Run the full /generate pipeline (Step 1 selector + Step 2 generation).

    Extracted so it can be launched as a cancellable task and raced against a
    client-disconnect watcher (task 4.4). Assumes the concurrency permit is
    already held by the caller.
    """
    history = [{"role": m.role, "content": m.content} for m in req.conversation_history]

    knowledge_context = ""
    selector_warning: dict | None = None
    if req.chatbot_type in THERAPY_MODES:
        try:
            knowledge_context = await pick_knowledge(
                chatbot_type=req.chatbot_type,
                conversation_history=history,
                message=req.message,
                provider=req.provider,
            )
            # NOTE: per-call provider metrics (success/error counts and
            # duration) for EACH selector round-trip — the Step-0 summary
            # and the Step-1 selection — are recorded inside knowledge.py
            # (`_instrumented_selection_call`). The router MUST NOT add an
            # aggregate `knowledge_selection` counter here: a swallowed
            # Step-0 summary failure + a successful Step-1 selection would
            # otherwise be mis-recorded as a single `success` (reviewer
            # finding) instead of one error + one success.
        except Exception as e:
            # Selector failures are non-blocking: we continue generation
            # without RAG context. But we still want them to be visible.
            # Log the normalized error as structured `extra` and surface
            # it back to Node as `selector_warning` so Node can emit a
            # sanitized Discord warning alert without exposing prompts
            # or user content. The failing provider call itself was already
            # counted as outcome=error in knowledge.py.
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

    return GenerateResponse(
        text=result["text"],
        model=result.get("model"),
        usage=result.get("usage"),
        selector_warning=selector_warning,
    )


@router.post("/generate", response_model=GenerateResponse)
async def generate(req: GenerateRequest, request: Request = None) -> GenerateResponse:  # noqa: RUF013
    rid = get_request_id()
    logger.info(
        "generate request received [request_id=%s] session=%s chatbot_type=%s provider=%s",
        rid,
        req.session_id,
        req.chatbot_type,
        req.provider,
    )

    # Single semaphore acquire wraps the entire request — Step 1 selector and
    # Step 2 generation share one slot. The permit is released in `finally`
    # below even on exception, cancellation, or client disconnect.
    #
    # Instrumentation (spec 2.6): measure time spent waiting for the permit so
    # "slow because queued" is distinguishable from "slow because the provider
    # is slow". The waiting gauge is incremented before the (potentially
    # blocking) acquire and decremented once the permit is held.
    metrics.inference_semaphore_waiting.inc()
    _wait_started = time.perf_counter()
    _acquired = False
    try:
        if request is None:
            # Direct unit invocation without an ASGI scope: no disconnect to
            # poll, so acquire plainly (behaviour identical to pre-task-4.4).
            await _llm_semaphore.acquire()
            _acquired = True
        else:
            # Task 4.4 (queue phase): a client that hangs up while WAITING for a
            # permit under saturation must not sit in the queue indefinitely.
            # Race the acquire against the disconnect watcher so an abandoned
            # request is dropped from the queue. Guarantees no permit is leaked
            # (see `_acquire_or_disconnect`) and the waiting gauge is decremented
            # in the `finally` below on every outcome.
            _acquired = await _acquire_or_disconnect(_llm_semaphore, request)
    finally:
        metrics.inference_semaphore_waiting.dec()
        metrics.inference_semaphore_wait_seconds.observe(
            time.perf_counter() - _wait_started
        )

    if not _acquired:
        # Client disconnected before a permit became available. Nothing was
        # acquired and nothing must be released; surface a 499 WITHOUT entering
        # the generation try/finally (which would otherwise release a permit we
        # never held).
        logger.warning(
            "Client disconnected while queued for a permit; abandoning request "
            "[request_id=%s] session=%s",
            rid,
            req.session_id,
        )
        raise HTTPException(status_code=499, detail="client disconnected")

    try:
        # `request` is injected by FastAPI in production. When None (direct
        # unit invocation without an ASGI scope) we cannot poll for disconnect,
        # so run the pipeline directly — behaviour is identical to pre-task-4.4.
        if request is None:
            return await _run_generation(req, rid)

        # Race the pipeline against a client-disconnect watcher (task 4.4).
        # When the Node backend aborts (its INFERENCE_REQUEST_TIMEOUT_MS fired)
        # or the client hangs up, the socket closes; the watcher returns and we
        # cancel the still-running generation task so its provider call stops
        # and the permit (released in the outer finally) is not held to
        # completion for work nobody is waiting on.
        gen_task = asyncio.ensure_future(_run_generation(req, rid))
        disconnect_task = asyncio.ensure_future(_watch_disconnect(request))
        try:
            done, _pending = await asyncio.wait(
                {gen_task, disconnect_task},
                return_when=asyncio.FIRST_COMPLETED,
            )
        except asyncio.CancelledError:
            # The endpoint coroutine itself was cancelled (e.g. server
            # shutdown). Propagate after cleaning up both child tasks.
            gen_task.cancel()
            disconnect_task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await gen_task
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await disconnect_task
            raise

        if gen_task in done:
            # Generation finished first — the normal path. Stop the watcher and
            # return the result (or re-raise the pipeline's exception).
            #
            # Tie semantics at THIS phase differ from the queue phase on
            # purpose. Reaching here means the permit was already won while the
            # client was still connected (the queue-phase disconnect-wins guard
            # in `_acquire_or_disconnect` ensures an already-disconnected
            # request never starts generation). So if `wait` returns with BOTH
            # gen_task and disconnect_task done, the provider work is already
            # complete and its result is in hand — we deliver it rather than
            # throwing away finished work. Cancelling here would waste a
            # completed provider round-trip without benefit; the permit is
            # released in the outer `finally` regardless.
            disconnect_task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await disconnect_task
            return gen_task.result()

        # Disconnect fired first: cancel the in-flight generation so the
        # provider call is abandoned and the permit is freed immediately.
        logger.warning(
            "Client disconnected before generation completed; cancelling "
            "in-flight work [request_id=%s] session=%s",
            rid,
            req.session_id,
        )
        gen_task.cancel()
        with contextlib.suppress(asyncio.CancelledError, Exception):
            await gen_task
        # 499 (client closed request) — nginx's convention for a client that
        # went away. Node treats its own AbortController abort as `timeout`, so
        # this response body is typically never read; what matters is that we
        # stop doing the work and release the permit.
        raise HTTPException(status_code=499, detail="client disconnected")
    finally:
        # Release the concurrency permit acquired above, even on exceptions,
        # cancellation, or client disconnect.
        _llm_semaphore.release()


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
