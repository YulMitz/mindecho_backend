Task ordering is dependency-ordered: instrument (1–2) → measure (3) → fix (4–7) → evidence-gated (8) → close-out (9). Do not start a section before its predecessors are green. No task here runs dev/prod compose, live provider calls, migrations against real data, or a deploy.

## 1. Correlation id (instrument)

- [x] 1.1 Add `src/middleware/requestId.js` generating a UUIDv4 when `X-Request-Id` is absent, validating an inbound header against a UUID/opaque-token regex, storing it on `req.requestId`, and setting the `X-Request-Id` response header. Wire it before routes in the Express app bootstrap (`src/app.js` or `src/server.js`, whichever mounts middleware). Verify: `node --check src/middleware/requestId.js src/app.js`.
- [x] 1.2 Thread `requestId` from `src/controllers/chatController.js:85` through `src/services/chatService.js:80` into `src/utils/llm.js` `generateResponse`, without changing existing function-call sites' behaviour when it is absent. Verify: `node --check src/controllers/chatController.js src/services/chatService.js src/utils/llm.js`.
- [x] 1.3 Send the correlation id as an `X-Request-Id` header on the inference fetch at `src/utils/llm.js:260`. Verify: new Vitest asserts the header is present on the mocked fetch.
- [x] 1.4 Include `requestId` in the error JSON body produced by `src/middleware/errorHandler.js` and in the whitelisted Discord alert context in `src/utils/alert.js`, without adding user content. Verify: `npm test -- tests/utils/alert.test.js`.
- [x] 1.5 In `inference/src/router.py`, read `X-Request-Id` from the request headers, bind it to a contextvar, and include it in every log line for that request (generation and knowledge-selection phases). Verify: `PYTHONPATH=/home/mulkooo/.local/lib/python3.10/site-packages python3 -m py_compile inference/src/*.py inference/src/providers/*.py`.
- [x] 1.6 Add Vitest coverage in `tests/utils/llm-request-id.test.js` and pytest coverage in `inference/tests/test_request_id.py` for generate/honour/propagate/echo. Verify: `npm test -- tests/utils/llm-request-id.test.js` and `cd inference && python3 -m pytest tests/test_request_id.py`.

## 2. Metrics (instrument)

- [x] 2.1 Add `prom-client` to `package.json` and create `src/middleware/metrics.js` exposing a registry plus the counters/histograms named in the spec: `chat_messages_submitted_total{idempotent}`, `chat_messages_completed_total{outcome}`, `chat_user_messages_persisted_total`, `chat_model_messages_persisted_total`, `chat_duplicate_submissions_total{kind}`, `chat_e2e_latency_seconds`. Verify: `node --check src/middleware/metrics.js`.
- [x] 2.2 Mount an internal-only `GET /metrics` route on the backend, and confirm the public nginx `/api/` location cannot reach it (route path chosen outside `/api/`, documented in `docs/`). Do not modify nginx behaviour in this task. Verify: `node --check` plus a Vitest asserting the route is not under `/api`.
- [x] 2.3 Instrument `src/controllers/chatController.js` and `src/services/chatService.js` so that every accepted submission increments submitted-once and completed-once with exactly one outcome label from the closed set, including on the error paths that reach `next(err)`. Verify: `npm test -- tests/chat.test.js`.
- [x] 2.4 Add persistence counters at the USER write (`src/utils/llm.js:233`) and the MODEL write (`src/services/chatService.js:105`). Verify: Vitest asserting both counters move on a happy path and only the USER counter moves on a mid-pipeline failure.
- [x] 2.5 Add `prometheus-fastapi-instrumentator` to `inference/pyproject.toml` and expose `/metrics` on the inference app, ensuring it works under multiple uvicorn workers (multiprocess registry or per-worker scrape documented in `docs/`). Verify: `python3 -m py_compile inference/main.py inference/src/*.py`.
- [x] 2.6 Instrument `inference/src/router.py:104` with `inference_semaphore_waiting` gauge and `inference_semaphore_wait_seconds` histogram; instrument provider calls with `llm_provider_calls_total{provider,phase,outcome}`, `llm_provider_retries_total{provider,reason}`, `llm_call_duration_seconds{provider,phase}` where `phase ∈ {knowledge_selection, generation}` matching the `inference/src/provider_errors.py` vocabulary. Verify: `cd inference && python3 -m pytest tests/test_metrics.py`.
- [x] 2.7 Add Anthropic prompt-cache hit/miss counters from the existing cache path in `inference/src/router.py` without changing the default-off setting or the token threshold. Verify: pytest asserting counters increment from a mocked provider response containing cache usage fields.
- [x] 2.8 Add a cardinality guard test asserting no metric label contains the correlation id, user text, or user id. Verify: `npm test -- tests/metrics-cardinality.test.js` and the pytest equivalent.
- [x] 2.9 Document the metric catalogue and the outcome vocabulary in `docs/`. Verify: file exists and lists every metric in the spec.

