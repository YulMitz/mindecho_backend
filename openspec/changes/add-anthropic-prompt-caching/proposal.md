## Why

Mind Echo's Step 2 therapy-response generation can benefit from Anthropic prompt caching when the static request prefix is large enough and stable across nearby turns. The current implementation sends Step 2 Anthropic requests with a single string `system` prompt and does not expose Anthropic cache usage fields, so there is no safe way to enable, measure, or A/B cache behavior.

The existing `.plan/prompt-cache.md` analysis also shows an important constraint: current system prompt plus selected knowledge is usually below Anthropic's 4,096-token prompt-cache floor for `claude-haiku-4-5-20251001`. Therefore this change must be feature-flagged and metric-first, not a forced prompt-padding optimization.

## What Changes

- Add an Anthropic-only prompt-cache feature flag, default off.
- Allow the Anthropic provider adapter to accept either a string system prompt or Anthropic text-block system content.
- Build Step 2 Anthropic system blocks with a cache breakpoint only when caching is enabled, knowledge context exists, and the estimated static prefix is at least 4,096 tokens.
- Keep conversation history and the latest user message outside the cached region.
- Preserve existing Gemini behavior and all default-off behavior.
- Include Anthropic `cache_creation_input_tokens` and `cache_read_input_tokens` in inference usage and persisted model-response metadata.
- Add mocked/unit regression tests; do not require live provider API calls.

## Capabilities

### New Capabilities

- `anthropic-prompt-caching`: Defines how Step 2 Anthropic generation may mark stable system/knowledge prefixes as cacheable and how cache usage is reported.

### Modified Capabilities

- None.

## Non-goals

- No prompt padding to reach the 4,096-token cache floor.
- No caching for Step 0 or Step 1 selector calls.
- No Gemini context-cache work.
- No change to provider failover, model choice, therapy prompt behavior, or RAG selection quality.
- No live Anthropic API-key validation unless Mulkooo explicitly approves it.
- No automatic increase of `TOKEN_CAP`; this remains a later product/ops decision after metrics.

## Impact

- Python inference: `inference/src/providers/anthropic.py`, `inference/src/router.py`, and focused inference tests.
- Node backend: `src/utils/llm.js` metadata extraction and focused Vitest tests.
- Runtime/config: new `ANTHROPIC_PROMPT_CACHE_ENABLED` env flag, default `false`, documented in the environment sample or nearby runtime docs.
- Ops: default behavior remains unchanged until the flag is enabled; when enabled, cache writes occur only for naturally eligible prefixes.
