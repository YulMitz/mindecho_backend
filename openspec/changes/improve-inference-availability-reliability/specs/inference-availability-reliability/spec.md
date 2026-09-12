## ADDED Requirements

### Requirement: Every chat submission carries a request correlation id
The system SHALL generate a correlation id for every chat message submission, propagate it to the inference service, and include it in logs, metrics exemplars where supported, and API responses.

#### Scenario: Correlation id generated at the edge
- **WHEN** `POST /api/chat/sessions/:id/messages` is received without an inbound `X-Request-Id` header
- **THEN** the backend SHALL generate a UUIDv4 correlation id and attach it to the request context

#### Scenario: Inbound correlation id is honoured
- **WHEN** the request carries a syntactically valid `X-Request-Id` header
- **THEN** the backend SHALL reuse that value as the correlation id rather than generating a new one

#### Scenario: Correlation id reaches the inference service
- **WHEN** the backend calls `INFERENCE_SERVICE_URL/generate`
- **THEN** it SHALL send the correlation id as an `X-Request-Id` header
- **AND** the inference service SHALL include that id in every log line emitted while handling the request

#### Scenario: Correlation id is returned to the client
- **WHEN** the chat endpoint returns any response, success or error
- **THEN** the response SHALL include the correlation id in the `X-Request-Id` response header and in the JSON error body when the response is an error

### Requirement: Exactly-once logical message submission
The system SHALL ensure that repeated submissions of the same logical user message produce at most one USER message row, at most one inference generation, and at most one MODEL reply row.

#### Scenario: Client supplies a client message id
- **WHEN** the client sends `clientMessageId` in the request body
- **THEN** the backend SHALL treat `(sessionId, clientMessageId)` as the idempotency key for the submission

#### Scenario: Duplicate submission after a completed request
- **WHEN** a submission arrives whose idempotency key matches an already-completed submission in the same session
- **THEN** the backend SHALL NOT create a new USER message, SHALL NOT call the inference service, and SHALL return the stored reply with HTTP 200

#### Scenario: Duplicate submission while the first is still in flight
- **WHEN** a submission arrives whose idempotency key matches a submission currently in progress
- **THEN** the backend SHALL NOT start a second inference call
- **AND** SHALL return HTTP 409 with `code = 'DUPLICATE_SUBMISSION_IN_FLIGHT'` and the correlation id of the in-flight request

#### Scenario: Concurrent duplicates race at the database
- **WHEN** two submissions with the same idempotency key are processed concurrently by different backend workers
- **THEN** a unique database constraint on `(sessionId, clientMessageId)` SHALL cause exactly one to proceed and the loser SHALL be handled as a duplicate rather than surfacing a raw database error

#### Scenario: Legacy client omits the client message id
- **WHEN** the request body has no `clientMessageId`
- **THEN** the backend SHALL accept the request and process it as today, and SHALL count it in `chat_messages_submitted_total{idempotent="false"}`

### Requirement: Every submission reaches exactly one terminal outcome
The system SHALL account for every accepted chat submission with exactly one terminal outcome drawn from a closed set.

#### Scenario: Terminal outcome vocabulary
- **WHEN** a submission finishes for any reason
- **THEN** its outcome SHALL be exactly one of `delivered`, `duplicate`, `client_disconnected`, `timeout`, `overloaded`, `provider_error`, `internal_error`

#### Scenario: Outcome is recorded even when the client is gone
- **WHEN** the client connection is closed before the reply can be written
- **THEN** the system SHALL still record a terminal outcome of `client_disconnected` and SHALL NOT leave the submission unaccounted

#### Scenario: Submitted and completed counts reconcile
- **WHEN** a load scenario finishes and all in-flight work has drained
- **THEN** `chat_messages_submitted_total` MUST equal the sum of `chat_messages_completed_total` across all outcome labels

### Requirement: Timeout and downstream cancellation on the inference call
The system SHALL bound the Node→inference call in time and SHALL cancel downstream work when the call is abandoned.