## 3. Load harness (measure)

- [x] 3.1 Create a controllable mock provider (`inference/tests/mock_provider/` or `tests/load/mock-provider/`) supporting configurable latency, 429/5xx injection rate, and a deterministic seed, selectable by env var. Verify: unit test hitting the mock asserts injection rate is honoured for a fixed seed.
- [x] 3.2 Wire the mock provider into `docker-compose.test.yml` only, behind an env flag defaulting off, so existing integration tests are unaffected. Verify: `docker compose -f docker-compose.test.yml config` parses.
- [x] 3.3 Add k6 scripts under `tests/load/` implementing S1 normal (20 sessions, 1 msg/30s, 10 min), S2 target (100 sessions, same cadence), S3 overload ramp (100→300), S4 provider 429, S5 provider 5xx, S6 provider slow (30s/90s/180s), S7 client disconnect at 60s + resend, S8 duplicate submit (2s apart and concurrent). Verify: `k6 inspect tests/load/s1-normal.js` (repeat per script).
- [x] 3.4 Add `tests/load/README.md` documenting exact run commands against `docker-compose.test.yml`, the no-live-keys rule, and how to record a baseline. Verify: file exists with the commands.
- [ ] 3.5 Record a pre-fix baseline run of S1/S2/S6/S7/S8 into `tests/load/baselines/<date>-prefix.md`, including submitted-vs-completed reconciliation and duplicate/orphan counts. This baseline is the evidence gate for section 8. Verify: baseline file committed with raw k6 summary output.
  - NOTE: artifact created at `tests/load/baselines/2026-09-05-prefix.md` with exact commands + reconciliation template, but the RUN is DEFERRED — no compose-v2/podman-compose on this host to bring up the mock-provider test stack (docker=podman shim without compose; docker-compose v1 rejects the Compose-Spec `name:` key). Not a file defect; rerun on a compose-v2 host.

## 4. Timeout and downstream cancellation (fix)

- [ ] 4.1 Add `INFERENCE_REQUEST_TIMEOUT_MS` parsing with a validated default of 90000 and a startup warning on invalid values (mirror the env-parsing safety already used in `inference/src/router.py:30-60`). Verify: Vitest over the parser for unset/non-numeric/zero/negative.
- [ ] 4.2 Attach an `AbortController` signal to the fetch at `src/utils/llm.js:260` and map abort to a typed timeout error with `status = 504`, outcome `timeout`, and the correlation id. Verify: `npm test -- tests/utils/llm-timeout.test.js`.
- [ ] 4.3 Ensure `src/controllers/chatController.js` maps the timeout error to HTTP 504 with the stable client message and does not raise a provider Discord alert for it. Verify: Vitest asserting status 504 and no provider alert context.
- [ ] 4.4 In `inference/src/router.py`, detect client disconnect and cancel the in-flight generation task so the semaphore permit is released rather than held to completion. Verify: `cd inference && python3 -m pytest tests/test_router_cancellation.py`.
- [ ] 4.5 Guarantee no MODEL reply is stored as delivered for a `timeout`/`client_disconnected` submission (coordinate with section 6 state field). Verify: Vitest asserting the stored row is non-delivered for an aborted request.
- [ ] 4.6 Re-run S6 and S7 from the harness and record results in `tests/load/baselines/<date>-timeout.md`; the pass condition is zero orphan delivered replies and every aborted request accounted as `timeout`/`client_disconnected`. Verify: baseline file with raw output.

## 5. Idempotency / dedup (fix)

- [ ] 5.1 Add a Prisma migration adding nullable `clientMessageId` to the message model plus a partial unique index on `(sessionId, clientMessageId)` where non-null. Include the down/rollback statements in the migration notes. Verify: `npx prisma migrate diff` output reviewed and `npx prisma validate` passes (no migration executed against dev/prod).
- [ ] 5.2 Accept optional `clientMessageId` in the request validation in `src/controllers/chatController.js`, rejecting malformed values with the existing 4xx behaviour. Verify: `npm test -- tests/chat.test.js`.
- [ ] 5.3 Implement completed-duplicate replay: matching key on a terminal submission returns the stored reply with HTTP 200 and increments `chat_duplicate_submissions_total{kind="replay"}`, without calling inference. Verify: Vitest asserting the mocked inference fetch is not called.
- [ ] 5.4 Implement in-flight duplicate rejection: HTTP 409 with `code = 'DUPLICATE_SUBMISSION_IN_FLIGHT'` and the in-flight correlation id, counted as `kind="in_flight"`. Verify: Vitest with two concurrent submissions sharing a key.
- [ ] 5.5 Handle the unique-constraint race so the losing writer is treated as a duplicate rather than surfacing a raw Prisma error through the 400 branch at `src/controllers/chatController.js:134`. Verify: Vitest simulating a P2002 unique-violation.
- [ ] 5.6 Keep the legacy no-`clientMessageId` path working and count it as `idempotent="false"`. Verify: existing `tests/integration/chat-initial.integration.test.js` still passes via `npm run test:integration`.
- [ ] 5.7 Re-run S8 and record `tests/load/baselines/<date>-idempotency.md`; pass condition is zero duplicate USER rows and zero duplicate MODEL rows for a repeated key. Verify: baseline file.

