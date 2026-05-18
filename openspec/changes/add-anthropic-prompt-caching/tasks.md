## 1. OpenSpec and baseline validation

- [x] 1.1 Confirm this change validates with `openspec validate add-anthropic-prompt-caching --strict` before implementation work starts.
- [x] 1.2 Inspect current dirty tree and avoid overwriting unrelated in-progress files from the existing LLM-provider-error work.
- [x] 1.3 Re-read `AGENTS.md` and confirm constraints in the handoff: no dev/prod compose, no commit/push/PR, no live provider-key tests.

## 2. Python Anthropic provider support

- [x] 2.1 Update `inference/src/providers/anthropic.py` so `generate()` accepts `system_prompt: str | list[dict]` (or renames to `system`) and passes it through unchanged to `messages.create(system=...)`.
- [x] 2.2 Extend Anthropic usage extraction to include numeric `cache_creation_input_tokens` and `cache_read_input_tokens` when present, while preserving existing `input_tokens` and `output_tokens` behavior.
- [x] 2.3 Add or update focused provider tests with mocked Anthropic response usage covering cache fields and missing fields.

## 3. Python router cache boundary

- [x] 3.1 Add router helpers/constants for `ANTHROPIC_PROMPT_CACHE_ENABLED`, truthy parsing, `ANTHROPIC_PROMPT_CACHE_MIN_TOKENS=*** and conservative token estimation.
- [x] 3.2 Refactor system prompt construction so base system text and reference-knowledge text can be combined either as the existing string or as Anthropic system blocks.
- [x] 3.3 For Anthropic only, when the flag is enabled and the static prefix estimate is at least 4,096 tokens, attach `cache_control: {"type": "ephemeral"}` to the final stable system block.
- [x] 3.4 Ensure conversation history and the current user message remain in `messages` and are never included in cacheable blocks.
- [x] 3.5 Ensure Gemini requests and default-off Anthropic requests keep current string prompt behavior.
- [x] 3.6 Add router tests for disabled flag, enabled eligible prefix, enabled under-threshold prefix, and unchanged Gemini behavior.

## 4. Node metadata persistence

- [x] 4.1 Update `src/utils/llm.js` `buildResponseMetadata()` to store `metadata.cache = { write, read }` when Anthropic usage includes numeric cache write/read token fields.
- [x] 4.2 Keep metadata backward-compatible: no `cache` property when cache fields are absent, and existing `tokens` / `latencyMs` behavior unchanged.
- [x] 4.3 Add or update Vitest coverage for cache metadata extraction and absent-field behavior.

## 5. Verification and handoff

- [x] 5.1 Document `ANTHROPIC_PROMPT_CACHE_ENABLED` in `.env.sample` or nearby runtime documentation, including the safe default-off behavior.
- [x] 5.2 Run focused Node tests for `buildResponseMetadata` / LLM utils.
- [x] 5.3 Run focused Python tests for Anthropic provider and router prompt-cache behavior without live API calls.
- [x] 5.4 Run syntax checks: `node --check src/utils/llm.js` and `python3 -m py_compile inference/src/*.py inference/src/providers/*.py` using the project-compatible Python path if needed.
- [x] 5.5 Run `openspec validate add-anthropic-prompt-caching --strict` and fix any artifact/formatting issues.
- [x] 5.6 Handoff summary must include files changed, tests run, feature flag default-off behavior, known 4,096-token floor limitation, and confirmation that no commit/push/PR was made.