#### Scenario: Inference call exceeds its budget
- **WHEN** the call to `INFERENCE_SERVICE_URL/generate` exceeds `INFERENCE_REQUEST_TIMEOUT_MS` (default 90000, strictly below the nginx `proxy_read_timeout` of 120s)
- **THEN** the backend SHALL abort the request via `AbortController`, record outcome `timeout`, and return HTTP 504 with a stable client message and the correlation id

#### Scenario: Aborted request releases inference resources
- **WHEN** the backend aborts the HTTP request to the inference service
- **THEN** the inference service SHALL detect client disconnect, cancel the in-flight generation task, and release its concurrency semaphore permit rather than running the pipeline to completion

#### Scenario: No orphan reply is delivered to nobody
- **WHEN** a submission ends with outcome `timeout` or `client_disconnected`
- **THEN** the system SHALL NOT persist a MODEL reply for that submission in a state that is indistinguishable from a delivered reply

#### Scenario: Timeout budget is configurable and validated
- **WHEN** `INFERENCE_REQUEST_TIMEOUT_MS` is unset, non-numeric, or non-positive
- **THEN** the backend SHALL fall back to the default and log a warning at startup rather than disabling the timeout

### Requirement: Atomic and recoverable message persistence
The system SHALL prevent a mid-pipeline failure from leaving a user message permanently without a resolution.

#### Scenario: USER message records its own state
- **WHEN** a USER message is persisted before the inference call
- **THEN** it SHALL carry a state field whose value moves to a terminal value matching the submission outcome

#### Scenario: Failure after the USER write is resolvable
- **WHEN** the pipeline fails after the USER message is written and before a MODEL reply exists
- **THEN** the USER message state SHALL be updated to a terminal failure value in the same request lifecycle where possible
- **AND** if the process dies before that update, the record SHALL remain identifiable as non-terminal so a recovery path can find it

#### Scenario: Orphans are measurable
- **WHEN** metrics are scraped
- **THEN** the difference between `chat_user_messages_persisted_total` and `chat_model_messages_persisted_total` SHALL be observable as the orphan count independently of HTTP status accounting

### Requirement: Overload produces explicit fast rejection, not silent waiting
The system SHALL make saturation observable and SHALL degrade with an explicit rejection rather than an unbounded wait.

#### Scenario: Semaphore wait is bounded
- **WHEN** an inference request waits for a concurrency permit longer than `INFERENCE_ADMISSION_WAIT_MS` (default 5000)
- **THEN** the inference service SHALL reject with HTTP 503 and the backend SHALL return HTTP 503 with `Retry-After` and outcome `overloaded`

#### Scenario: Queue depth is visible
- **WHEN** requests are waiting for a permit
- **THEN** `inference_semaphore_waiting` (gauge) and `inference_semaphore_wait_seconds` (histogram) SHALL reflect the wait so "slow because queued" is distinguishable from "slow because the provider is slow"

#### Scenario: Overload is not reported as a provider failure
- **WHEN** a request is rejected for overload
- **THEN** it SHALL NOT be counted in `llm_provider_calls_total{outcome="error"}` and SHALL NOT raise a provider Discord alert

### Requirement: Provider 429, 5xx and slow responses have defined semantics
The system SHALL define observable, bounded behaviour for provider rate limiting, server errors, and slowness.

#### Scenario: Provider returns 429
- **WHEN** a provider call returns HTTP 429
- **THEN** the existing retry policy SHALL apply, each retry SHALL increment `llm_provider_retries_total{provider,reason="rate_limit"}`, and total retry time SHALL remain inside the request timeout budget

#### Scenario: Provider returns a retryable 5xx
- **WHEN** a provider call returns a status classified transient by `inference/src/retry_utils.py`
- **THEN** retries SHALL be counted and, on final failure, the submission SHALL end with outcome `provider_error` and HTTP 502 as already specified by `llm-provider-error-observability`

#### Scenario: Provider is slow but does not error
- **WHEN** a provider call exceeds the remaining request budget
- **THEN** the request SHALL end with outcome `timeout`, not `provider_error`, so the two failure modes remain distinguishable in metrics

