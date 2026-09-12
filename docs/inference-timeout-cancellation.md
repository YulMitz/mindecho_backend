# Inference timeout & downstream cancellation (OpenSpec section 4)

OpenSpec change: `improve-inference-availability-reliability`, section 4.
Environment variables and behaviour introduced by the timeout / cancellation work.

## Environment variables

| Var | Default | Where | Effect |
|-----|---------|-------|--------|
| `INFERENCE_REQUEST_TIMEOUT_MS` | `90000` | Node backend (`src/utils/llm.js`) | Time budget for the Node→inference `POST /generate` call. Driven by an `AbortController`. Strictly below nginx's 120s `proxy_read_timeout` (design D6) so the **backend** decides the request is over and records a `timeout` outcome instead of the connection vanishing at the proxy. Unset / non-numeric / zero / negative → falls back to the default and logs a warning at startup (never disables the timeout). |
| `INFERENCE_DISCONNECT_POLL_SECONDS` | `0.5` | Inference service (`inference/src/router.py`) | Retained for configuration compatibility only. The extracted watcher awaits ASGI `http.disconnect` via `request.receive()`; it does not poll. The old parser still falls back on invalid/non-positive values, but this value does not control detection latency. |

## Behaviour

### Timeout (tasks 4.1–4.3)

1. `src/utils/llm.js` wraps the inference `fetch` in an `AbortController` armed
   with a `setTimeout(INFERENCE_REQUEST_TIMEOUT_MS)`. The timer stays armed
   through the **complete** response — headers *and* body consumption
   (`response.json()`) — not merely until fetch resolves headers. A provider can
   flush headers promptly then stall mid-body; the timer is cleared only after
   the body is fully parsed (or an error is mapped) in a single `finally` that
   wraps the whole request+parse, so a stalled body still aborts at the budget.
2. If the timer fires, the fetch (or the in-flight body read) rejects with an
   `AbortError`. `generateResponse` maps this to a typed `InferenceTimeoutError`:
   - `code = 'INFERENCE_TIMEOUT'` (distinct from `LLM_PROVIDER_ERROR`)
   - `status = 504`, `outcome = 'timeout'`
   - carries the correlation id.
3. `chatController.outcomeForError` classifies the 504 as the terminal outcome
   `timeout` (a slow inference call is **not** a `provider_error`, keeping the
   two failure modes distinguishable in metrics).
4. `errorHandler` returns HTTP 504 with the stable client message and the
   correlation id, and — because the error is not `LLM_PROVIDER_ERROR` — does
   **not** attach provider error context, so a timeout never trips a
   provider-specific Discord alert.

A genuine transport failure (ECONNREFUSED / DNS / reset) that is *not* an abort
maps to `InferenceInternalError` (502, `internal_error`), rather than being
misclassified as a provider failure.

### Downstream cancellation (task 4.4)

When the Node `AbortController` aborts, the underlying socket to the inference
service closes. `POST /generate` runs the generation pipeline as a task and races
it against a disconnect watcher (`_watch_disconnect`). On disconnect the pipeline
task is cancelled — abandoning the provider call — and the semaphore permit is
released in the endpoint's `finally`, so an abandoned request stops holding a
concurrency slot. The watcher awaits ASGI `http.disconnect` rather than polling.
The endpoint raises HTTP 499 (client closed request); the Node side records
`timeout` or `client_disconnected` according to its abort cause and does not
depend on reading that body.

### End-to-end client-disconnect propagation (tasks 4.4/4.5)

A downstream client (the iOS app) can drop the connection *before* the backend's
own 90s budget elapses — e.g. it hangs up at 60s while the provider would finish
at 70s. This is a distinct terminal outcome, `client_disconnected`, and must not
be misclassified as the backend's `timeout`:

1. `chatController.sendSessionMessage` creates a per-request `AbortController` and
   arms it from the Express `req 'aborted'` and `res 'close'` events (ignoring a
   normal `close` that fires after `res.writableEnded`). Its signal is threaded
   through `chatService.sendMessage(..., { clientSignal })` into
   `generateResponse(..., { clientSignal })`.
2. In `generateResponse` the client signal is linked into the same
   `AbortController` that drives the timeout, so a disconnect aborts the in-flight
   fetch/body read and closes the socket — which the inference service detects as
   a disconnect (§ *Downstream cancellation*) and cancels + releases its permit.
   An `abortReason` flag records *why* we aborted (`timeout` vs
   `client_disconnected`) so the catch throws the matching typed error.
3. A caller-driven abort maps to a typed `ClientDisconnectedError`
   (`code = 'CLIENT_DISCONNECTED'`, `status = 499`,
   `outcome = 'client_disconnected'`) — never `InferenceTimeoutError`.
