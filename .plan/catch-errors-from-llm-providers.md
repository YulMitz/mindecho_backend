# Catch Errors From LLM Providers Implementation Plan

> **For coder agent:** Implement the OpenSpec change in `openspec/changes/catch-errors-from-llm-providers/`. Do not touch `main`; use feature branch `feat/catch-errors-from-llm-providers`. Do not run dev/prod Docker Compose. Do not run live LLM/API-key tests unless Mulkooo explicitly approves.

**Goal:** Make Gemini/Anthropic failures observable end-to-end so failed chatbot replies return a proper 5xx/502 response and trigger Discord alerts with provider status/code/context.

**Architecture:** Normalize provider SDK exceptions in Python, return structured FastAPI 502 details for generation failures, convert those into typed Node errors, and route them through the existing Express centralized error handler/Discord alerter. Keep knowledge-selection failures non-blocking but structured in logs.

**Tech Stack:** Node 20, Express 5, Vitest 2.1, Python FastAPI, Anthropic SDK, Google GenAI SDK, Tenacity, OpenSpec `spec-driven` schema.

---

## Current Findings

- **OpenSpec change:** `openspec/changes/catch-errors-from-llm-providers/`
- **Validation:** `openspec validate catch-errors-from-llm-providers --strict` passes.
- **Current request path:** `src/controllers/chatController.js` → `src/services/chatService.js` → `src/utils/llm.js` → `inference/src/router.py` → `inference/src/providers/{gemini,anthropic}.py`
- **Discord alert utility:** `src/utils/alert.js`
- **Central Express alert path:** `src/middleware/errorHandler.js` only alerts when a 5xx reaches `next(err)`.
- **Fatal alert path:** `src/server.js` alerts for `unhandledRejection` and `uncaughtException`.
- **Core gap:** `sendSessionMessage` catches errors and returns 400 directly, so provider failures bypass `errorHandler` and do not send Discord alerts.
- **Core gap:** `src/utils/llm.js` throws plain `Error(...)` after inference non-OK responses, losing FastAPI status and provider metadata.
- **Core gap:** `inference/src/router.py` logs provider failures as plain strings and raises `HTTPException(502, detail=str(e))`, losing provider/model/status/category fields.

## OpenSpec Artifacts Created

- **Proposal:** `openspec/changes/catch-errors-from-llm-providers/proposal.md`
- **Design:** `openspec/changes/catch-errors-from-llm-providers/design.md`
- **Spec:** `openspec/changes/catch-errors-from-llm-providers/specs/llm-provider-error-observability/spec.md`
- **Tasks:** `openspec/changes/catch-errors-from-llm-providers/tasks.md`

## Required Branch

```bash
git switch -c feat/catch-errors-from-llm-providers
```

If branch already exists:

```bash
git switch feat/catch-errors-from-llm-providers
```

## Implementation Plan

### Task 1: Add Python provider error normalizer

**Objective:** Create a single JSON-safe normalization point for Gemini/Anthropic/unknown provider errors.

**Files:**

- Create: `inference/src/provider_errors.py`
- Test: `inference/tests/test_provider_errors.py`
- Reference: `inference/src/retry_utils.py`

**Steps:**

1. Create `inference/src/provider_errors.py`.
2. Implement helpers to extract status from exception attributes already recognized in `retry_utils.py`: `status_code`, `code`, `status`, and nested `response.status_code`.
3. Add category mapping:
   - `429` → `rate_limit`
   - `401` or `403` → `auth`
   - `400` or `422` → `bad_request`
   - `408`, timeout-like class names → `timeout`
   - connection/network-like class names → `network`
   - `500`, `502`, `503`, `504` → `server`
   - fallback → `unknown`
4. Add `retryable` using existing transient statuses and timeout/network class-name behavior.
5. Sanitize message by truncating and redacting obvious key-like fragments; do not include prompts/history.
6. Write fake exception tests for Anthropic-like, Gemini-like, response-nested, timeout/network, 4xx, 429, 5xx, and unknown shapes.

