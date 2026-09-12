"""
Knowledge selection module.

On startup, loads frontmatter from all .md files in docs/sums/{mode}/.
At request time, runs a two-step LLM call:
  Step 0: summarize recent conversation into themes
  Step 1: select relevant knowledge files based on themes + current message
Returns the concatenated body content of selected files (capped at TOKEN_CAP).
"""

import os
import re
import logging
import time
import frontmatter

from .retry_utils import call_with_retry
from .provider_errors import normalize_provider_error
from . import metrics

logger = logging.getLogger(__name__)

DOCS_SUMS_DIR = os.path.join(os.path.dirname(__file__), "..", "..", "docs", "sums")
COMMON_MODE = "common"
DIALOGUE_MODE = "dialogue"
# Cross-modality skill pools merged into every therapy mode's index.
# `common`   — general counselling techniques.
# `dialogue` — conversational/exchange techniques distilled from real dialogue data.
CROSS_MODALITY_MODES = (COMMON_MODE, DIALOGUE_MODE)
TOKEN_CAP = 2000
# Rough chars-per-token estimate for capping without a tokenizer dependency
CHARS_PER_TOKEN = 4

SELECTION_MODEL_GEMINI = "gemini-2.0-flash"
SELECTION_MODEL_ANTHROPIC = "claude-haiku-4-5-20251001"

# Token budgets for the two selector LLM calls.
# Step 0 (summary) only needs 2-4 sentences; Step 1 (file selection) returns
# a tiny JSON array. Keeping these tight shaves latency and cost.
SUMMARY_MAX_TOKENS = 128
SELECTION_MAX_TOKENS = 256


# ── Index loading ──────────────────────────────────────────────────────────────

def _load_index(mode: str) -> list[dict]:
    """
    Load frontmatter from all .md files for a given mode.
    Returns a list of dicts with frontmatter fields + file path.
    """
    mode_dir = os.path.join(DOCS_SUMS_DIR, mode.lower())
    if not os.path.isdir(mode_dir):
        return []

    index = []
    for filename in sorted(os.listdir(mode_dir)):
        # Skip non-markdown, hidden / private (`_`-prefixed), and the
        # human-facing pool index file (INDEX.md is a TOC for humans, not a
        # skill entry — it has no selector frontmatter).
        if not filename.endswith(".md") or filename.startswith("_") or filename == "INDEX.md":
            continue
        path = os.path.join(mode_dir, filename)
        try:
            post = frontmatter.load(path)
            meta = dict(post.metadata)
            meta["_path"] = path
            meta["_body"] = post.content
            meta["_name"] = meta.get("name", filename[:-3])
            index.append(meta)
        except Exception as e:
            logger.warning(f"Failed to load {path}: {e}")

    return index


# Cache indexed per mode at module level — reloaded only on process start
_index_cache: dict[str, list[dict]] = {}


def get_index(mode: str) -> list[dict]:
    """
    Return the merged knowledge index for a therapy mode.

    For any therapy mode (CBT/MBT/MBCT/DBT), the returned index is the union of:
      1. The mode-specific entries from docs/sums/{mode}/
      2. The cross-modality entries from every pool in CROSS_MODALITY_MODES
         (currently `common/` and `dialogue/`).

    The small selector LLM then picks across all pools naturally based on relevance.
    Duplicate entries (by name) prefer the earlier source: mode-specific first,
    then cross-modality pools in declared order.

    If `mode` itself is one of the cross-modality pools, only that pool is
    returned (no recursion / no merging with siblings).
    `mode == "initial"` (pre-modality chatbot) returns mode-specific entries
    only — cross-modality skills are reserved for actual therapy modes.
    """
    cache_key = mode.lower()
    if cache_key in _index_cache:
        return _index_cache[cache_key]

    own = _load_index(mode)

    if cache_key in CROSS_MODALITY_MODES or cache_key == "initial":
        merged = own
        cross_counts: dict[str, int] = {}
    else:
        merged = list(own)
        seen_names = {e.get("_name") for e in own}
        cross_counts = {}
        for cross_mode in CROSS_MODALITY_MODES:
            cross_entries = _load_index(cross_mode)
            new_entries = [e for e in cross_entries if e.get("_name") not in seen_names]
            merged.extend(new_entries)
            seen_names.update(e.get("_name") for e in new_entries)
            cross_counts[cross_mode] = len(new_entries)

    cross_summary = (
        ", ".join(f"{n} from {m}" for m, n in cross_counts.items())
        if cross_counts else "no cross-modality merge"
    )
    _index_cache[cache_key] = merged
    logger.info(
        f"Loaded {len(merged)} knowledge files for mode={mode} "
        f"({len(own)} mode-specific; {cross_summary})"
    )
    return merged