4. `chatController.outcomeForError` keys `client_disconnected` off that code
   (checked *before* the 504 branch). The controller records exactly one
   `chat_messages_completed_total{outcome="client_disconnected"}` and then
   returns without responding or forwarding to the error handler — there is no
   live socket to write to and no backend fault to alert on.
5. No MODEL reply is persisted as delivered: `generateResponse` throws before
   `storeResponse` for a mid-generation disconnect; `chatService.sendMessage`
   re-checks the client signal after inference resolves; and `storeResponse`
   writes the MODEL row inside an interactive transaction that re-reads the
   disconnect signal before commit, rolling the write back if the client is gone
   (see task 4.5 below).

Verified by `tests/utils/llm-timeout.test.js` (client-disconnect → typed error,
distinct from timeout; no MODEL persist) and the cross-layer end-to-end
`tests/chat-disconnect-e2e.test.js`, which drives the REAL
controller → chatService → generateResponse → fetch path (only infra mocked):
the controller records exactly one `client_disconnected`, forwards nothing to
the error handler, raises no Discord alert, and — including a disconnect that
lands DURING the MODEL persist (the transaction rolls back, no MODEL row
commits) — never reports `delivered`.
(`tests/chat-disconnect.test.js` is a companion controller test that mocks the
whole chatService; it pins the controller's outcome/alert contract but is NOT
end-to-end and cannot catch a regression in the service→inference bridge.)

## Task 4.5 — no orphan delivered reply, and its section-6 dependency

Spec requirement: *"No orphan reply is delivered to nobody"* — a submission that
ends with `timeout` (or `client_disconnected`) MUST NOT persist a MODEL reply in
a state indistinguishable from a delivered reply.

**What section 4 guarantees today:** on a timeout, `generateResponse` throws the
`InferenceTimeoutError` *before* returning, so `chatService.sendMessage` never
reaches `storeResponse` — **no MODEL row is written at all** for a timed-out
submission. The USER row (WRITE #1) is written; the MODEL write (WRITE #2) is
never reached. This is verified in `tests/utils/llm-timeout.test.js`
("USER row is written but no MODEL reply is stored on timeout").

**Dependency on section 6 (documented, not faked):** the spec's stronger
"records its own terminal state" guarantee — where the USER row carries an
explicit non-terminal→terminal `state`/`outcome` field so a recovery path can
find rows abandoned by a *process death* between WRITE #1 and WRITE #2 — requires
the additive message-state column introduced in **section 6.1/6.2**
(`design.md` D8). That schema change is out of scope for section 4 (Prisma
migration; sections are dependency-ordered). Until section 6 lands:

- The "not delivered" guarantee holds because no MODEL row exists for a timeout.
- For a **client disconnect during the MODEL persist** (the round-3 race):
  `storeResponse` performs the MODEL INSERT (plus the session `updatedAt` touch)
  inside a Prisma interactive transaction and re-reads the client signal
  immediately before commit. If the client is gone it throws
  `ClientDisconnectedError` from inside the transaction, so Prisma ROLLS THE
  WHOLE UNIT BACK — no MODEL row commits, `chat_model_messages_persisted_total`
  is not incremented — and the controller records `client_disconnected` (never
  `delivered`) and writes nothing to the dead socket. This is a genuine DB
  rollback within the write window, not a compensating delete. Covered by
  `tests/chat-disconnect-e2e.test.js` (persistence-race case: `created=[USER]`
  only, persisted counter untouched). Task **4.5 remains unchecked** only for the
  strictly-post-commit window: a disconnect that lands *after* the transaction
  commits (including the narrow callback→commit window, since Prisma awaits the
  callback THEN commits and the pre-commit signal check has already passed)
  leaves a durably-persisted reply. That row CANNOT be rolled back, so the
  guarantee for this window is made **unambiguous** rather than eliminated:
  `chatService.sendMessage`'s trailing post-commit re-check throws
  `ClientDisconnectedError`, so the submission is accounted exactly once as
  `client_disconnected` (never `delivered`), nothing is written to the dead
  socket / forwarded / alerted. The submission outcome is distinguishable in
  metrics, but the committed row itself remains indistinguishable from a
  delivered row. Covered by
  `tests/chat-disconnect-e2e.test.js` (callback→commit-window case with a real
  commit barrier: MODEL create on the transaction-scoped client, durable commit,
  persisted counter increments, outcome exactly one `client_disconnected`). What
  is still missing is a **row-level** terminal-state column that would let a
  reader distinguish "persisted but undelivered" from "delivered" by inspecting
  the row itself; that needs the section-6 additive migration.
- Missing MODEL writes are observable via
  `chat_user_messages_persisted_total − chat_model_messages_persisted_total`
  (spec "Orphans are measurable"). This delta does not identify committed-but-
  undelivered MODEL rows, because both persistence counters increment for them.
- The explicit USER-row terminal-state transition is the section-6 groundwork and
  is intentionally **not** stubbed in section 4 to avoid a throwaway schema shape.