**Verification:**

```bash
cd /home/mulkooo/mind-echo-dev/inference
PYTHONPATH=/home/mulkooo/.local/lib/python3.10/site-packages python3 -m unittest tests.test_provider_errors tests.test_retry_utils
```

### Task 2: Return structured FastAPI 502 details

**Objective:** Preserve normalized provider metadata when `/generate` fails.

**Files:**

- Modify: `inference/src/router.py`
- Modify: `inference/src/providers/anthropic.py`
- Modify: `inference/src/providers/gemini.py`
- Test: new or existing inference router tests under `inference/tests/`

**Steps:**

1. Expose model names from provider modules with a small getter or constant, avoiding duplicated env parsing.
2. In `router.generate`, when `req.provider == "ANTHROPIC"`, pass provider/model/phase `generation` into the normalizer if generation fails.
3. When Gemini generation fails, normalize with provider/model/phase `generation`.
4. Raise `HTTPException(status_code=502, detail=<normalized dict>)`.
5. Keep knowledge selection inside the existing graceful `try/except`, but normalize and log with phase `knowledge_selection`.
6. Add tests that mock provider generation failure and assert HTTP 502 structured detail.
7. Add tests that mock knowledge-selection failure and assert generation still returns a response.

**Verification:**

```bash
cd /home/mulkooo/mind-echo-dev
PYTHONPATH=/home/mulkooo/.local/lib/python3.10/site-packages python3 -m py_compile inference/src/*.py inference/src/providers/*.py
```

Run the focused Python tests created/updated by the coder agent.

### Task 3: Convert inference failures into typed Node errors

**Objective:** Stop losing status/code metadata in `src/utils/llm.js`.

**Files:**

- Modify: `src/utils/llm.js`
- Test: `tests/utils/llm.test.js` or new focused test file

**Steps:**

1. Add `InferenceProviderError extends Error` or equivalent factory in `src/utils/llm.js`.
2. Set standard fields:
   - `status = 502`
   - `code = 'LLM_PROVIDER_ERROR'`
   - `safeMessage = 'The AI provider is temporarily unavailable. Please try again shortly.'`
   - provider/model/phase/category/providerStatusCode/providerCode/retryable/sessionId when available
3. In the non-OK fetch response block, parse JSON safely.
4. If `errorBody.detail` is an object, map its normalized fields onto the typed error.
5. If response body is malformed or unstructured, still throw a typed 5xx inference error with `provider`, `sessionId`, and `inferenceStatus` if known.
6. Wrap fetch/network exceptions from the inference request into typed 5xx inference errors.
7. Add tests with stubbed `fetch`; do not hit a real inference service.

**Verification:**

```bash
cd /home/mulkooo/mind-echo-dev
node --check src/utils/llm.js
npm test -- tests/utils/llm.test.js
```

### Task 4: Route provider failures through Express error middleware

**Objective:** Ensure Discord alerts fire from the existing centralized 5xx path.

**Files:**

- Modify: `src/controllers/chatController.js`
- Modify: `src/middleware/errorHandler.js`
- Possibly modify: `src/utils/alert.js`
- Test: `tests/chat.test.js`, `tests/utils/alert.test.js`, or new focused middleware/controller tests

**Steps:**

1. Update `sendSessionMessage` signature to `(req, res, next)`.
2. Keep missing userId/message and not-found responses inline as current 4xx behavior.
3. In the `catch`, if `error.status >= 500` or `error.code === 'LLM_PROVIDER_ERROR'`, call `return next(error)`.
4. For non-provider/non-5xx errors, preserve existing 400/429 behavior unless tests indicate a better existing convention.
5. Update `errorHandler` to whitelist typed-error metadata into `discordAlert({ context })`:
   - userId
   - sessionId
   - provider
   - model
   - phase
   - category
   - providerStatusCode
   - providerCode
   - retryable
   - request path/method already in message
