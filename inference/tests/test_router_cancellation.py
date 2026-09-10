"""
Unit tests for inference/src/router.py client-disconnect cancellation.

OpenSpec change `improve-inference-availability-reliability`, section 4,
task 4.4: when the Node backend aborts its /generate request (its
INFERENCE_REQUEST_TIMEOUT_MS AbortController fired) or the client hangs up, the
inference service must detect the disconnect, CANCEL the in-flight generation
task, and RELEASE the concurrency semaphore permit rather than running the
pipeline to completion.

These tests do NOT require a running FastAPI server or any LLM SDKs; they stub
the provider modules and drive `router.generate` directly with a fake Request
whose `is_disconnected()` is scriptable.
"""

from __future__ import annotations

import asyncio
import contextlib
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

from fastapi import HTTPException  # noqa: E402

from src import router  # noqa: E402
from src import metrics  # noqa: E402


def _gauge_value(gauge) -> float:
    """Read an unlabeled prometheus_client gauge's current value."""
    return gauge._value.get()


def _histogram_count(hist) -> float:
    """Read an unlabeled histogram's total observation count."""
    for m in hist.collect():
        for s in m.samples:
            if s.name.endswith("_count"):
                return s.value
    return 0.0


class _FakeRequest:
    """Minimal stand-in for starlette Request with a scriptable disconnect.

    The disconnect watcher (`router._watch_disconnect`) blocks on
    `request.receive()` and returns on an `http.disconnect` message (S8 fix:
    the old `is_disconnected()` busy-poll starved the concurrent outbound
    provider call). This fake therefore drives disconnect through `receive()`:
    it returns `http.request` until `disconnect_after` seconds elapse, then
    `http.disconnect`. `disconnect_after=None` never disconnects (the receive
    blocks forever, mirroring a live idle connection). `is_disconnected()` is
    retained for any direct callers/tests.
    """

    def __init__(self, disconnect_after: float | None = None):
        # Seconds after which the client is considered disconnected. None =
        # never disconnects.
        self._disconnect_after = disconnect_after
        self._started = None

    def _elapsed(self) -> float:
        loop = asyncio.get_event_loop()
        if self._started is None:
            self._started = loop.time()
        return loop.time() - self._started

    async def is_disconnected(self) -> bool:
        if self._disconnect_after is None:
            return False
        return self._elapsed() >= self._disconnect_after

    async def receive(self) -> dict:
        # Never-disconnect: block forever like a live idle ASGI connection so
        # the watcher only ever completes via the paired generation task.
        if self._disconnect_after is None:
            await asyncio.Event().wait()
            return {"type": "http.disconnect"}  # unreachable
        # Emit http.disconnect once the configured delay has elapsed; until
        # then keep the watcher parked on a short sleep and re-poll so a
        # disconnect_after=0 fires on the first step (deterministic tie tests).
        while self._elapsed() < self._disconnect_after:
            await asyncio.sleep(0.005)
        return {"type": "http.disconnect"}


def _make_req():
    """A GenerateRequest-like object with INITIAL type (skips knowledge)."""
    return types.SimpleNamespace(
        session_id="sid-1",
        chatbot_type="INITIAL",
        provider="GEMINI",
        message="hello",
        prompt_options={},
        conversation_history=[],
    )


class ClientDisconnectCancellationTests(unittest.TestCase):
    def setUp(self):
        # Poll fast so the tests stay quick.
        self._poll_patch = mock.patch.object(router, "_DISCONNECT_POLL_SECONDS", 0.01)
        self._poll_patch.start()
        # Fresh semaphore per test so permit accounting is deterministic.
        self._sem_patch = mock.patch.object(router, "_llm_semaphore", asyncio.Semaphore(1))
        self._sem_patch.start()

    def tearDown(self):
        self._poll_patch.stop()
        self._sem_patch.stop()

    def test_disconnect_cancels_generation_and_releases_permit(self):
        async def scenario():
            cancelled = {"gen": False}

            async def slow_generation(req, rid):
                try:
                    await asyncio.sleep(5)  # far longer than the disconnect
                    return router.GenerateResponse(text="should not happen")
                except asyncio.CancelledError:
                    cancelled["gen"] = True
                    raise

            with mock.patch.object(router, "_run_generation", slow_generation):
                request = _FakeRequest(disconnect_after=0.02)
                with self.assertRaises(HTTPException) as ctx:
                    await router.generate(_make_req(), request)

            # The generation task was cancelled, not run to completion.
            self.assertTrue(cancelled["gen"], "generation task was not cancelled")
            # A 499 (client closed request) is surfaced.
            self.assertEqual(ctx.exception.status_code, 499)
            # The permit is fully released: acquiring again must not block.
            await asyncio.wait_for(router._llm_semaphore.acquire(), timeout=0.5)
            router._llm_semaphore.release()

        asyncio.run(scenario())

    def test_normal_completion_when_no_disconnect(self):
        async def scenario():
            async def fast_generation(req, rid):
                return router.GenerateResponse(text="done", model="m", usage={})

            with mock.patch.object(router, "_run_generation", fast_generation):
                request = _FakeRequest(disconnect_after=None)
                result = await router.generate(_make_req(), request)

            self.assertEqual(result.text, "done")
            # Permit released after normal completion too.
            await asyncio.wait_for(router._llm_semaphore.acquire(), timeout=0.5)
            router._llm_semaphore.release()

        asyncio.run(scenario())

    def test_generation_error_releases_permit_and_propagates(self):
        async def scenario():
            async def failing_generation(req, rid):
                raise HTTPException(status_code=502, detail={"error_type": "llm_provider_error"})

            with mock.patch.object(router, "_run_generation", failing_generation):
                request = _FakeRequest(disconnect_after=None)
                with self.assertRaises(HTTPException) as ctx:
                    await router.generate(_make_req(), request)

            self.assertEqual(ctx.exception.status_code, 502)
            await asyncio.wait_for(router._llm_semaphore.acquire(), timeout=0.5)
            router._llm_semaphore.release()

        asyncio.run(scenario())


