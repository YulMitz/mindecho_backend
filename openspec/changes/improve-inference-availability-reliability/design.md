## Context

Request path today (audit `.plan/scaling-progress-audit.md:255-271`):

```
client → nginx /api/ (proxy_read_timeout 120s, nginx/conf.d/default.conf:24)
  → chatController.sendSessionMessage (src/controllers/chatController.js:85)
    → chatService.sendMessage (src/services/chatService.js:80)
      → llm.js generateResponse: history load (src/utils/llm.js:195-219),
        prisma.message.create USER (src/utils/llm.js:233)  ← WRITE #1
        fetch inference /generate (src/utils/llm.js:260)   ← NO TIMEOUT, NO SIGNAL
  → FastAPI /generate (inference/src/router.py:100)
      semaphore acquire (inference/src/router.py:104, whole-request scope)
      Step 0 summary + Step 1 selection (inference/src/knowledge.py:222) [retry ×3]
      Step 2 generation (inference/src/router.py:157)                    [retry ×3]
  → storeResponse MODEL message (src/services/chatService.js:105)        ← WRITE #2
```

Already in place and NOT re-specified here: module-level provider clients
(`inference/src/providers/anthropic.py:8`, `inference/src/providers/gemini.py:8`);
4 uvicorn workers (`inference/main.py:21-23`, `docker-compose.prod.yml:35`);
whole-request semaphore with safe env parsing (`inference/src/router.py:30-60,91-92,104`,
effective prod ceiling 20 × 4 = 80 concurrent LLM calls);
tenacity retry 3 attempts 1s→8s (`inference/src/retry_utils.py:62-76,91-97`);
Gemini per-attempt chat rebuild that already removed a real duplicate-content hazard
(`inference/src/providers/gemini.py:30-45`);
provider-error normalization and 502 propagation
(`inference/src/provider_errors.py`, `inference/src/router.py:179`, `src/utils/llm.js:97-121`,
`src/controllers/chatController.js:122-134`) shipped by `catch-errors-from-llm-providers`.

Verified gaps this change targets (audit `.plan/scaling-progress-audit.md:373-394`):

1. No timeout/abort on `src/utils/llm.js:260`; nginx cuts at 120s but nothing downstream is
   cancelled, so work continues, still writes the MODEL row, and still holds a permit.
2. No idempotency anywhere; no `clientMessageId`, no unique constraint, no dedupe.
3. No metrics surface at all — no `prom-client`, no `prometheus-fastapi-instrumentator`,
   no `/metrics` route.
4. No load-testing capability of any kind in the repo.
5. Non-atomic WRITE #1 / WRITE #2 → permanent orphan USER messages.
6. Anthropic `max_tokens=1000` (`inference/src/providers/anthropic.py:36`) vs Gemini
   `max_output_tokens=8192` (`inference/src/providers/gemini.py:41`) — 8× asymmetry.
7. Prompt caching implemented but default-off and its 4096-token threshold never validated
   against real bundle sizes (the `TOKEN_CAP` constant in `inference/src/knowledge.py` caps a
   knowledge bundle well below the cache threshold, so it is unknown whether the cache ever engages).
8. Residual `PrismaClient` instances (`src/services/userService.js:4`,
   `src/controllers/adminController.js:3`) plus no `connection_limit`/`pool_timeout` on
   `DATABASE_URL` → 3 pools under load.
9. Single Node replica (`docker-compose.prod.yml:60` `container_name` forces one instance).

## Goals / Non-Goals

**Goals**

- Make every submitted message attributable to exactly one terminal outcome.
- Make "no response", "duplicate response" and "unexplained error" separable in data.
- Bound every request in time and cancel abandoned work downstream.
- Produce a reproducible baseline before optimizing anything.

**Non-Goals**

- SSE/WebSocket streaming; BullMQ/Redis queue; Redis rate limiting; speculative pre-warmed
  knowledge selection; selector statistics as a prerequisite. All deferred or evidence-gated.
- Legacy Phase 1.6 backend container healthcheck — audit classifies it implemented
  (`docker-compose.prod.yml:95-105`); dropped from this plan per owner instruction, no task.
- Any production run, live-provider load test, migration execution, or deployment.

## Decisions

**D1 — Ordering is instrument → measure → fix, not the legacy plan's latency-first order.**
The reported symptoms are reliability, not throughput. Alternatives considered:
(a) fix the timeout first because it is the top-ranked risk — rejected because without
metrics we cannot prove the fix worked or detect the regression it might mask;
(b) legacy ordering (latency optimizations first) — rejected because it optimizes a problem
users are not reporting. Chosen: correlation → metrics → harness → fixes.