## 6. Atomic / recoverable persistence (fix)

- [ ] 6.1 Add a message state/outcome column via an additive Prisma migration with a default value that preserves the meaning of existing rows. Verify: `npx prisma validate`; migration reviewed, not executed.
- [ ] 6.2 Write the USER row (`src/utils/llm.js:233`) in a non-terminal state and transition it to a terminal state matching the submission outcome on every exit path, including error paths. Verify: `npm test -- tests/utils/llm-persistence.test.js`.
- [ ] 6.3 Ensure a process death after the USER write leaves the row identifiable as non-terminal, and document the recovery query (rows non-terminal and older than the timeout budget) in `docs/`. No recovery job is implemented in this change. Verify: documented query plus a test asserting the state is non-terminal mid-pipeline.
- [ ] 6.4 Add failure-injection tests covering failure between WRITE #1 and WRITE #2, and assert the orphan metric delta reflects it. Verify: `npm test -- tests/utils/llm-persistence.test.js`.

## 7. Token normalization (fix)

- [ ] 7.1 Verify the truncation hypothesis offline against existing `Message.metadata.tokens` data using the read-only export scripts under `python/` and record the finding in `docs/`. Verify: written finding with counts, no production writes.
- [ ] 7.2 Introduce a single normalized output-token configuration value applied to both `inference/src/providers/anthropic.py:36` and `inference/src/providers/gemini.py:41`, with a documented default and env override. Verify: `python3 -m py_compile inference/src/providers/*.py` and `cd inference && python3 -m pytest tests/test_provider_token_budget.py`.
- [ ] 7.3 Add a regression test asserting both providers receive the same configured ceiling. Verify: the pytest above.

## 8. Evidence-gated work (do NOT start without section 3/4/5 baselines)

- [ ] 8.1 Compare S4/S5 baselines against the D10 gate (post-retry final failure rate > 1% of submissions). If the gate is not met, record "fallback deferred" with the measured number in `tests/load/baselines/decisions.md` and create no implementation task. Verify: decisions file states the number and the verdict.
- [ ] 8.2 Compare S2/S3 baselines against the D10 gates for backend replicas (Node event-loop lag P95 > 100ms or pool saturation) and per-user rate limiting (single-session permit monopolization). Record verdicts the same way. Verify: decisions file.
- [ ] 8.3 If and only if a gate is met, create a follow-up OpenSpec change for that item rather than expanding this one. Verify: the follow-up change directory exists, or the decisions file states no gate was met.
- [ ] 8.4 Record SSE/WebSocket, BullMQ/Redis queue, and speculative pre-warmed knowledge selection as deferred, evidence-gated decisions with their gate conditions in `tests/load/baselines/decisions.md`. Verify: all three named in the file.

## 9. Documentation, supersession and close-out

- [ ] 9.1 Mark `.plan/scaling-plan-100-concurrent-users.md` superseded at the top of the file, pointing to this OpenSpec change and to `.plan/scaling-progress-audit.md`. Preserve the rest of the file as history; do not delete content. Verify: header shows Superseded and the pointer.
- [ ] 9.2 Update `README.md`/`docs/` with the new env vars (`INFERENCE_REQUEST_TIMEOUT_MS`, `INFERENCE_ADMISSION_WAIT_MS`, normalized token ceiling, metrics endpoint), the outcome vocabulary, and the load-harness entry point. Verify: grep each env var name in the docs.
- [ ] 9.3 Confirm `frontend-impact.md` still matches the implemented contract (field names, statuses, error codes) and update it if implementation deviated. Verify: side-by-side check against the controller and error handler.
- [ ] 9.4 Run the full backend suite and the Python suite without live provider calls: `npm test`, `npm run test:integration`, `cd inference && python3 -m pytest`. Verify: all green, recorded in the handoff.
- [ ] 9.5 Run `openspec validate improve-inference-availability-reliability --strict` and resolve every reported issue. Verify: command exits clean.

## Out of scope (explicitly no task)

- Legacy Phase 1.6 backend container healthcheck. The audit classifies it implemented at `docker-compose.prod.yml:95-105`; per owner instruction no work is planned now.