class QueuePhaseDisconnectTests(unittest.TestCase):
    """Task 4.4 (queue phase): a client that disconnects while WAITING for a
    permit under saturation must be dropped from the queue, must not leak a
    permit, and must not perturb the waiting gauge."""

    def setUp(self):
        self._poll_patch = mock.patch.object(router, "_DISCONNECT_POLL_SECONDS", 0.01)
        self._poll_patch.start()

    def tearDown(self):
        self._poll_patch.stop()

    def test_disconnect_while_queued_drops_request_no_permit_leak(self):
        async def scenario():
            # Capacity-1 semaphore, fully saturated by a holder that never
            # releases during the scenario. The request under test must block on
            # acquire, observe the disconnect, and abandon WITHOUT running any
            # generation and WITHOUT taking the permit.
            sem = asyncio.Semaphore(1)
            await sem.acquire()  # saturate: no permit available

            gen_started = {"v": False}

            async def never_called_generation(req, rid):
                gen_started["v"] = True
                return router.GenerateResponse(text="should not happen")

            with mock.patch.object(router, "_llm_semaphore", sem), \
                    mock.patch.object(router, "_run_generation", never_called_generation):
                request = _FakeRequest(disconnect_after=0.02)
                with self.assertRaises(HTTPException) as ctx:
                    await router.generate(_make_req(), request)

            # A queued-then-abandoned request surfaces 499 and never enters the
            # generation pipeline.
            self.assertEqual(ctx.exception.status_code, 499)
            self.assertFalse(gen_started["v"], "generation ran for an abandoned queued request")

            # No permit leak: the only outstanding permit is the holder's. After
            # the holder releases, capacity fully returns (acquire twice on a
            # cap-1 sem would block if a permit had been stranded).
            sem.release()
            await asyncio.wait_for(sem.acquire(), timeout=0.5)
            sem.release()
            # Internal counter is exactly the initial capacity (1): no leak, no
            # double-release.
            self.assertEqual(sem._value, 1)

        asyncio.run(scenario())

    def test_permit_freed_when_acquire_wins_race_after_holder_releases(self):
        async def scenario():
            # Cap-1 sem held, then released so the queued acquire can win the
            # race against a never-firing disconnect: normal delivery, permit
            # released in the outer finally.
            sem = asyncio.Semaphore(1)
            await sem.acquire()

            async def fast_generation(req, rid):
                return router.GenerateResponse(text="done", model="m", usage={})

            async def release_soon():
                await asyncio.sleep(0.02)
                sem.release()

            with mock.patch.object(router, "_llm_semaphore", sem), \
                    mock.patch.object(router, "_run_generation", fast_generation):
                request = _FakeRequest(disconnect_after=None)
                releaser = asyncio.ensure_future(release_soon())
                result = await router.generate(_make_req(), request)
                await releaser

            self.assertEqual(result.text, "done")
            # Permit released after normal completion; counter back to capacity.
            self.assertEqual(sem._value, 1)
            await asyncio.wait_for(sem.acquire(), timeout=0.5)
            sem.release()

        asyncio.run(scenario())


