## Context

The request path for Step 2 is Node `src/utils/llm.js` → Python FastAPI `inference/src/router.py` → provider adapter `inference/src/providers/anthropic.py` or `gemini.py`.

Anthropic prompt caching is declared by adding `cache_control: {"type": "ephemeral"}` to a content block in the prefix hierarchy. The relevant hierarchy is `tools → system → messages`. Mind Echo does not currently use Anthropic tools here, so the only practical stable prefix is `system`: the base therapy prompt plus the selected knowledge bundle.

The current router builds one string:

```python
system_prompt = get_system_prompt(req.chatbot_type, req.prompt_options)
if knowledge_context:
    system_prompt = f"{system_prompt}

**Reference Knowledge**
...
{knowledge_context}"
```

Conversation history and the new user turn vary every request, so they must remain in `messages` and outside any cached region.

## Goals / Non-Goals

**Goals:**

- Make prompt-cache behavior safe to ship behind a default-off flag.
- Preserve exact default behavior when `ANTHROPIC_PROMPT_CACHE_ENABLED` is unset or false.
- Only add a cache breakpoint when the static prefix is naturally eligible for Anthropic's 4,096-token floor.
- Persist cache read/write token counts for observability.
- Avoid live provider calls in automated validation.

**Non-Goals:**

- Do not pad prompts to force eligibility.
- Do not increase `TOKEN_CAP` in this change.
- Do not implement Gemini context caching.
- Do not cache conversation history, current user messages, timestamps, request IDs, or any volatile content.

## Decisions

### Decision 1: Gate all prompt-cache request-shape changes behind an env flag

Add a helper in `router.py`, for example `_anthropic_prompt_cache_enabled()`, that reads `ANTHROPIC_PROMPT_CACHE_ENABLED` with conventional truthy values (`1`, `true`, `yes`, `on`). The default is false.

When disabled, keep passing the existing string `system_prompt` into `providers.anthropic.generate(...)`. This avoids any SDK request-shape risk before explicit rollout.

Rationale: prompt caching changes the Anthropic request shape and can introduce cache-write costs, so rollout should be opt-in after metrics review.

Alternative considered: enabling caching automatically for Anthropic whenever eligible. Rejected because current prompts are often below the cache floor and because default-on behavior would make request-shape and billing changes harder to isolate.

### Decision 2: Represent cacheable Anthropic system content as text blocks

Update `inference/src/providers/anthropic.py` so `generate()` accepts:

```python
system: str | list[dict]
```

It should pass the value through to `_client.messages.create(system=system, ...)` unchanged. The adapter should still return the same `text`, `model`, and `usage` shape.

Router builds blocks only for Anthropic when the flag is enabled and eligibility checks pass:

```python
system_blocks = [
    {"type": "text", "text": base_system_prompt},
    {
        "type": "text",
        "text": reference_knowledge_text,
        "cache_control": {"type": "ephemeral"},
    },
]
```

The breakpoint belongs on the final static system block because Anthropic caches through that block. If there is no knowledge context, do not mark the short base prompt unless it independently reaches the floor.

Rationale: keeping the base prompt and knowledge as system blocks preserves the stable prefix boundary while leaving volatile conversation content in `messages`.

Alternative considered: placing cache control on message history or the latest user turn. Rejected because those values change every request and would reduce cache hit rate while risking stale personalization boundaries.

### Decision 3: Use a conservative local eligibility heuristic

Use the same rough token heuristic already present in the knowledge code path (`len(text) // 4`) or a named equivalent helper such as `_estimated_tokens(text)`. Add `ANTHROPIC_PROMPT_CACHE_MIN_TOKENS = 4096` as a constant.

Only attach `cache_control` if:

- provider is `ANTHROPIC`,
- feature flag is enabled,
- the static prefix text is estimated at `>= 4096` tokens,
- and the cached block content is stable system/knowledge content.

If the prefix is below the floor, send the normal string prompt or unmarked blocks; do not pad.

Rationale: a local estimate is sufficient for guarding obviously ineligible requests without introducing tokenizer dependencies or live provider calls.

Alternative considered: padding prompts to force the 4,096-token floor. Rejected because it adds cost, changes model inputs, and is explicitly outside this metric-first change.

### Decision 4: Surface cache usage without schema migration

Anthropic usage may include:

- `cache_creation_input_tokens`
- `cache_read_input_tokens`

Add these keys to the provider-returned `usage` dict when present. `GenerateResponse.usage` already allows arbitrary dict data, so no Python response-schema migration is needed.

Update `buildResponseMetadata(response, provider)` in `src/utils/llm.js` to persist:

```js
metadata.cache = {
  write: <cache_creation_input_tokens or null>,
  read: <cache_read_input_tokens or null>,
};
```

Only create `metadata.cache` when either field is numeric. Existing token metadata remains unchanged.

Rationale: the existing usage object and Node metadata JSON can carry optional cache fields without a database schema migration.

Alternative considered: adding dedicated database columns for cache reads/writes. Rejected for this first rollout because sparse optional metadata is enough to validate behavior before committing to analytics schema changes.

### Decision 5: Test with mocked request shapes and usage objects

Provider/router tests should monkeypatch or stub the Anthropic adapter and SDK response objects. Assertions should prove:

- flag disabled → Anthropic still receives a string system prompt;
- flag enabled + eligible knowledge prefix → Anthropic receives system blocks and the final static block has `cache_control`;
- flag enabled + under-threshold prefix → no cache breakpoint is sent;
- Gemini path remains string-form and unchanged;
- usage cache fields are included when SDK usage exposes them.

Node tests should cover `buildResponseMetadata` cache extraction and absence when usage has no cache fields.

Rationale: mocked tests verify request shape and metadata handling deterministically without consuming live provider quota or exposing keys.

Alternative considered: validating with live Anthropic requests. Rejected for automated validation because live keys and provider behavior are explicitly out of scope unless Mulkooo approves them.

## Risks / Trade-offs

- **Risk: current prompts are too short for cache hits.** Mitigation: eligibility guard avoids paid writes for ineligible prefixes and metrics show whether future `TOKEN_CAP` changes are justified.
- **Risk: request-shape incompatibility in the Anthropic SDK.** Mitigation: default-off flag plus mocked provider tests for string and list branches.
- **Risk: cache invalidation from volatile content.** Mitigation: only system prompt and knowledge context are eligible; history/latest user message remain in `messages`.
- **Risk: operational surprise from extra write cost.** Mitigation: default off and only enable deliberately after reviewing cache metrics.

## Migration Plan

- Implement in-tree on the current branch; no git commit, push, or PR creation by agents.
- Add tests before/with implementation.
- Run focused Python and Node tests plus syntax checks.
- Validate OpenSpec strictly with `openspec validate add-anthropic-prompt-caching --strict`.
- Roll out by setting `ANTHROPIC_PROMPT_CACHE_ENABLED=true` only in an approved environment.
- Roll back by unsetting the flag; code can remain dormant.

## Deferred Questions (Non-blocking)

- Whether to raise `TOKEN_CAP` later to make more Step 2 prefixes eligible. This change intentionally defers that decision until cache metrics and selector behavior are observable.
- Whether a 1-hour Anthropic cache TTL is worth its higher write cost. This change uses only default ephemeral cache behavior.
