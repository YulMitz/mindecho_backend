## ADDED Requirements

### Requirement: Provider failures are classified with stable metadata
The system SHALL classify LLM provider failures into a JSON-safe error shape before returning them across service boundaries.

#### Scenario: Anthropic status error is normalized
- **WHEN** Anthropic raises an SDK error with an HTTP status code or provider code
- **THEN** the inference service SHALL record provider `ANTHROPIC`, the configured model, the HTTP status code when available, a provider code when available, a category, a retryable flag, the failure phase, and a sanitized message

#### Scenario: Gemini API error is normalized
- **WHEN** Gemini raises an SDK error with a `code`, `status`, or nested response status
- **THEN** the inference service SHALL record provider `GEMINI`, the configured model, the HTTP status code when available, a provider code when available, a category, a retryable flag, the failure phase, and a sanitized message

#### Scenario: Unknown provider error is still observable
- **WHEN** a provider SDK raises an error whose shape is not recognized
- **THEN** the system SHALL classify it as `unknown` while preserving the provider, model, phase, exception class name, and sanitized message

### Requirement: Generation failures propagate as upstream server errors
The system SHALL propagate LLM generation failures as upstream-provider server errors rather than generic client errors.

#### Scenario: Provider generation fails after retries
- **WHEN** the final therapy response generation call fails after the configured retry policy
- **THEN** the inference service SHALL return HTTP 502 with structured provider-error details
- **AND** the Node backend SHALL return a 5xx response to the client, preserving a safe user-facing message

#### Scenario: Inference service returns structured provider detail
- **WHEN** Node receives a non-OK response from `INFERENCE_SERVICE_URL/generate` with structured provider-error detail
- **THEN** Node SHALL throw a typed server error containing provider, model, phase, category, provider status/code, retryable, and session context

#### Scenario: Inference service returns unstructured failure
- **WHEN** Node receives a non-OK response from inference with missing or malformed error detail
- **THEN** Node SHALL still throw a typed 5xx inference error with status, session context, and a sanitized fallback message

### Requirement: Discord alerts capture provider failure context
The system SHALL send Discord alerts for LLM generation failures that prevent a chatbot reply in production.

#### Scenario: Chat reply fails because provider is unavailable
- **WHEN** `POST /api/chat/sessions/:id/messages` fails due to an LLM provider or inference upstream error
- **THEN** the centralized Express error handler SHALL send a Discord alert in production
- **AND** the alert SHALL include route, method, userId when available, sessionId when available, provider, model, phase, category, provider status/code, retryable flag, short user-message hash when a message is available, and sanitized message

#### Scenario: Alerting does not leak sensitive content
- **WHEN** Discord alert context is built for a provider failure
- **THEN** the alert SHALL NOT include API keys, authorization headers, full prompts, full conversation history, or full user message content
- **AND** the bounded `providerCode` field is an exception to this guarantee: it is a shape/length/known-prefix–filtered short identifier (Option B, see `docs/provider-alert-context-sanitization.md`), so an unknown-prefix identifier-shaped token (e.g. `hunter2`, `DIARY_ENTRY`) MAY pass through — an accepted residual risk, NOT a proof that `providerCode` contains no credential or user fragment
- **AND** the `phase` and `providerStatusCode` fields on the provider-error path are copied from the external structured-error body without numeric/enum coercion — `providerStatusCode` (`?? null`) preserves every non-nullish JSON value, while `phase` (`|| 'generation'`) collapses falsy values to `generation` and preserves only truthy JSON values — an accepted residual for the same internal dev-team audience

#### Scenario: Client receives stable retry message
- **WHEN** a generation provider failure is returned to the API client as HTTP 502
- **THEN** the client-facing response SHALL use the safe default message `The AI provider is temporarily unavailable. Please try again shortly.` unless a future product decision explicitly changes it

#### Scenario: Validation failures do not alert as provider errors
- **WHEN** the chat request fails due to missing userId, missing message, invalid provider, invalid chatbot type, or missing session
- **THEN** the system SHALL return the existing 4xx response behavior and SHALL NOT send an LLM provider Discord alert

### Requirement: Knowledge-selection failures remain non-blocking but observable
The system SHALL keep RAG knowledge-selection failures from blocking chat replies while making them diagnosable.

#### Scenario: Knowledge selection provider call fails
- **WHEN** `pick_knowledge` fails because an LLM provider call errors
- **THEN** the inference service SHALL continue generation without knowledge context
- **AND** the failure SHALL be logged with provider, model when known, phase `knowledge_selection`, category, retryable flag, and sanitized message
- **AND** the system SHALL send a sanitized Discord warning alert that identifies the failure as knowledge-selection/RAG degradation without blocking the chat reply

#### Scenario: Knowledge selection succeeds after retry
- **WHEN** a transient provider failure occurs during knowledge selection and a retry succeeds
- **THEN** the system SHALL continue with the selected knowledge context and SHALL NOT emit a generation-failure alert

### Requirement: Tests cover provider error observability without live API calls
The system SHALL verify LLM provider error observability using mocked provider and fetch failures.

#### Scenario: Python normalizer tests use fake provider exceptions
- **WHEN** Python inference tests run
- **THEN** they SHALL cover Anthropic-like, Gemini-like, timeout/network-like, HTTP 4xx, HTTP 429, HTTP 5xx, and unknown exception shapes without contacting live providers

#### Scenario: Node tests use mocked inference responses
- **WHEN** Node tests run
- **THEN** they SHALL cover structured FastAPI provider errors, unstructured inference failures, network/fetch failures, controller 5xx propagation, and Discord alert context without contacting live providers
