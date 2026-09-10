## 1. Python provider error normalization

- [x] 1.1 Create `inference/src/provider_errors.py` with a JSON-safe provider error normalizer covering provider, model, phase, status code, provider code, category, retryable flag, exception class, and sanitized message.
- [x] 1.2 Add unit tests in `inference/tests/test_provider_errors.py` for Anthropic-style `status_code`, Gemini-style `code`, nested `response.status_code`, timeout/network class names, 401, 429, 5xx, and unknown exception shapes.
- [x] 1.3 Reuse or align with `inference/src/retry_utils.py` transient-status rules so retryable/category behavior is consistent with existing retry policy.
- [x] 1.4 Run Python unit tests for `test_provider_errors.py` and existing `test_retry_utils.py` without live provider API calls.

## 2. Python inference propagation and logging

- [x] 2.1 Update `inference/src/providers/anthropic.py` and `inference/src/providers/gemini.py` to expose configured model names to the router or normalizer without duplicating env parsing.
- [x] 2.2 Update `inference/src/router.py` generation error handling to return `HTTPException(status_code=502, detail=<structured provider error>)` after retries are exhausted.
- [x] 2.3 Update `inference/src/router.py` knowledge-selection error handling to log structured provider-error metadata with phase `knowledge_selection`, trigger a sanitized non-blocking warning alert path, and continue without knowledge context.
- [x] 2.4 Add/extend inference router tests to assert generation failures produce HTTP 502 with structured detail and knowledge-selection failures do not block response generation while still producing observable warning metadata.
- [x] 2.5 Syntax-check inference Python files with `PYTHONPATH=/home/mulkooo/.local/lib/python3.10/site-packages python3 -m py_compile inference/src/*.py inference/src/providers/*.py`.

## 3. Node typed inference errors

- [x] 3.1 Add a typed error class or factory in `src/utils/llm.js` for inference/provider failures with `status = 502`, `code = 'LLM_PROVIDER_ERROR'`, default safe client message `The AI provider is temporarily unavailable. Please try again shortly.`, provider metadata, session context, and short user-message hash when a message is available.
- [x] 3.2 Update the non-OK inference response path in `src/utils/llm.js` to parse structured FastAPI `detail`, preserve provider fields, and fall back safely for malformed/non-JSON bodies.
- [x] 3.3 Add handling for fetch/network failures when calling `INFERENCE_SERVICE_URL/generate`, mapping them to typed 5xx inference errors instead of generic 400-style errors.
- [x] 3.4 Add Vitest coverage in `tests/utils/llm.test.js` or a new focused file for structured provider errors, unstructured inference failures, and fetch/network failures.

## 4. Express error propagation and Discord alerts

- [x] 4.1 Update `src/controllers/chatController.js` so `sendSessionMessage` accepts `next` and forwards typed 5xx provider/inference errors to Express error middleware instead of returning 400.
- [x] 4.2 Preserve existing 4xx behavior for missing userId, missing message, invalid input, and missing session.
- [x] 4.3 Update `src/middleware/errorHandler.js` to include whitelisted typed-error metadata in `discordAlert` context for provider failures, including short user-message hash when available.
- [x] 4.4 Ensure alert context excludes API keys, auth headers, full prompts, full conversation history, and full user message content while retaining only the short hash for message correlation. (Documented exceptions: the bounded `providerCode` identifier and the uncoerced `phase`/`providerStatusCode` values — see `docs/provider-alert-context-sanitization.md`.)
- [x] 4.5 Add Vitest coverage for the chat controller/middleware path proving provider failures become 502/5xx and trigger Discord alert context in production-like env with the default safe client message.
- [x] 4.6 Add/extend tests for `src/utils/alert.js` if formatting changes are needed for typed provider metadata.
- [x] 4.7 Add or wire a non-blocking Discord warning path for knowledge-selection/RAG provider failures so selector degradation is visible even when final response generation succeeds.

## 5. Verification and handoff

- [x] 5.1 Run targeted Node tests: `npm test -- tests/utils/llm.test.js tests/utils/alert.test.js tests/chat.test.js` or the exact focused files created/updated.
- [x] 5.2 Run targeted Python tests from `inference/` without live API calls, including provider error and retry/router tests.
- [x] 5.3 Run syntax checks: `node --check src/utils/llm.js src/controllers/chatController.js src/middleware/errorHandler.js src/utils/alert.js` and the Python `py_compile` command from task 2.5.
- [x] 5.4 Run `openspec validate catch-errors-from-llm-providers --strict` and fix any artifact formatting issues.
- [x] 5.5 Summarize changed error behavior in the PR message, including the intentional 400-to-502 change for provider/inference failures, non-blocking knowledge-selection warning alerts, user-message hash correlation, and the no-live-provider-test constraint.
