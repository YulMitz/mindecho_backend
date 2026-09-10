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


def mark_worker_dead() -> None:
    """Remove this worker's live gauge files from the multiprocess dir.

    `inference_semaphore_waiting` is a `livesum` gauge. Under multiprocess mode
    prometheus_client writes per-PID gauge db files and only DROPS a worker's
    contribution when `multiprocess.mark_process_dead(pid)` is called for it
    (see prometheus_client/multiprocess.py). Uvicorn provides no such hook, so
    a worker that exits (graceful shutdown or reload) would otherwise leave a
    stale non-zero waiting gauge lingering in the aggregated scrape even though
    no request is in flight (reviewer finding). Call this on worker shutdown.

    No-op when PROMETHEUS_MULTIPROC_DIR is unset (single-process dev/test, where
    the in-process registry is torn down with the process). Never raises.
    """
    import os

    if not os.environ.get("PROMETHEUS_MULTIPROC_DIR"):
        return
    try:
        from prometheus_client import multiprocess

        multiprocess.mark_process_dead(os.getpid())
    except Exception:  # pragma: no cover — defensive only
        pass


def _pid_is_alive(pid: int) -> bool:
    """Return True if a process with `pid` currently exists.

    Uses `os.kill(pid, 0)` which sends no signal but performs the existence /
    permission check. ESRCH ⇒ no such process (dead). EPERM ⇒ process exists
    but we lack permission (alive). All uvicorn workers share the parent's uid
    so EPERM should not occur here; we treat it as alive to avoid deleting a
    live worker's files.
    """
    import errno
    import os

    if pid <= 0:
        return False
    try:
        os.kill(pid, 0)
    except OSError as exc:
        if exc.errno == errno.ESRCH:
            return False
        if exc.errno == errno.EPERM:
            return True
        return False
    return True


def sweep_dead_workers() -> int:
    """Mark every multiproc PID whose process is gone as dead.

    This is the crash-safe complement to `mark_worker_dead()`: a worker killed
    by SIGKILL / OOM / segfault never runs the graceful FastAPI shutdown hook,
    so its `gauge_livesum_<pid>.db` (and the stale `inference_semaphore_waiting`
    value inside it) would pollute the aggregated `/metrics` scrape forever —
    the same container's uvicorn master respawns a fresh worker while the dead
    PID's db lingers. We glob the multiproc dir, extract each PID, and call
    `multiprocess.mark_process_dead(pid)` for any PID that is no longer alive.
    `mark_process_dead` removes that PID's *gauge* db files (the ones that carry
    livesum/liveall stale state) while preserving counters/histograms so
    cumulative series stay monotonic.

    Call at startup (clean up any dbs left by a prior crashed generation of
    workers in a shared/persistent multiproc dir) and at scrape time (so a
    worker that died mid-run stops contributing on the very next scrape).

    Returns the number of dead PIDs swept. No-op returning 0 when
    PROMETHEUS_MULTIPROC_DIR is unset. Never raises.
    """
    import glob
    import os
    import re

    mp_dir = os.environ.get("PROMETHEUS_MULTIPROC_DIR")
    if not mp_dir:
        return 0

    swept = 0
    try:
        from prometheus_client import multiprocess

        pid_re = re.compile(r"_(\d+)\.db$")
        seen: set[int] = set()
        current = os.getpid()
        for path in glob.glob(os.path.join(mp_dir, "*.db")):
            match = pid_re.search(os.path.basename(path))
            if not match:
                continue
            pid = int(match.group(1))
            if pid == current or pid in seen:
                continue
            seen.add(pid)
            if not _pid_is_alive(pid):
                multiprocess.mark_process_dead(pid)
                swept += 1
    except Exception:  # pragma: no cover — defensive only
        return swept
    return swept
