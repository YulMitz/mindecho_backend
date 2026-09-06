## Why

Users report three symptoms on chat: missing responses, duplicate responses, and unexplained errors. The 2026-04-08 draft `.plan/scaling-plan-100-concurrent-users.md` was written for a *throughput* problem and its architecture assumptions are now stale (it assumes 1 uvicorn worker, per-request LLM clients, no retry, no error normalization). The 2026-08-17 audit `.plan/scaling-progress-audit.md` shows the latency half is ~45% done while the reliability/observability half is missing: no timeout on the Node→inference call (`src/utils/llm.js:260`), no idempotency on message submission, non-atomic USER/MODEL persistence, no metrics surface, and no load-test harness. Without instrumentation none of the three symptoms can even be told apart in production, so this change sequences work as **instrument → measure → fix**.

## What Changes

- Add a request correlation id generated in Node, propagated to the inference service and echoed in logs and responses.
- Add internal-only Prometheus metrics on both services, with a label set that makes every submitted message attributable to exactly one terminal outcome.
- Add a deterministic k6 load harness running against `docker-compose.test.yml` with a controllable mock provider (latency/error injection), plus the S1–S8 baseline scenarios from the audit.
- Add a timeout + `AbortController` on the Node→inference call and downstream cancellation in FastAPI so abandoned work stops holding a semaphore permit.
- Add idempotent message submission keyed on a client-supplied message id, so a retry or double-tap cannot create a second USER/MODEL pair.
- Make USER/MODEL persistence atomic/recoverable so a mid-pipeline failure cannot leave a permanent orphan user message.
- Normalize provider output-token budgets (Anthropic `max_tokens=1000` vs Gemini `max_output_tokens=8192`).
- Gate provider fallback, backend replicas, rate limiting, and queueing behind measured evidence rather than committing to them up front.

## Capabilities

### New Capabilities

- `inference-availability-reliability`: correlation, metrics, terminal-outcome accounting, timeout/cancellation, exactly-once logical submission, overload semantics, and the 100-concurrent-session target.

### Modified Capabilities

- None. Existing `llm-provider-error-observability` semantics are treated as done and are built upon, not re-specified.

## Non-goals

- SSE/WebSocket streaming (tracked in `.plan/sse-message-streaming.md`).
- BullMQ / Redis job queue and Redis-backed rate limiting as automatic commitments; they are evidence-gated.
- Speculative pre-warmed knowledge selection (legacy 2.6) and selector statistics as a prerequisite.
- Backend container healthcheck (legacy Phase 1.6): audit classifies it implemented; explicitly dropped from this plan per owner instruction, no task created.
- Any production deployment, live-provider load testing, or prompt/therapy behavior change.

## Impact

- Node: `src/controllers/chatController.js`, `src/services/chatService.js`, `src/utils/llm.js`, `src/middleware/`(new correlation + metrics), `src/app.js`/`src/server.js`, `src/config/database.js`, `src/services/userService.js`, `src/controllers/adminController.js`.
- Python: `inference/src/router.py`, `inference/main.py`, `inference/src/providers/anthropic.py`, `inference/src/knowledge.py`, `inference/pyproject.toml`.
- Schema: one Prisma migration adding a client message id + unique constraint and a message outcome/state field (see `frontend-impact.md`).
- Test/infra: `docker-compose.test.yml` mock-provider wiring, new `tests/load/` k6 harness, Vitest and pytest additions.
- API surface: new optional request field and new response/error fields — see `frontend-impact.md` for the frontend contract.
- Supersedes `.plan/scaling-plan-100-concurrent-users.md`, which is marked superseded and retained for history.
