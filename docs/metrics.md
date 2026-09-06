# Metrics Catalogue & Outcome Vocabulary

OpenSpec change `improve-inference-availability-reliability`, section 2.

Both services expose Prometheus metrics on an **internal-only** `/metrics`
endpoint. Neither endpoint is routable through the public nginx `/api/` path.

- Backend (Node/Express): `GET /metrics` — mounted outside `/api/`
  (`src/app.js`), registry in `src/middleware/metrics.js`.
- Inference (FastAPI): `GET /metrics` via `prometheus-fastapi-instrumentator`
  (`inference/main.py`), custom metrics in `inference/src/metrics.py`.

## Cardinality & privacy rules

Labels are drawn from **small closed sets only**. The correlation id
(`X-Request-Id`), user message text, prompts, provider API keys, and user
identifiers beyond an opaque session id **must never** appear as a metric
label or label value. Guard tests: `tests/metrics-cardinality.test.js` and
`inference/tests/test_metrics.py::CardinalityGuardTests`.

## Terminal outcome vocabulary (closed set)

Every accepted chat submission reaches **exactly one** terminal outcome,
recorded once in `chat_messages_completed_total{outcome}`:

| outcome | meaning |
|---|---|
| `delivered` | reply generated and returned to the client |
| `duplicate` | idempotent replay/in-flight duplicate (section 5) |
| `client_disconnected` | client gone before the reply could be written |
| `timeout` | inference call exceeded `INFERENCE_REQUEST_TIMEOUT_MS` (section 4) |
| `overloaded` | admission/semaphore rejection (section 4/overload) |
| `provider_error` | provider returned a non-retryable / final error |
| `internal_error` | unexpected backend failure |

Reconciliation invariant: `chat_messages_submitted_total` equals the sum of
`chat_messages_completed_total` across all outcome labels once in-flight work
drains.

## Backend metrics (`src/middleware/metrics.js`)

| metric | type | labels | notes |
|---|---|---|---|
| `chat_messages_submitted_total` | counter | `idempotent` (`true`/`false`) | one increment per accepted submission |
| `chat_messages_completed_total` | counter | `outcome` (closed set above) | one increment per submission |
| `chat_user_messages_persisted_total` | counter | — | USER row write (WRITE #1) |
| `chat_model_messages_persisted_total` | counter | — | MODEL row write (WRITE #2) |
| `chat_duplicate_submissions_total` | counter | `kind` (`replay`/`in_flight`) | section 5 dedup |
| `chat_e2e_latency_seconds` | histogram | — | acceptance → terminal outcome |

Orphan count is the observable difference
`chat_user_messages_persisted_total − chat_model_messages_persisted_total`.

## Inference metrics (`inference/src/metrics.py`)

| metric | type | labels | notes |
|---|---|---|---|
| `inference_semaphore_waiting` | gauge | — | requests waiting for the concurrency permit |
| `inference_semaphore_wait_seconds` | histogram | — | time spent waiting for the permit |
| `llm_provider_calls_total` | counter | `provider`, `phase`, `outcome` | `phase ∈ {knowledge_selection, generation}`, `outcome ∈ {success, error}` |
| `llm_provider_retries_total` | counter | `provider`, `reason` | `reason ∈ {rate_limit, server_error, network}` |
| `llm_call_duration_seconds` | histogram | `provider`, `phase` | per-phase provider call duration |
| `anthropic_prompt_cache_events_total` | counter | `kind` (`hit`/`miss`) | derived from provider usage fields; does not change the default-off cache config |

`provider ∈ {GEMINI, ANTHROPIC}`.

## Multi-worker aggregation (inference)

The inference service runs under multiple uvicorn workers. For correct
aggregation set `PROMETHEUS_MULTIPROC_DIR` to a shared writable directory so
`prometheus_client`'s multiprocess collector merges each worker's series; the
instrumentator's `.expose()` honours that env var. When unset (single-worker
dev/test) the default in-process registry is used. Scrape topology (which
worker/endpoint Prometheus targets) is an ops follow-up outside this change.