def _build_skill_index_text(index: list[dict]) -> str:
    """Render the index as a compact text block for the selection prompt."""
    lines = []
    for entry in index:
        name = entry.get("_name", "unknown")
        description = entry.get("description", "")
        when_to_use = entry.get("when_to_use", "")
        token_estimate = entry.get("token_estimate", "?")
        lines.append(
            f'- name: "{name}"\n'
            f'  description: {description}\n'
            f'  when_to_use: {when_to_use}\n'
            f'  token_estimate: {token_estimate}'
        )
    return "\n\n".join(lines)


# ── Prompts ────────────────────────────────────────────────────────────────────

def _get_summary_prompt() -> str:
    return """You are a conversation analyst for a mental health therapy chatbot.
Read the conversation history and produce a SHORT thematic summary (2-4 sentences max).

Focus on:
- The emotional themes the person is expressing
- The patterns or struggles they describe
- Any specific triggers, relationships, or situations mentioned

Do NOT include the person's exact words. Write in third-person.
If the conversation is very short or just a greeting, return: NONE"""


def _get_selection_prompt(chatbot_type: str, token_cap: int) -> str:
    return f"""You are a knowledge selector for a {chatbot_type} therapy chatbot.

Given the conversation summary and the user's latest message, select which knowledge files
(if any) should be injected as context to help the therapist respond.

Available knowledge files:
{{skill_index}}

Rules:
- Select 0 to 3 files. Select 0 if no knowledge is clearly relevant.
- Total token_estimate of selected files must not exceed {token_cap}.
- Prefer files with higher relevance over lower relevance when near the token cap.
- Return ONLY a JSON array of selected file names, e.g. ["cognitive-distortions", "thought-records"]
- Return [] if none are relevant.
- Do NOT explain your reasoning. Output only the JSON array."""


# ── LLM calls ─────────────────────────────────────────────────────────────────

async def _call_gemini_selection(system: str, user: str, max_tokens: int) -> str:
    from google import genai

    api_key = os.environ.get("GEMINI_API_KEY")
    client = genai.Client(api_key=api_key)
    # Pass provider so transient-retry attempts increment
    # llm_provider_retries_total{provider="GEMINI"} (spec 2.6); otherwise the
    # selector's retries are invisible in the metrics.
    response = await call_with_retry(
        lambda: client.aio.models.generate_content(
            model=SELECTION_MODEL_GEMINI,
            contents=user,
            config=genai.types.GenerateContentConfig(
                system_instruction=system,
                temperature=0.0,
                max_output_tokens=max_tokens,
            ),
        ),
        provider="GEMINI",
    )
    return response.text or ""


async def _call_anthropic_selection(system: str, user: str, max_tokens: int) -> str:
    import anthropic

    api_key = os.environ.get("ANTHROPIC_API_KEY")
    # Honour the same optional base-url override as the generation client
    # (inference/src/providers/anthropic.py) so the load harness routes the
    # knowledge-selection provider call through the mock too. Unset in dev/prod.
    base_url = os.environ.get("ANTHROPIC_BASE_URL") or None
    client = anthropic.AsyncAnthropic(api_key=api_key, base_url=base_url)
    # Pass provider so retry attempts are counted under
    # llm_provider_retries_total{provider="ANTHROPIC"} (spec 2.6).
    response = await call_with_retry(
        lambda: client.messages.create(
            model=SELECTION_MODEL_ANTHROPIC,
            max_tokens=max_tokens,
            system=system,
            messages=[{"role": "user", "content": user}],
        ),
        provider="ANTHROPIC",
    )
    return response.content[0].text


async def _call_selection_llm(system: str, user: str, provider: str, max_tokens: int) -> str:
    if provider == "ANTHROPIC":
        return await _call_anthropic_selection(system, user, max_tokens)
    return await _call_gemini_selection(system, user, max_tokens)


# Phase label used for every knowledge-selector provider call (Step 0 summary
# and Step 1 selection) so per-call outcome/duration is attributable in metrics.
_KNOWLEDGE_PHASE = "knowledge_selection"