#### Scenario: Output token budgets are comparable across providers
- **WHEN** a therapy reply is generated
- **THEN** the configured output-token ceiling SHALL come from a single normalized configuration value applied to both Anthropic and Gemini, so replies cannot be silently truncated on one provider only

### Requirement: Internal metrics surface
The system SHALL expose Prometheus metrics from both services on an internal-only endpoint.

#### Scenario: Metrics endpoint is not publicly routable
- **WHEN** `/metrics` is requested through the public nginx `/api/` path
- **THEN** the request SHALL NOT be proxied to the backend metrics handler

#### Scenario: Minimum metric set exists
- **WHEN** the backend `/metrics` endpoint is scraped
- **THEN** it SHALL expose at least `chat_messages_submitted_total`, `chat_messages_completed_total{outcome}`, `chat_user_messages_persisted_total`, `chat_model_messages_persisted_total`, `chat_duplicate_submissions_total`, and `chat_e2e_latency_seconds`

#### Scenario: Inference metric set exists
- **WHEN** the inference `/metrics` endpoint is scraped
- **THEN** it SHALL expose at least `inference_semaphore_waiting`, `inference_semaphore_wait_seconds`, `llm_provider_calls_total{provider,phase,outcome}`, `llm_provider_retries_total{provider,reason}`, `llm_call_duration_seconds{provider,phase}`, and Anthropic prompt-cache hit/miss counters

#### Scenario: Metric labels do not leak user content
- **WHEN** any metric is emitted
- **THEN** its labels SHALL NOT contain user message text, prompts, user identifiers beyond an opaque session id, or provider API keys

#### Scenario: Label cardinality is bounded
- **WHEN** metrics are emitted for a request
- **THEN** the correlation id SHALL NOT be used as a metric label

### Requirement: Deterministic load harness and the 100-session target
The system SHALL provide a reproducible load harness that runs without live provider calls and SHALL define the target-load pass condition.

#### Scenario: Harness runs against the test environment only
- **WHEN** the load harness is executed
- **THEN** it SHALL target the stack defined by `docker-compose.test.yml` with a mock provider and SHALL NOT require or use live provider API keys

#### Scenario: Mock provider is controllable
- **WHEN** the harness runs a failure-injection scenario
- **THEN** the mock provider SHALL support configurable response latency, configurable 429/5xx rates, and deterministic seeding so runs are comparable

#### Scenario: Baseline scenarios exist
- **WHEN** the harness suite is run
- **THEN** it SHALL implement scenarios S1 normal load, S2 target load, S3 overload ramp, S4 provider 429, S5 provider 5xx, S6 provider slow/timeout, S7 client disconnect and retry, and S8 duplicate submission

#### Scenario: Target load pass condition
- **WHEN** scenario S2 runs 100 concurrent sessions at one message per 30s per session for 10 minutes against the mock provider
- **THEN** there SHALL be zero unaccounted submissions, zero duplicate MODEL replies, zero `internal_error` outcomes, and P95 `chat_e2e_latency_seconds` below the recorded baseline threshold committed with the harness

#### Scenario: Overload pass condition
- **WHEN** scenario S3 ramps concurrency past the effective ceiling
- **THEN** excess requests SHALL be rejected as `overloaded` with HTTP 503 within the admission wait budget rather than hanging until the nginx read timeout

### Requirement: Optional and evidence-gated work is not implicitly committed
The system SHALL treat provider fallback, backend replicas, rate limiting, and job queueing as optional work gated on measured evidence.

#### Scenario: Fallback is gated
- **WHEN** the S4/S5 baselines show that final-failure rate after retries is below the threshold recorded in `design.md`
- **THEN** cross-provider fallback SHALL NOT be implemented in this change

#### Scenario: Replicas and rate limiting are gated
- **WHEN** the S2/S3 baselines show the Node event loop and connection pools are not the binding constraint
- **THEN** backend replicas and per-user rate limiting SHALL remain deferred with the measurement recorded as justification
