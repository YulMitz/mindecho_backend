## ADDED Requirements

### Requirement: Default-off Anthropic prompt caching

The system SHALL keep Anthropic prompt caching disabled unless `ANTHROPIC_PROMPT_CACHE_ENABLED` is set to a recognized truthy value.

#### Scenario: Flag absent preserves existing Anthropic request shape

- **GIVEN** `ANTHROPIC_PROMPT_CACHE_ENABLED` is absent or false
- **WHEN** Step 2 generation uses provider `ANTHROPIC`
- **THEN** the Anthropic provider receives the system prompt in the existing string form
- **AND** no `cache_control` field is sent.

#### Scenario: Flag enabled allows cacheable system blocks

- **GIVEN** `ANTHROPIC_PROMPT_CACHE_ENABLED` is true
- **AND** Step 2 generation uses provider `ANTHROPIC`
- **AND** the stable system plus reference-knowledge prefix is estimated at least 4,096 tokens
- **WHEN** the request is sent to Anthropic
- **THEN** the system content is sent as Anthropic text blocks
- **AND** the final stable system block includes `cache_control: {"type": "ephemeral"}`.

### Requirement: Cache boundary excludes volatile conversation content

The system SHALL include only stable system-prompt and reference-knowledge content before an Anthropic prompt-cache breakpoint.

#### Scenario: Latest user message is not cached

- **GIVEN** prompt caching is enabled and an Anthropic Step 2 request is eligible
- **WHEN** the router builds the Anthropic request
- **THEN** conversation history remains in the `messages` array
- **AND** the latest user message remains in the `messages` array
- **AND** neither conversation history nor the latest user message is included in a system block with `cache_control`.

#### Scenario: Gemini behavior is unchanged

- **GIVEN** Step 2 generation uses provider `GEMINI`
- **WHEN** prompt-cache code is present
- **THEN** Gemini receives the same string system prompt behavior as before
- **AND** no Anthropic `cache_control` field is added.

### Requirement: Ineligible prefixes are not padded or forced

The system SHALL NOT pad or otherwise inflate prompts to meet Anthropic's prompt-cache minimum prefix length.

#### Scenario: Under-threshold prefix does not get cache control

- **GIVEN** `ANTHROPIC_PROMPT_CACHE_ENABLED` is true
- **AND** Step 2 generation uses provider `ANTHROPIC`
- **AND** the stable system plus reference-knowledge prefix is estimated below 4,096 tokens
- **WHEN** the request is built
- **THEN** no `cache_control` field is sent
- **AND** no artificial padding text is added.

### Requirement: Anthropic cache usage is observable

The system SHALL preserve Anthropic prompt-cache usage fields when the provider returns them.

#### Scenario: Inference usage includes cache token fields

- **GIVEN** Anthropic returns usage with `cache_creation_input_tokens` and `cache_read_input_tokens`
- **WHEN** the Python provider returns the generation result
- **THEN** the result usage includes those numeric fields
- **AND** existing input/output token fields remain present.

#### Scenario: Model response metadata stores cache usage

- **GIVEN** Node receives an inference response with usage cache token fields
- **WHEN** `buildResponseMetadata()` builds message metadata
- **THEN** metadata includes `cache.write` from `cache_creation_input_tokens`
- **AND** metadata includes `cache.read` from `cache_read_input_tokens`
- **AND** existing token metadata remains unchanged.

#### Scenario: Metadata remains backward-compatible without cache fields

- **GIVEN** Node receives an inference response whose usage has no cache token fields
- **WHEN** `buildResponseMetadata()` builds message metadata
- **THEN** metadata does not include a `cache` property
- **AND** no error is thrown.
