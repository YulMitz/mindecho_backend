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


class MarkWorkerDeadTest(unittest.TestCase):
    """Reviewer finding: `inference_semaphore_waiting` is a livesum gauge; under
    multiprocess mode a worker that exits must have its per-PID gauge files
    dropped via `multiprocess.mark_process_dead(pid)`, else a stale non-zero
    waiting value lingers in the aggregated scrape. `metrics.mark_worker_dead`
    is the shutdown hook that does this."""

    def test_noop_when_multiproc_dir_unset(self):
        # Single-process (dev/test): no PROMETHEUS_MULTIPROC_DIR → must be a
        # silent no-op and never touch prometheus_client.multiprocess.
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("PROMETHEUS_MULTIPROC_DIR", None)
            with mock.patch(
                "prometheus_client.multiprocess.mark_process_dead"
            ) as mpd:
                metrics.mark_worker_dead()
                mpd.assert_not_called()

    def test_marks_this_pid_dead_when_multiproc_dir_set(self):
        with mock.patch.dict(
            os.environ, {"PROMETHEUS_MULTIPROC_DIR": "/tmp/does-not-matter"}
        ):
            with mock.patch(
                "prometheus_client.multiprocess.mark_process_dead"
            ) as mpd:
                metrics.mark_worker_dead()
                mpd.assert_called_once_with(os.getpid())

    def test_never_raises_on_internal_error(self):
        with mock.patch.dict(
            os.environ, {"PROMETHEUS_MULTIPROC_DIR": "/tmp/does-not-matter"}
        ):
            with mock.patch(
                "prometheus_client.multiprocess.mark_process_dead",
                side_effect=RuntimeError("boom"),
            ):
                # Must swallow — a shutdown hook cannot crash worker teardown.
                metrics.mark_worker_dead()


class SweepDeadWorkersSubprocessTest(unittest.TestCase):
    """Reviewer blocker #4 (crash lifecycle): a worker killed by SIGKILL/OOM/
    segfault never runs the graceful shutdown hook, so its
    `gauge_livesum_<pid>.db` — and the stale `inference_semaphore_waiting`
    value inside it — would pollute the aggregated multiprocess scrape forever.
    `metrics.sweep_dead_workers()` is the crash-safe complement that removes
    dead PIDs' gauge dbs at startup/scrape time.

    These are REAL multiprocess regressions: they spawn actual child processes
    that set the livesum gauge to 1 in a real PROMETHEUS_MULTIPROC_DIR, then
    verify a graceful exit and a forced SIGKILL both end with a swept, zeroed
    scrape — not a mock of mark_process_dead.
    """

    @staticmethod
    def _scrape_waiting(mp_dir):
        """Return the aggregated inference_semaphore_waiting value across all
        per-PID db files in `mp_dir` (the value a /metrics scrape would show)."""
        from prometheus_client import CollectorRegistry, multiprocess

        registry = CollectorRegistry()
        multiprocess.MultiProcessCollector(registry)
        total = 0.0
        for metric in registry.collect():
            if metric.name == "inference_semaphore_waiting":
                for sample in metric.samples:
                    total += sample.value
        return total

    def _run_child(self, mp_dir, mode):
        """Spawn a child that sets the livesum gauge to 1, then exits either
        gracefully (calling mark_worker_dead) or via SIGKILL. Returns the child
        PID after it has exited."""
        import subprocess
        import sys
        import textwrap
        import time

        code = textwrap.dedent(
            f"""
            import os, sys, time, signal
            os.environ["PROMETHEUS_MULTIPROC_DIR"] = {mp_dir!r}
            sys.path.insert(0, {_INFERENCE_ROOT!r})
            from src import metrics
            metrics.inference_semaphore_waiting.inc()  # waiting -> 1
            # Signal readiness by writing our pid to a file.
            with open(os.path.join({mp_dir!r}, "child.pid"), "w") as fh:
                fh.write(str(os.getpid()))
            if {mode!r} == "graceful":
                metrics.mark_worker_dead()
                sys.exit(0)
            else:
                # Forced death: never run the shutdown hook.
                time.sleep(30)
            """
        )
        proc = subprocess.Popen([sys.executable, "-c", code])
        pidfile = os.path.join(mp_dir, "child.pid")
        # Wait for the child to signal readiness (gauge written).
        for _ in range(100):
            if os.path.exists(pidfile):
                break
            time.sleep(0.05)
        child_pid = int(open(pidfile).read().strip())

        if mode == "graceful":
            proc.wait(timeout=10)
        else:
            proc.kill()  # SIGKILL — bypasses any cleanup
            proc.wait(timeout=10)
        # Give the OS a moment to reap so os.kill(pid, 0) reflects death.
        for _ in range(100):
            try:
                os.kill(child_pid, 0)
                time.sleep(0.02)
            except OSError:
                break
        return child_pid

    def test_forced_sigkill_leaves_stale_gauge_until_swept(self):
        import tempfile

        with tempfile.TemporaryDirectory() as mp_dir:
            with mock.patch.dict(
                os.environ, {"PROMETHEUS_MULTIPROC_DIR": mp_dir}
            ):
                child_pid = self._run_child(mp_dir, "forced")

                # Before sweep: the dead worker's livesum contribution is still 1.
                self.assertEqual(self._scrape_waiting(mp_dir), 1.0)
                self.assertTrue(
                    os.path.exists(
                        os.path.join(mp_dir, f"gauge_livesum_{child_pid}.db")
                    )
                )

                swept = metrics.sweep_dead_workers()
                self.assertGreaterEqual(swept, 1)

                # After sweep: the stale waiter is gone (gauge db removed).
                self.assertFalse(
                    os.path.exists(
                        os.path.join(mp_dir, f"gauge_livesum_{child_pid}.db")
                    )
                )
                self.assertEqual(self._scrape_waiting(mp_dir), 0.0)

    def test_graceful_exit_zeroes_gauge_and_sweep_is_idempotent(self):
        import tempfile

        with tempfile.TemporaryDirectory() as mp_dir:
            with mock.patch.dict(
                os.environ, {"PROMETHEUS_MULTIPROC_DIR": mp_dir}
            ):
                self._run_child(mp_dir, "graceful")

                # Graceful worker already ran mark_worker_dead() → no stale waiter.
                self.assertEqual(self._scrape_waiting(mp_dir), 0.0)

                # Sweep must be safe/idempotent even with nothing to remove.
                metrics.sweep_dead_workers()
                self.assertEqual(self._scrape_waiting(mp_dir), 0.0)

    def test_sweep_noop_without_multiproc_dir(self):
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("PROMETHEUS_MULTIPROC_DIR", None)
            self.assertEqual(metrics.sweep_dead_workers(), 0)


if __name__ == "__main__":
    unittest.main()
