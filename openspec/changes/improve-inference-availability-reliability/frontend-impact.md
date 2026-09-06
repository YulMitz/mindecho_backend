# Frontend Impact Memo — improve-inference-availability-reliability

Audience: the iOS/app client team and anyone integrating with
`POST /api/chat/sessions/:id/messages`. This memo enumerates every proposed schema and
contract change in this OpenSpec change and states the required frontend action.
Nothing here is implemented yet; this is the planned contract.

## 1. Database schema / migrations

- **`clientMessageId` (new, nullable) on the message model** — additive. Partial unique
  index on `(sessionId, clientMessageId)` where the value is non-null.
  **Frontend action**: required — start sending `clientMessageId` (see §2).
- **Message state/outcome column (new)** — additive, defaulted so existing rows keep their
  current meaning. Backend-internal today.
  **Frontend action**: none for the first slice, but see §6 — do not assume every persisted
  USER message has a reply.
- **No other schema change.** No column removals, no renames, no type changes, no data
  backfill that alters existing values.

## 2. Request contract changes

- **`clientMessageId` (optional string, request body)** — client-generated stable id
  (UUIDv4 recommended) identifying one logical submission. It must stay the same across
  retries of the same message and must differ for a genuinely new message, including when
  the user sends identical text twice.
  **Frontend action**: required — generate once when the user taps send, reuse on every
  retry of that submission.
- **`X-Request-Id` (optional request header)** — if the client already has a trace id it may
  send it and the backend will adopt it. Otherwise the backend generates one.
  **Frontend action**: optional.
- **No other request field changes.** Existing fields, auth, and the endpoint path are
  unchanged. Omitting `clientMessageId` keeps today's behaviour.

## 3. Response and error contract changes

- **`X-Request-Id` response header** — present on every response, success or error.
  **Frontend action**: recommended — log it and surface it in bug reports; it is the only
  handle that ties a user complaint to server-side logs and metrics.
- **`requestId` in error JSON bodies** — added alongside the existing error shape.
  **Frontend action**: recommended — include in error reporting/telemetry.
- **New error code `DUPLICATE_SUBMISSION_IN_FLIGHT`** — returned with HTTP 409.
  **Frontend action**: required — see §4.
- **Success body fields** — unchanged (`reply`, `messageId`, `timestamp`). No removals or
  renames.
- **Error message text** — the existing stable provider message
  `The AI provider is temporarily unavailable. Please try again shortly.` is unchanged.

## 4. HTTP status changes

- **409 (new)** — duplicate submission while the first is still in flight.
  **Frontend action**: required — do NOT treat as a failure and do NOT resend. Wait and poll
  the session messages, or wait for the original request to return.
- **504 (new)** — the backend timed out waiting on inference (default budget 90s).
  **Frontend action**: required — retry is allowed, but MUST reuse the same
  `clientMessageId`. Retrying with a fresh id will produce a duplicate.
- **503 + `Retry-After` (new)** — the system is overloaded and rejected the request before
  doing work.
  **Frontend action**: required — honour `Retry-After`, back off, then retry with the same
  `clientMessageId`.
- **502 (unchanged)** — provider error, semantics already shipped by
  `catch-errors-from-llm-providers`.
- **200 on a replayed duplicate (behaviour change)** — a repeated submission whose original
  already completed returns the stored reply with HTTP 200 instead of generating a new one.
  **Frontend action**: none beyond sending `clientMessageId`; this is the desired outcome.
- **No existing status code changes meaning.** Existing 4xx validation behaviour is preserved.

## 5. Retry behaviour

- **Rule**: every retry of a user message MUST carry the original `clientMessageId`.
- **Retryable**: 503 (after `Retry-After`), 504, 502, network failure.
- **Not retryable**: 409 (already in flight — wait instead), 4xx validation errors.
- **Backoff**: client should use exponential backoff; the server's own retry budget already
  sits inside the 90s request timeout, so immediate client retries only add load.
  **Frontend action**: required — implement the id-preserving retry policy above.

## 6. Message state / outcome representation

- Every submission resolves to exactly one terminal outcome server-side:
  `delivered`, `duplicate`, `client_disconnected`, `timeout`, `overloaded`,
  `provider_error`, `internal_error`.
- **This vocabulary is not exposed in the API in this slice.** No new field on the message
  objects returned by the session-messages endpoint.
  **Frontend action**: none required now. Implication to be aware of: a USER message can
  legitimately exist without a MODEL reply, and the UI should not assume pairing. Exposing
  the state per message is a possible follow-up; it will be specified separately if requested.

## 7. Internal-only surfaces (no frontend action)

- **`GET /metrics` on the backend** — internal only, deliberately not routable through the
  public `/api/` path. **No frontend action.**
- **`GET /metrics` on the inference service** — internal only, never client-facing.
  **No frontend action.**
- **`X-Request-Id` propagation between backend and inference** — internal.
  **No frontend action.**
- **Provider output-token normalization** — server-side only; replies may become longer on
  Anthropic than today (previously capped at 1000 output tokens vs Gemini's 8192).
  **Frontend action**: verify the chat bubble/layout handles longer replies gracefully.
- **Load-test harness and mock provider** — test environment only, never reachable from a
  client build. **No frontend action.**

## 8. Compatibility and rollout

- All request/response changes are **additive and backward compatible**. An unmodified client
  keeps working, at the cost of no duplicate protection.
- Rollout order: (1) migration, (2) backend deploy accepting optional `clientMessageId`,
  (3) frontend adopts `clientMessageId` + 409/503/504 handling, (4) adoption measured via
  `chat_messages_submitted_total{idempotent="false"}`.
- `clientMessageId` becoming **required** is explicitly out of scope for this change and
  would be a separate, announced breaking change.
- Rollback: reverting the backend leaves the added column and index inert; no client change
  is required to roll back.

## 9. Summary of required frontend actions

- **Required**: generate and persist a `clientMessageId` per logical send; reuse it on all
  retries; handle 409 (wait, don't resend), 503 (honour `Retry-After`), 504 (retry with the
  same id).
- **Recommended**: capture `X-Request-Id` / `requestId` in client telemetry and bug reports.
- **Verify**: UI handles longer Anthropic replies and un-paired USER messages.
- **None**: metrics endpoints, internal correlation propagation, load harness, message
  state vocabulary (not exposed in this slice).