6. Ensure no full prompts, full conversation history, full user message, auth headers, or API keys enter alert context.
7. Add tests proving provider failures become 502 and invoke alert path in production-like env.
8. Add tests proving validation/not-found errors stay 4xx and do not alert as LLM provider failures.

**Verification:**

```bash
cd /home/mulkooo/mind-echo-dev
node --check src/controllers/chatController.js src/middleware/errorHandler.js src/utils/alert.js
npm test -- tests/chat.test.js tests/utils/alert.test.js
```

### Task 5: OpenSpec and final validation

**Objective:** Prove the implementation satisfies the OpenSpec contract.

**Files:**

- Read/update if implementation reveals necessary artifact corrections:
  - `openspec/changes/catch-errors-from-llm-providers/proposal.md`
  - `openspec/changes/catch-errors-from-llm-providers/design.md`
  - `openspec/changes/catch-errors-from-llm-providers/specs/llm-provider-error-observability/spec.md`
  - `openspec/changes/catch-errors-from-llm-providers/tasks.md`

**Steps:**

1. Mark tasks complete in `openspec/changes/catch-errors-from-llm-providers/tasks.md` as implementation proceeds.
2. Run strict OpenSpec validation.
3. Run focused Python tests and Node tests.
4. Run syntax checks.
5. Prepare PR message summarizing behavior changes.

**Verification:**

```bash
cd /home/mulkooo/mind-echo-dev
openspec validate catch-errors-from-llm-providers --strict
PYTHONPATH=/home/mulkooo/.local/lib/python3.10/site-packages python3 -m py_compile inference/src/*.py inference/src/providers/*.py
node --check src/utils/llm.js src/controllers/chatController.js src/middleware/errorHandler.js src/utils/alert.js
```

## Tradeoffs

- **Recommended:** centralize Discord alerting in `errorHandler` and pass typed errors to `next(error)`. This avoids double-alerts and reuses existing dedupe/throttle behavior.
- **Alternative:** call `discordAlert` directly in `src/utils/llm.js`. This captures low-level context but risks duplicate alerts and couples low-level LLM utility code to Discord transport.
- **Recommended:** structured `HTTPException(502, detail=dict)` from FastAPI. This preserves provider metadata without making Node parse SDK strings.
- **Alternative:** keep `detail=str(e)` and parse strings in Node. This is brittle and likely to miss exactly the codes Mulkooo wants captured.
- **Recommended:** log knowledge-selection failures only at first. Users still get replies, so alerting every selector hiccup may create noise.
- **Alternative:** alert selector failures as warnings. Useful if RAG provider calls are failing frequently, but should be added only if signal/noise is acceptable.

## Open Questions for Mulkooo

- **Q1:** Should knowledge-selection failures send Discord warning alerts immediately, or remain structured logs only because replies still continue?
- **Q2:** Is the proposed client message acceptable: `The AI provider is temporarily unavailable. Please try again shortly.`?
- **Q3:** Should alerts include a short hash of the user message for correlation without content exposure? Default recommendation: no.

## PR Message Draft

```markdown
## Summary

- Normalize Gemini/Anthropic provider errors in inference with status/category/retryable metadata
- Propagate generation failures as structured 502 errors through Node
- Route failed chat replies through centralized Express error handling so Discord alerts include provider/model/status context
- Keep knowledge-selection failures non-blocking while logging structured metadata

## Tests

- npm test -- <focused Node test files>
- PYTHONPATH=/home/mulkooo/.local/lib/python3.10/site-packages python3 -m unittest <focused inference tests>
- openspec validate catch-errors-from-llm-providers --strict
- node --check src/utils/llm.js src/controllers/chatController.js src/middleware/errorHandler.js src/utils/alert.js
- PYTHONPATH=/home/mulkooo/.local/lib/python3.10/site-packages python3 -m py_compile inference/src/*.py inference/src/providers/*.py

## Notes

- Provider/inference generation failures intentionally move from generic 400 behavior to 502 server/upstream-provider behavior.
- No live Gemini/Anthropic calls are required for this validation.
```
