"""
inference/src/metrics.py

OpenSpec change `improve-inference-availability-reliability`, section 2
(metrics) — inference service side. Defines the Prometheus metric objects
for the concurrency semaphore, provider calls/retries/durations, and the
Anthropic prompt-cache hit/miss counters.

Multi-worker note (spec 2.5): the service runs under multiple uvicorn
workers. For correct aggregation, run with prometheus_client multiprocess
mode by setting `PROMETHEUS_MULTIPROC_DIR` to a shared writable directory;
each worker writes its own db files and the /metrics endpoint merges them.
When the env var is unset (single-worker dev/test), the default in-process
registry is used. The scrape topology is documented in `docs/`.

Cardinality discipline (spec: "Metric labels do not leak user content"):
label values are drawn from small closed sets only — provider ∈ {GEMINI,
ANTHROPIC}, phase ∈ {knowledge_selection, generation}, outcome/reason from
the `provider_errors` vocabulary. The correlation id is NEVER a label.
"""

from __future__ import annotations

from prometheus_client import Counter, Gauge, Histogram

# ── Concurrency / admission ──────────────────────────────────────────────────
inference_semaphore_waiting = Gauge(
    "inference_semaphore_waiting",
    "Number of requests currently waiting to acquire the LLM concurrency permit.",
    multiprocess_mode="livesum",
)

inference_semaphore_wait_seconds = Histogram(
    "inference_semaphore_wait_seconds",
    "Time spent waiting to acquire the LLM concurrency permit.",
    buckets=(0.001, 0.01, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10),
)

# ── Provider calls ───────────────────────────────────────────────────────────
# phase ∈ {knowledge_selection, generation}; outcome ∈ {success, error};
# reason mirrors the provider_errors category vocabulary.
llm_provider_calls_total = Counter(
    "llm_provider_calls_total",
    "LLM provider calls by provider, pipeline phase, and outcome.",
    ["provider", "phase", "outcome"],
)

llm_provider_retries_total = Counter(
    "llm_provider_retries_total",
    "LLM provider retry attempts by provider and retry reason.",
    ["provider", "reason"],
)

llm_call_duration_seconds = Histogram(
    "llm_call_duration_seconds",
    "Duration of an LLM provider call by provider and pipeline phase.",
    ["provider", "phase"],
    buckets=(0.1, 0.25, 0.5, 1, 2, 5, 10, 20, 30, 60, 90, 180),
)

# ── Anthropic prompt cache observability (spec 2.7 / design D11) ──────────────
# Increment when a generation response carries Anthropic cache usage fields.
anthropic_prompt_cache_events_total = Counter(
    "anthropic_prompt_cache_events_total",
    "Anthropic prompt-cache events observed from provider usage fields, by kind (hit/miss).",
    ["kind"],
)


def record_prompt_cache_from_usage(usage) -> None:
    """Increment prompt-cache hit/miss counters from a provider usage dict.

    Anthropic reports `cache_read_input_tokens` (>0 ⇒ a cache HIT served the
    prefix) and `cache_creation_input_tokens` (>0 ⇒ a MISS that wrote the
    cache). Absent/zero fields yield no increment. Never raises — observability
    must not affect the response path. Does not change the default-off cache
    setting or the token threshold (design D11).
    """
    if not isinstance(usage, dict):
        return
    try:
        read = usage.get("cache_read_input_tokens")
        created = usage.get("cache_creation_input_tokens")
        if isinstance(read, int) and read > 0:
            anthropic_prompt_cache_events_total.labels(kind="hit").inc()
        if isinstance(created, int) and created > 0:
            anthropic_prompt_cache_events_total.labels(kind="miss").inc()
    except Exception:  # pragma: no cover — defensive only
        pass