async def _instrumented_selection_call(
    system: str, user: str, provider: str, max_tokens: int
) -> str:
    """Run one selector provider call, recording its own outcome + duration.

    Each ACTUAL provider call the selector makes (the Step-0 conversation
    summary and the Step-1 file selection) is a distinct network round-trip and
    must be counted independently: previously the router recorded a single
    aggregate `knowledge_selection` success/error for the whole `pick_knowledge`
    invocation, so a swallowed Step-0 summary failure followed by a successful
    Step-1 selection was mis-recorded as `success Δ=1, error Δ=0` despite two
    provider calls with one failure (reviewer finding). Instrumenting at the
    call boundary makes every call's outcome and latency visible. Re-raises so
    callers keep their existing success/failure control flow.
    """
    started = time.perf_counter()
    try:
        result = await _call_selection_llm(system, user, provider, max_tokens)
    except Exception:
        metrics.llm_provider_calls_total.labels(
            provider=provider, phase=_KNOWLEDGE_PHASE, outcome="error"
        ).inc()
        raise
    else:
        metrics.llm_provider_calls_total.labels(
            provider=provider, phase=_KNOWLEDGE_PHASE, outcome="success"
        ).inc()
        return result
    finally:
        metrics.llm_call_duration_seconds.labels(
            provider=provider, phase=_KNOWLEDGE_PHASE
        ).observe(time.perf_counter() - started)


# ── Main public function ───────────────────────────────────────────────────────

async def pick_knowledge(
    chatbot_type: str,
    conversation_history: list[dict],
    message: str,
    provider: str = "GEMINI",
) -> str:
    """
    Run Step 0 (conversation summary) + Step 1 (file selection).
    Returns the concatenated body of selected .md files, or "" if none selected.
    """
    index = get_index(chatbot_type)
    if not index:
        return ""

    # Step 0: summarize recent conversation into themes
    conversation_summary = "NONE"
    if len(conversation_history) >= 2:
        recent = conversation_history[-6:]  # last 3 rounds
        history_text = "\n".join(
            f"{'User' if m['role'] == 'user' else 'Therapist'}: {m['content']}"
            for m in recent
        )
        try:
            conversation_summary = await _instrumented_selection_call(
                _get_summary_prompt(),
                f"Conversation history:\n{history_text}",
                provider,
                SUMMARY_MAX_TOKENS,
            )
            conversation_summary = conversation_summary.strip() or "NONE"
        except Exception as e:
            # The provider exception text may embed the Authorization header,
            # the prompt, or the therapy conversation the SDK was mid-call on.
            # Never log `str(e)` here — route it through the same sanitize
            # boundary as normalize_provider_error and log only the stable,
            # allowlisted category / status / exception class. (Reviewer
            # data-leak finding: swallowed summary failure logged raw text.)
            _err = normalize_provider_error(
                e, provider=provider, model=None, phase="knowledge_selection"
            )
            logger.warning(
                "Conversation summary failed: category=%s status=%s exc=%s",
                _err["category"],
                _err["status_code"],
                _err["exception_class"],
            )

    # Step 1: select knowledge files
    skill_index_text = _build_skill_index_text(index)
    selection_system = _get_selection_prompt(chatbot_type, TOKEN_CAP).format(
        skill_index=skill_index_text
    )
    selection_user = (
        f"Conversation summary: {conversation_summary}\n\n"
        f"User's latest message: {message}"
    )

    # The provider selection call is allowed to raise: the router wraps
    # pick_knowledge in a try/except that records the error metric + emits a
    # selector_warning and then continues generation without RAG context
    # (non-blocking). Swallowing the exception here would make the router
    # record the failed selector call as outcome="success", retries=0 — the
    # exact bug in reviewer finding 1. So the provider call is NOT caught here.
    raw = await _instrumented_selection_call(
        selection_system, selection_user, provider, SELECTION_MAX_TOKENS
    )

    # Parsing the model's reply, by contrast, is a benign "no selection"
    # outcome (the call succeeded; the model just didn't return a usable JSON
    # array). That stays local and returns "" rather than raising.
    selected_names: list[str] = []
    try:
        match = re.search(r"\[.*?\]", raw, re.DOTALL)
        if match:
            import json
            selected_names = json.loads(match.group())
    except Exception as e:
        logger.warning(f"Knowledge selection parse failed (non-fatal): {e}")
        return ""

    if not selected_names:
        return ""

    # Retrieve bodies of selected files, respecting token cap
    name_to_entry = {e["_name"]: e for e in index}
    parts = []
    total_tokens = 0

    for name in selected_names:
        entry = name_to_entry.get(name)
        if not entry:
            continue
        body = entry.get("_body", "")
        estimated_tokens = len(body) // CHARS_PER_TOKEN
        if total_tokens + estimated_tokens > TOKEN_CAP:
            break
        parts.append(f"### {entry.get('description', name)}\n\n{body}")
        total_tokens += estimated_tokens

    return "\n\n---\n\n".join(parts)