class QueueDisconnectTieTests(unittest.TestCase):
    """Round-4: when the permit acquire and the queue-phase disconnect complete
    in the SAME ``asyncio.wait`` result, disconnect MUST win — the permit is
    reclaimed exactly once and generation never starts. Also asserts the
    waiting gauge returns to baseline and the wait histogram records exactly one
    observation per queued request (disconnect and outer-cancellation paths)."""

    def setUp(self):
        self._poll_patch = mock.patch.object(router, "_DISCONNECT_POLL_SECONDS", 0.01)
        self._poll_patch.start()

    def tearDown(self):
        self._poll_patch.stop()

    def test_simultaneous_acquire_and_disconnect_disconnect_wins(self):
        async def scenario():
            # A FREE semaphore makes ``semaphore.acquire()`` complete on the
            # first loop step; an already-disconnected request makes the
            # watcher return on the first step too. ``asyncio.wait`` therefore
            # returns with BOTH tasks in ``done`` — the deterministic tie.
            sem = asyncio.Semaphore(1)  # free: acquire resolves immediately

            gen_started = {"v": False}

            async def never_called_generation(req, rid):
                gen_started["v"] = True
                return router.GenerateResponse(text="should not happen")

            gauge_before = _gauge_value(metrics.inference_semaphore_waiting)
            hist_before = _histogram_count(metrics.inference_semaphore_wait_seconds)

            with mock.patch.object(router, "_llm_semaphore", sem), \
                    mock.patch.object(router, "_run_generation", never_called_generation):
                # disconnect_after=0 → is_disconnected() True on first poll,
                # completing the watcher in the same step the free acquire wins.
                request = _FakeRequest(disconnect_after=0)
                with self.assertRaises(HTTPException) as ctx:
                    await router.generate(_make_req(), request)

            # Already-observed queue disconnect cannot become a started (let
            # alone successful) generation.
            self.assertEqual(ctx.exception.status_code, 499)
            self.assertFalse(gen_started["v"], "generation started despite a tied disconnect")

            # Permit reclaimed EXACTLY once: counter back to full capacity, no
            # leak and no double-release.
            self.assertEqual(sem._value, 1)
            await asyncio.wait_for(sem.acquire(), timeout=0.5)
            sem.release()

            # Waiting gauge returned to baseline; wait histogram recorded the
            # single queued request.
            self.assertEqual(_gauge_value(metrics.inference_semaphore_waiting), gauge_before)
            self.assertEqual(
                _histogram_count(metrics.inference_semaphore_wait_seconds) - hist_before,
                1.0,
            )

        asyncio.run(scenario())

    def test_outer_cancellation_while_queued_reclaims_permit_and_records_wait(self):
        async def scenario():
            # Saturated cap-1 sem: the request under test blocks on acquire.
            # DETERMINISTIC SYNC (round 5): rather than guessing with a fixed
            # wall-clock sleep that the endpoint has reached the blocked acquire
            # (timing-only, flaky under a loaded/slow scheduler — it could cancel
            # BEFORE the queue is entered and exercise a different cleanup path),
            # we instrument the semaphore to set an Event the instant its acquire
            # actually has to block. We await that Event, so the cancel provably
            # lands while the endpoint is queued on acquire.
            class _BlockSignalSemaphore(asyncio.Semaphore):
                def __init__(self, value):
                    super().__init__(value)
                    self.acquire_blocked = asyncio.Event()

                async def acquire(self):
                    # ``_value <= 0`` means this call cannot take a permit
                    # immediately and will suspend on the internal waiter — the
                    # exact "blocked in the queue" state the test needs.
                    if self._value <= 0:
                        self.acquire_blocked.set()
                    return await super().acquire()

            sem = _BlockSignalSemaphore(1)
            await sem.acquire()  # saturate

            gen_started = {"v": False}

            async def never_called_generation(req, rid):
                gen_started["v"] = True
                return router.GenerateResponse(text="should not happen")

            gauge_before = _gauge_value(metrics.inference_semaphore_waiting)
            hist_before = _histogram_count(metrics.inference_semaphore_wait_seconds)

            with mock.patch.object(router, "_llm_semaphore", sem), \
                    mock.patch.object(router, "_run_generation", never_called_generation):
                request = _FakeRequest(disconnect_after=None)  # never disconnects
                endpoint = asyncio.ensure_future(router.generate(_make_req(), request))
                # Block until the endpoint's acquire has PROVABLY entered the
                # queue (its permit request had to suspend), then cancel — no
                # wall-clock guessing.
                await asyncio.wait_for(sem.acquire_blocked.wait(), timeout=1.0)
                endpoint.cancel()
                with self.assertRaises(asyncio.CancelledError):
                    await endpoint

            self.assertFalse(gen_started["v"], "generation ran for a cancelled queued request")

            # Even if the saturating holder releases, the earlier queued acquire
            # must not have stranded a permit.
            sem.release()
            await asyncio.wait_for(sem.acquire(), timeout=0.5)
            sem.release()
            self.assertEqual(sem._value, 1)

            # The `finally` around the queue-phase acquire cleaned up the gauge
            # and recorded the wait even though the coroutine was cancelled.
            self.assertEqual(_gauge_value(metrics.inference_semaphore_waiting), gauge_before)
            self.assertEqual(
                _histogram_count(metrics.inference_semaphore_wait_seconds) - hist_before,
                1.0,
            )

        asyncio.run(scenario())

    def test_generation_disconnect_same_round_tie_generation_wins(self):
        """Round 5: force the SECOND ``asyncio.wait`` (generation phase) to
        return with BOTH ``gen_task`` and ``disconnect_task`` done in the same
        round, and assert the documented policy — generation WINS (finished
        provider work is delivered, not thrown away) — plus permit cleanup.

        Determinism (no wall-clock): the queue phase must let the acquire win
        (otherwise we never reach generation), then the generation phase must
        tie. We patch ``_watch_disconnect`` with a call-count-scripted fake:
          - 1st call  = queue phase   → blocks forever, so the free acquire wins;
          - 2nd call  = generation phase → returns immediately, tying with an
            immediately-returning generation so both are ``done`` together.
        """
        async def scenario():
            sem = asyncio.Semaphore(1)  # free: queue-phase acquire wins

            gen_calls = {"n": 0}

            async def immediate_generation(req, rid):
                gen_calls["n"] += 1
                return router.GenerateResponse(text="delivered", model="m", usage={})

            watch_calls = {"n": 0}

            async def scripted_watch(request, poll_seconds=None):
                watch_calls["n"] += 1
                if watch_calls["n"] == 1:
                    # Queue phase: never observe a disconnect, so the free
                    # acquire is the sole queue-phase winner.
                    await asyncio.Event().wait()  # blocks forever
                    return
                # Generation phase: return immediately so this disconnect_task is
                # done in the SAME wait round as the immediately-returning
                # generation task — the deterministic tie.
                return

            gauge_before = _gauge_value(metrics.inference_semaphore_waiting)
            hist_before = _histogram_count(metrics.inference_semaphore_wait_seconds)

            with mock.patch.object(router, "_llm_semaphore", sem), \
                    mock.patch.object(router, "_run_generation", immediate_generation), \
                    mock.patch.object(router, "_watch_disconnect", scripted_watch):
                request = _FakeRequest(disconnect_after=None)
                result = await router.generate(_make_req(), request)

            # Generation WON the tie: its result is delivered, not discarded.
            self.assertEqual(result.text, "delivered")
            self.assertEqual(gen_calls["n"], 1, "generation must have run exactly once")
            # Both phases invoked the watcher (queue + generation).
            self.assertEqual(watch_calls["n"], 2)

            # Permit returned to full capacity exactly once — no leak, no
            # double-release — despite the tied disconnect_task.
            self.assertEqual(sem._value, 1)
            await asyncio.wait_for(sem.acquire(), timeout=0.5)
            sem.release()

            # Waiting gauge back to baseline; wait histogram recorded exactly one
            # observation for the single queued request.
            self.assertEqual(_gauge_value(metrics.inference_semaphore_waiting), gauge_before)
            self.assertEqual(
                _histogram_count(metrics.inference_semaphore_wait_seconds) - hist_before,
                1.0,
            )

        asyncio.run(scenario())


