## Context

The current request path is Node Express `POST /api/chat/sessions/:id/messages` → `src/controllers/chatController.js` → `src/services/chatService.js` → `src/utils/llm.js` → Python FastAPI `inference/src/router.py` → `inference/src/providers/{gemini,anthropic}.py`.

Existing protections:

- Python provider calls already retry transient statuses in `inference/src/retry_utils.py` for 408, 425, 429, 500, 502, 503, 504 and timeout/connection-like class names.
- Python `/generate` catches generation exceptions and raises `HTTPException(502, detail=str(e))`.
- Node `src/utils/alert.js` can send throttled/deduped Discord alerts in production.
- Node `src/middleware/errorHandler.js` sends Discord alerts for 5xx errors that reach Express `next(err)`.
- Node `src/server.js` alerts on fatal unhandled rejections/exceptions.

Current gaps:

- `sendSessionMessage` catches provider/inference failures directly and returns 400, so `errorHandler` never sees them and Discord is not alerted.
- `src/utils/llm.js` discards inference HTTP status and structured error details by throwing plain `Error(...)`.
- Python provider errors are logged as plain strings, losing provider/model/status/category/phase information.
- Knowledge-selection failures are swallowed as warnings, which is good for response availability but hides repeated provider failures during the RAG selector phase.
- There is no shared provider-error shape, so tests cannot assert observability coverage across Gemini, Anthropic, Node fetch failures, and FastAPI translation.

## Goals / Non-Goals

**Goals:**

- Classify and normalize LLM provider failures into stable fields: provider, model, phase, statusCode, providerCode, category, retryable, message, and sanitized debug summary.
- Preserve those fields from Python provider call through FastAPI response and Node thrown error.
- Alert Discord for generation failures that prevent a reply.
- Log and send Discord warning alerts for selector/knowledge failures while still allowing the final chat reply to continue without knowledge context.
- Return a client-safe 502 response for provider/inference failures so the iOS app can show a stable retry message.
- Avoid leaking API keys, authorization headers, complete prompts, full user messages, or raw provider payloads into Discord. (The bounded `providerCode` field is an accepted Option-B exception — a shape/length/known-prefix–filtered short identifier that may still carry an unknown-prefix token. The `phase` and `providerStatusCode` fields on the Node provider-error path are a further accepted Option-B residual: a forger of the structured-error body can place a truthy value in `phase` or any non-nullish JSON value in `providerStatusCode` and it is serialized into the alert. See `docs/provider-alert-context-sanitization.md`.)

**Non-Goals:**

- Provider failover between Gemini and Anthropic.
- Changing model names or prompt/RAG behavior.
- Adding Sentry, Datadog, OpenTelemetry, or another external observability service.
- Running live provider/API-key tests at scale.

## Decisions

### Decision 1: Normalize provider errors in Python first

Create a Python helper, likely `inference/src/provider_errors.py`, to convert arbitrary SDK exceptions into a JSON-safe `ProviderError` payload. Provider adapters or `router.py` should call it with explicit context.

- **Recommended shape**:
  - `error_type`: fixed string such as `llm_provider_error`
  - `provider`: `GEMINI` or `ANTHROPIC`
  - `model`: configured model name
  - `phase`: `generation` or `knowledge_selection`
  - `status_code`: HTTP/provider status if known
  - `provider_code`: provider-specific code/reason if known
  - `category`: one of `rate_limit`, `auth`, `quota`, `timeout`, `network`, `server`, `bad_request`, `blocked`, `unknown`
  - `retryable`: boolean based on existing retry policy/final failure
  - `message`: short sanitized text

**Why this over Node-only parsing:** Node only sees FastAPI's HTTP response and cannot reliably recover SDK-specific fields after Python converts exceptions to strings.

**Alternative considered:** Keep `detail: str(e)` and parse in Node. This is brittle and provider-SDK-version dependent.

### Decision 2: Keep FastAPI response status 502 for generation failures, but make `detail` structured

In `inference/src/router.py`, generation exceptions should raise:

```python
HTTPException(status_code=502, detail=normalized_error_dict)
```

Knowledge-selection exceptions should continue to degrade gracefully, but log the normalized structure and emit a Discord warning alert because repeated selector failures indicate degraded RAG behavior even when the user still receives a reply. Selector alerts MUST remain non-blocking and SHOULD use the same sanitized provider-error shape with `phase: knowledge_selection`.

**Why:** The client-visible failure remains a server-side upstream-provider problem, while structured `detail` allows Node to preserve context.

