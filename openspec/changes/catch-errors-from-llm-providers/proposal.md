## Why

Users sometimes see the chatbot stop without a useful reply when Gemini or Anthropic fails, but the existing Discord alert system does not reliably capture these LLM-provider failures. The current path mostly logs provider errors inside the Python inference service and then the Node controller returns a 400 response, bypassing the centralized 5xx Discord alert middleware.

## What Changes

- Add typed, sanitized provider-error reporting in the Python inference service for both generation and knowledge-selection failures.
- Preserve provider status/category metadata when translating inference failures back through Node.
- Ensure failed chat replies surface as 5xx/502 server errors, not generic 400 client errors.
- Send Discord alerts for provider failures with actionable context such as provider, model, HTTP status/code, phase, sessionId, userId, short user-message hash, and request path, without exposing API keys or full user message content. (Accepted exceptions under Option B: the bounded `providerCode` field is a shape/length/known-prefix–filtered identifier; `phase` (truthy-only) and `providerStatusCode` (any non-nullish JSON) are forwarded verbatim without numeric/enum coercion — each carries an accepted residual, see `docs/provider-alert-context-sanitization.md`.)
- Add regression tests for Gemini/Anthropic error shapes, inference HTTP errors, and the chat endpoint alert path.

## Capabilities

### New Capabilities

- `llm-provider-error-observability`: Defines how LLM provider failures are classified, propagated, logged, alerted, and returned to API clients.

### Modified Capabilities

- None.

## Non-goals

- No change to therapy prompt behavior, RAG knowledge-selection quality, provider model choice, or provider failover policy.
- No new external monitoring service dependency.
- No large-scale live provider testing or production API-key exercise as part of implementation.

## Impact

- Python inference: `inference/src/router.py`, `inference/src/retry_utils.py`, `inference/src/providers/anthropic.py`, `inference/src/providers/gemini.py`, likely new provider-error normalization helper and tests under `inference/tests/`.
- Node backend: `src/utils/llm.js`, `src/services/chatService.js`, `src/controllers/chatController.js`, `src/middleware/errorHandler.js`, `src/utils/alert.js`, and Vitest coverage under `tests/`.
- Runtime behavior: provider failures should produce structured logs, Discord alerts in production, non-blocking knowledge-selection warning alerts, short user-message hash correlation, and stable API errors for the iOS client rather than silent/no-reply failure modes.