class DisconnectPollConfigTests(unittest.TestCase):
    """Env parser for the disconnect poll interval never yields a bad value."""

    def _resolve(self, value):
        env = {} if value is None else {"INFERENCE_DISCONNECT_POLL_SECONDS": value}
        with mock.patch.dict(os.environ, env, clear=False):
            if value is None:
                os.environ.pop("INFERENCE_DISCONNECT_POLL_SECONDS", None)
            return router._resolve_disconnect_poll_seconds()

    def test_default_when_unset(self):
        self.assertEqual(self._resolve(None), router._DEFAULT_DISCONNECT_POLL_SECONDS)

    def test_default_when_empty(self):
        self.assertEqual(self._resolve(""), router._DEFAULT_DISCONNECT_POLL_SECONDS)

    def test_valid_float(self):
        self.assertEqual(self._resolve("0.25"), 0.25)

    def test_non_numeric_falls_back(self):
        self.assertEqual(self._resolve("foo"), router._DEFAULT_DISCONNECT_POLL_SECONDS)

    def test_zero_falls_back(self):
        self.assertEqual(self._resolve("0"), router._DEFAULT_DISCONNECT_POLL_SECONDS)

    def test_negative_falls_back(self):
        self.assertEqual(self._resolve("-1"), router._DEFAULT_DISCONNECT_POLL_SECONDS)


if __name__ == "__main__":
    unittest.main(verbosity=2)
