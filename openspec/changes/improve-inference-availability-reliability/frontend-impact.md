# Frontend Impact Memo — extracted Section 4

Audience: clients of `POST /api/chat/sessions/:id/messages`.
Status: this worktree contains timeout/downstream cancellation and the related
request-ID, metrics and provider-alert corrections. This memo describes only the
extracted behavior, not all future work in the parent OpenSpec change.

## Request and success compatibility

- Endpoint, authentication and existing request fields are unchanged. No new body
  field is required or introduced by this slice.
- `X-Request-Id` remains optional. A syntactically valid inbound ID is reused;
  otherwise the backend generates one. The response header echoes the assigned ID.
- Success remains HTTP 200 with `reply`, `messageId`, and `timestamp`. INITIAL-mode
  responses retain the existing `initialMode` metadata.
- No database migration, message-state field, output-token change or new public
  endpoint is included.

## Timeout, errors and request IDs

- HTTP 504 means the backend's Node→inference call exceeded its configured budget
  (`INFERENCE_REQUEST_TIMEOUT_MS`, default 90000ms). The budget includes response
  headers and body consumption, including non-2xx error bodies; it does not bound
  database operations before or after inference.
- The stable timeout message is:
  `The AI provider is temporarily unavailable. Please try again shortly.`
- Centralized errors retain `{ message, error, requestId }`; in production `error`
  is `{}`. Direct chat/auth 4xx responses retain `{ message, requestId }` when an
  ID is assigned. The internal `INFERENCE_TIMEOUT` code is not a new JSON field.
- Structured provider failures still return 502. Unstructured upstream errors
  and transport faults also return 502, but are accounted as `internal_error`,
  not `provider_error`. Existing validation/auth/not-found behavior is preserved.
- This slice does not implement admission-wait 503/`Retry-After` behavior.
- Frontend action: handle 504 as a failed/uncertain submission, not successful
  delivery. Capture `X-Request-Id` and error-body `requestId` in diagnostics.

## Cancellation, persistence and retries

- Client disconnect aborts the outbound inference fetch/body read. Inference
  observes ASGI `http.disconnect`, cancels queued or in-flight work, and releases
  the semaphore. Its internal 499 is not a response promised to a disconnected
  frontend. `INFERENCE_DISCONNECT_POLL_SECONDS` is compatibility-only; the current
  watcher is receive-based and does not poll.
- The controller records `client_disconnected` without sending a response or
  forwarding that error to the alert handler. Timeout can still trigger a generic
  5xx alert, but not provider-specific alert context.
- A generation abort prevents the MODEL write. A disconnect during the MODEL
  transaction rolls it back when observed inside the transaction callback. A
  disconnect after that check may leave a committed, undelivered MODEL row; the
  trailing service check and response lifecycle safeguard delivery accounting,
  not row-level state. Task 4.5 remains deferred pending Section 6.
- `delivered` means the response flushed to the OS/TCP stack, not that the client
  application read it. No application acknowledgment is implemented.
- Frontend action: tolerate unpaired USER messages and uncertain outcomes after
  a timeout/network loss. Reconcile session history before offering a resend;
  repeated requests in this slice can create additional messages. Do not silently
  auto-resend or assume aborting the UI erased persisted data.

## Rollout and deferred evidence

- No schema rollout is needed. Coordinate backend and inference deployment so
  backend aborts meet the disconnect-aware inference endpoint. Set a backend
  timeout below the deployed proxy timeout; the 90s default is below nginx's 120s.
- Unmodified clients keep the same request/success shapes, but must tolerate 504.
  Rollback of this slice requires no frontend field or database rollback; removing
  cancellation restores the former abandoned-work risk. No deployment is performed
  as part of this extraction.
- Metrics endpoints and provider-alert sanitization are internal-only; no frontend
  integration is required. Accepted alert residuals remain documented in
  `docs/provider-alert-context-sanitization.md`.
- Tasks 3.5 (pre-fix baseline), 4.5 (full row-level delivery-state guarantee) and
  4.6 (S6/S7 load evidence) remain unchecked. Focused tests are not load evidence.