**Alternative considered:** Return 200 with fallback therapist text from Node/Python on provider failure. Not recommended here because it could mask provider outages and risks poor mental-health UX from a generic canned response.

### Decision 3: Convert inference failures to typed Node errors and pass them to centralized error middleware

In `src/utils/llm.js`, add a small typed error class or factory such as `InferenceProviderError extends Error` with:

- `status = 502` for provider/inference upstream failures
- `code = 'LLM_PROVIDER_ERROR'`
- `provider`, `model`, `phase`, `providerStatusCode`, `providerCode`, `category`, `retryable`, `sessionId`
- `safeMessage` for client response

In `src/controllers/chatController.js`, `sendSessionMessage` should distinguish validation/not-found errors from server errors. For provider/inference errors, call `next(error)` instead of responding 400 directly so `src/middleware/errorHandler.js` sends Discord alerts.

**Why this over manual `discordAlert` in the controller:** Centralized 5xx handling already exists and dedupes alerts. Keeping one path reduces missed coverage.

**Alternative considered:** Call `discordAlert` directly in `src/utils/llm.js`. This sees lower-level context, but it couples a utility to alert transport and can double-alert if the error later reaches middleware.

### Decision 4: Improve Discord alert payload formatting for typed LLM errors

Update `src/middleware/errorHandler.js` and/or `src/utils/alert.js` so typed errors can include structured context fields. The alert should include:

- route and HTTP method
- userId if authenticated
- public session id or internal id if available
- provider and model
- phase
- category
- provider HTTP status/code
- retryable
- short sanitized message
- short hash of the user message for correlation without exposing message content

Do not include full `conversation_history`, full user message text, auth headers, API keys, or raw provider response bodies. (The `providerCode` field is bounded to a shape/length/known-prefix–filtered short identifier under Option B and carries an accepted residual for unknown-prefix tokens; `phase`/`providerStatusCode` on the provider-error path carry an accepted residual: `phase` uses `|| 'generation'` (only truthy values survive) and `providerStatusCode` uses `?? null` (every non-nullish value survives), neither numeric/enum-validated — see `docs/provider-alert-context-sanitization.md`.)

**Why:** The reported symptom is no screenshots and unknown error code. The alert must capture the error code at the moment of failure.

### Decision 5: Tests should use mocked SDK/fetch failures, not live provider calls

- Python unit tests should instantiate fake exceptions with Anthropic-style `status_code`, Gemini-style `code`, `response.status_code`, timeout/network class names, and unknown exceptions.
- Node unit tests should stub `fetch` in `src/utils/llm.js` to return structured FastAPI errors and assert the thrown error fields/status.
- Chat controller/middleware tests should mock service errors and `discordAlert`/fetch to verify 5xx paths alert.

**Why:** Anthropic/Gemini API keys are valid production-impacting credentials. Live tests are billable/flaky and should not be required for this change.

## Risks / Trade-offs

- **Risk: duplicate alerts if both utility and middleware alert** → Mitigation: route generation failures through Express `next(error)` and keep Discord sending centralized in `errorHandler`.
- **Risk: leaking sensitive prompt/user content in alerts** → Mitigation: whitelist fields for alert context and add tests that full message text is absent.
- **Risk: existing clients expect 400 from send message failures** → Mitigation: provider failures are server failures and should be 502; keep validation errors as 400 and document API behavior in tests.
- **Risk: Python knowledge-selection failures become noisy** → Mitigation: send sanitized warning alerts for selector failures, but keep them non-blocking and rely on existing alert throttling/deduplication so repeated failures are visible without spamming Discord.
- **Risk: provider SDK exception shapes drift** → Mitigation: normalizer should inspect common fields defensively and always fall back to `category: unknown` with class name and sanitized message.

## Migration Plan

- Implement on a non-main feature branch, e.g. `feat/catch-errors-from-llm-providers`.
- Add tests first, then implementation.
- Verify with local mocked tests and syntax checks only; do not run live LLM tests unless Mulkooo explicitly approves.
- Deploy normally after PR review. No database migration is required.
- Rollback by reverting the feature branch/PR. Runtime env vars do not need to change.

## Resolved Questions

- Knowledge-selection provider failures SHALL send sanitized Discord warning alerts in addition to structured logs, while remaining non-blocking for chat replies.
- The default user-facing 502 provider-failure message is acceptable: `The AI provider is temporarily unavailable. Please try again shortly.`
- Alerts SHALL include a short hash of the user message for correlation without exposing the message content.