**D2 — k6 for the harness.** Single static binary, no dependency contamination.
Alternatives: Artillery (lives in `node_modules`, pollutes the backend dependency tree),
Locust (needs a Python env the Node side does not have). k6 scripts live under `tests/load/`
and are not wired into `npm test`.

**D3 — Mock provider, never live keys.** Required by the card and the only way to get
reproducible numbers. Implemented as a small HTTP stub selected by an env var in
`docker-compose.test.yml`, with configurable latency, 429/5xx injection rate, and a seed.

**D4 — Idempotency key is `(sessionId, clientMessageId)`, client-supplied, optional.**
Alternatives: (a) server-side content hash + time window — rejected, it would collapse a
user legitimately sending the same short text twice; (b) HTTP `Idempotency-Key` header —
equivalent, but a body field is easier for the existing iOS client and stays inside the
already-validated request schema. Optional so existing clients keep working; the metric
label `idempotent="false"` measures migration progress.

**D5 — In-flight duplicates return 409, completed duplicates replay 200.**
Alternative was to block and await the in-flight result; rejected because it doubles the
resource cost of exactly the situation that is already saturating the system.

**D6 — Timeout budget 90s default, strictly below nginx's 120s.** The backend must be the
component that decides the request is over, so the outcome is recorded as `timeout` rather
than the connection vanishing at the proxy. Retry backoff (1+2+4s per phase) must fit inside
the budget; the harness S6 scenario validates this.

**D7 — Admission wait bound of 5s, then 503 + `Retry-After`.** Explicit fast rejection beats
silent queueing. The current semaphore queues invisibly with no upper bound.

**D8 — Persistence: add a message state field rather than wrapping both writes in one
transaction.** A single transaction spanning the inference call would hold a DB connection
for the entire provider latency — strictly worse under load with three Prisma pools. So the
USER row is written with a non-terminal state and transitioned to a terminal state; a
recovery path can find non-terminal rows older than the timeout budget. Alternative
considered: write the USER row only after a successful reply — rejected, it loses the user's
message on failure, which is worse for a therapy product.

**D9 — Token normalization via one config value applied to both providers.** Cheapest fix
for the truncation hypothesis behind "unexplained error"; verifiable offline against existing
`Message.metadata.tokens` before any code change.

**D10 — Fallback / replicas / rate limiting / queue are evidence-gated.** Gate thresholds:
implement provider fallback only if S4+S5 show post-retry final failure rate > 1% of
submissions; implement replicas only if S2 shows Node event-loop lag P95 > 100ms or pool
saturation; implement rate limiting only if S3 shows a single session can consume more than
its fair share of permits. Otherwise record the measurement and defer.

**D11 — Prompt-cache observability only.** This change adds hit/miss counters so the
4096-token threshold question can finally be answered. It does not change the default-off
setting or the threshold.

## Risks / Trade-offs

- **Schema change on a live product.** Mitigated by making `clientMessageId` nullable and the
  unique constraint partial (only where non-null), so the migration is additive and the old
  client keeps working. Rollback = drop the column/index; no data loss.
- **Metrics cardinality.** Correlation id is explicitly banned as a label (spec requirement).
- **Timeout could surface as more visible failures.** That is intentional: today those
  requests fail invisibly. The `overloaded`/`timeout` split is what makes them explainable.
- **Harness numbers are mock-provider numbers.** They characterize *our* system, not provider
  latency. Stated explicitly so nobody reads S2 P95 as a production SLA.

## Migration Plan

1. Additive Prisma migration: nullable `clientMessageId`, partial unique index on
   `(sessionId, clientMessageId)`, and a message state/outcome column with a default that
   matches existing rows' meaning.
2. Deploy backend accepting but not requiring `clientMessageId`.
3. Frontend adopts `clientMessageId` and retry semantics (see `frontend-impact.md`).
4. Only after adoption is measured may the field be considered required — out of scope here.
5. Rollback: revert the code; the added column/index are inert for the old code path.

## Open Questions

- Where will `/metrics` be scraped from? This change only guarantees the endpoint is not
  publicly routable; the scrape topology (Prometheus service vs. ad-hoc curl in test) is
  deferred to the ops follow-up.
- Retention/alerting on the orphan counter is deferred; this change only makes it measurable.
