import {
    createSession,
    listSessions,
    deleteSession,
    getMessages,
    sendMessage,
    normalizeProvider,
    isValidChatbotType,
} from '../services/chatService.js';
import {
    chatMessagesSubmittedTotal,
    chatMessagesCompletedTotal,
    chatE2eLatencySeconds,
} from '../middleware/metrics.js';

/**
 * Map a thrown error to exactly one terminal outcome from the closed set.
 * Section 4 adds typed timeout and client-disconnect outcomes. The existing
 * 503 classification remains; admission rejection is not implemented here.
 */
export const outcomeForError = (error) => {
    const status = error?.status || error?.statusCode;
    // A client disconnect is a distinct terminal outcome, keyed on the typed
    // error's code (status 499 "client closed request") — never a timeout or a
    // provider fault (section 4.4/4.5).
    if (error?.code === 'CLIENT_DISCONNECTED') return 'client_disconnected';
    if (status === 504) return 'timeout';
    if (status === 503) return 'overloaded';
    // Only a *typed* provider error is a provider_error outcome. A bare 5xx
    // (a DB failure, a programming bug, any un-typed internal fault) must NOT
    // be attributed to the provider — that pollutes provider_error and breaks
    // the closed-outcome semantics. Untyped 5xx → internal_error.
    if (error?.code === 'LLM_PROVIDER_ERROR') {
        return 'provider_error';
    }
    return 'internal_error';
};

/**
 * Attach the request correlation id to a direct 4xx/404 error body so every
 * error the client sees can be tied back to server logs/metrics (spec:
 * "Correlation id is returned to the client"). The centralized errorHandler
 * already does this for forwarded errors; these are the controller's own
 * short-circuit responses that never reach it.
 */
const withRequestId = (req, body) =>
    req?.requestId ? { ...body, requestId: req.requestId } : body;

/**
 * True when a response-write failure means the client socket is gone (the
 * reply could not be delivered) rather than a server-side serialization bug.
 * Covers the common dead-socket errno/codes plus Node's destroyed-stream error.
 * A response write that fails for one of these reasons after a successful
 * provider round-trip must be accounted as `client_disconnected`, NOT
 * `delivered` — the reply never reached anyone.
 *
 * NOTE: `ERR_HTTP_HEADERS_SENT` is deliberately NOT here. That code means the
 * server attempted an illegal header mutation after headers were already sent
 * — a server-side programming fault, not a client disconnect. It is classified
 * as `internal_error` (see `isServerWriteFault`), never `client_disconnected`.
 */
const SOCKET_WRITE_FAILURE_CODES = new Set([
    'EPIPE', 'ECONNRESET', 'ECONNABORTED', 'ERR_STREAM_DESTROYED',
    'ERR_STREAM_WRITE_AFTER_END', 'ERR_STREAM_ALREADY_FINISHED',
]);
const isSocketWriteFailure = (err) =>
    !!err && SOCKET_WRITE_FAILURE_CODES.has(err.code);

/**
 * Resolve the terminal delivery outcome for a 200 reply from the response's
 * finish/close/error lifecycle rather than from the synchronous return of
 * `res.json()`.
 *
 * Why (round-6 blocker): `res.json()` returning synchronously only means the
 * body was handed to the writable stream, NOT that it was flushed. On a
 * dead/half-open socket the write fails LATER via an asynchronous `error`
 * (EPIPE/ECONNRESET) and/or a premature `close` (the response is destroyed
 * before `finish`). Recording `delivered` the instant `json()` returns leaves a
 * phantom delivery for a reply nobody received.
 *
 * Two correctness rules learned from probing a real Node `http.ServerResponse`
 * (Node 20/Express 5):
 *
 *   1. Listeners are installed BEFORE the write, so a synchronous
 *      finish/error/close cannot slip through the gap between `res.json()` and
 *      listener registration.
 *   2. We NEVER consult the deprecated `res.finished`. `res.finished` turns
 *      `true` the instant `end()` is *called* — even on a half-open socket
 *      whose body never left the process (a real `ServerResponse` reports
 *      `{finished:true, writableFinished:false}` right after `res.end()` on a
 *      client that has already RST). Only `res.writableFinished` (true solely
 *      after the final flush to the OS) or the `finish` event is treated as
 *      proof the body left this process.
 *
 * We settle exactly once on the first authoritative lifecycle signal:
 *   - `finish`                       → the body was fully flushed to the OS → `delivered`
 *   - `error` with a socket errno    → the socket died mid-write → `client_disconnected`
 *   - `error` without a socket errno → a server-side write/serialize fault → `internal_error`
 *   - `close` before `writableFinished` → the client vanished before we flushed → `client_disconnected`
 *
 * Semantics of `delivered`: the response body was handed to the OS/TCP stack,
 * NOT a guarantee the client application read it. The Node `ServerResponse`
 * lifecycle cannot prove client receipt (that would require an application-level
 * ACK); `delivered` here means "flushed, not lost on our side". A client that
 * RSTs after the kernel accepted the bytes is still counted `delivered` — an
 * accepted limitation, not a mis-count.
 *
 * A response that already flushed synchronously (e.g. node-mocks-http, or a
 * fast real flush of a small body) resolves `delivered` via `settleIfFlushed`.
 * Non-EventEmitter `res` objects passed by some unit callers degrade to
 * `delivered`.
 *
 * Returns `{ promise, settleIfFlushed }`. Call `settleIfFlushed()` right after
 * the synchronous `res.json()` returns to catch responses that fully flushed
 * inside `json()` without emitting an async `finish` on the next tick.
 */
const settleDeliveryOutcome = (res) => {
    // Degrade gracefully for plain-object res mocks with no emitter API.
    if (typeof res?.on !== 'function' || typeof res?.removeListener !== 'function') {
        return { promise: Promise.resolve('delivered'), settleIfFlushed: () => {} };
    }
    let settled = false;
    // Round-7 blocker: a real TCP reset surfaces on `res.socket` as an
    // ECONNRESET error, NOT on the `ServerResponse`. Node then still emits
    // `res.finish` with `writableFinished === true` (the local `end()`
    // completed against a dead connection), so a `finish`-only listener
    // mis-counts the reset as `delivered`. We latch the transport failure the
    // instant the socket errors/aborts so a subsequent `finish` cannot flip the
    // outcome back to delivered.
    let transportFailed = false;
    let resolveOutcome;
    const promise = new Promise((resolve) => { resolveOutcome = resolve; });

    const socket = res.socket && typeof res.socket.on === 'function' ? res.socket : null;

    const finish = (outcome) => {
        if (settled) return;
        settled = true;
        res.removeListener('finish', onFinish);
        res.removeListener('error', onError);
        res.removeListener('close', onClose);
        if (socket) {
            socket.removeListener('error', onSocketFailure);
            socket.removeListener('close', onSocketClose);
        }
        resolveOutcome(outcome);
    };
    const onFinish = () => {
        // The body flushed to the OS. But if the transport already died (socket
        // ECONNRESET/abort observed before this finish), the reply never reached
        // the client — a real TCP reset produces exactly this ordering.
        if (transportFailed || res.socket?.destroyed || res.socket?.errored) {
            finish('client_disconnected');
        } else {
            finish('delivered');
        }
    };
    const onError = (err) =>
        finish(isSocketWriteFailure(err) ? 'client_disconnected' : 'internal_error');
    const onClose = () => {
        // A close before the body fully flushed to the OS means the client is
        // gone and the reply was not delivered. We check `writableFinished`
        // ONLY — never the deprecated `finished`, which is true merely because
        // `end()` was called. A close after a clean flush is normal teardown
        // and is ignored (finish already settled `delivered`).
        if (transportFailed || !res.writableFinished) finish('client_disconnected');
    };
    // Socket-level failure: the connection died under the response. Record it
    // so `onFinish` cannot later declare `delivered`, and settle now if a
    // finish/close has not already resolved us.
    const onSocketFailure = () => {
        transportFailed = true;
        finish('client_disconnected');
    };
    const onSocketClose = (hadError) => {
        // Socket closed before the body flushed, or closed with a transport
        // error → the reply did not reach the client.
        if (hadError || transportFailed || !res.writableFinished) {
            transportFailed = true;
            finish('client_disconnected');
        }
    };

    res.on('finish', onFinish);
    res.on('error', onError);
    res.on('close', onClose);
    if (socket) {
        socket.on('error', onSocketFailure);
        socket.on('close', onSocketClose);
    }
    const settleIfFlushed = () => {
        // Called right after the synchronous write returns. Some in-memory/test
        // responses (and a fast real flush of a small body) complete inside
        // `json()` WITHOUT emitting an async `finish`; settle those now. Again,
        // only `writableFinished` counts as proof of flush AND the transport
        // must not have already failed.
        if (res.writableFinished && !transportFailed && !res.socket?.errored) {
            finish('delivered');
        }
    };
    // Detach every response/socket delivery listener without settling to a
    // delivery outcome. Called when the synchronous `res.json()` throws: the
    // controller has already recorded the terminal outcome from the thrown
    // error, so the pending finish/error/close closures must not linger on a
    // keep-alive socket (leaking one closure set per failed request). Resolves
    // the promise to `cancelled` so any awaiter unblocks.
    const cancel = () => {
        if (settled) return;
        settled = true;
        res.removeListener('finish', onFinish);
        res.removeListener('error', onError);
        res.removeListener('close', onClose);
        if (socket) {
            socket.removeListener('error', onSocketFailure);
            socket.removeListener('close', onSocketClose);
        }
        resolveOutcome('cancelled');
    };
    return { promise, settleIfFlushed, cancel };
};

/*
    Create a new chat session.
    Body: { chatbotType, title?, provider? }
    chatbotType: 'MBT' | 'CBT' | 'MBCT' | 'DBT' | 'INITIAL'
    INITIAL is used when a user opens the chat interface for the first time (初談).
*/
export const createChatSession = async (req, res) => {
    try {
        const { chatbotType, title, provider } = req.body;
        const userId = req.user?.userId;

        if (!userId) {
            return res.status(400).json(withRequestId(req, { message: 'Missing userId.' }));
        }

        if (!isValidChatbotType(chatbotType)) {
            return res.status(400).json(withRequestId(req, { message: 'Invalid chatbotType. Use MBT, CBT, MBCT, DBT, or INITIAL.' }));
        }

        const llmProvider = normalizeProvider(provider);
        if (!llmProvider) {
            return res.status(400).json(withRequestId(req, { message: 'Invalid provider. Use "gemini" or "anthropic".' }));
        }

        const session = await createSession(userId, chatbotType, title, llmProvider);

        res.status(201).json({
            session: {
                id: session.id,
                title: session.title,
                chatbotType: session.chatbotType,
                provider: session.provider.toLowerCase(),
                createdAt: session.createdAt,
            },
        });
    } catch (error) {
        console.error('createChatSession error:', error);
        res.status(400).json(withRequestId(req, { message: error.message }));
    }
};

/*
    List active sessions for the authenticated user.
*/
export const listChatSessions = async (req, res) => {
    try {
        const userId = req.user?.userId;
        if (!userId) {
            return res.status(400).json(withRequestId(req, { message: 'Missing userId.' }));
        }

        const limit = Number(req.query.limit) || 20;
        const offset = Number(req.query.offset) || 0;

        const sessions = await listSessions(userId, limit, offset);

        res.status(200).json({
            sessions: sessions.map((session) => ({
                id: session.id,
                title: session.title,
                chatbotType: session.chatbotType,
                provider: session.provider.toLowerCase(),
                createdAt: session.createdAt,
            })),
        });
    } catch (error) {
        res.status(400).json(withRequestId(req, { message: error.message }));
    }
};

/*
    Send a message to a session and receive an AI reply.
    Body: { message }
*/
export const sendSessionMessage = async (req, res, next) => {
    const { message } = req.body;
    const userId = req.user?.userId;

    if (!userId) {
        return res.status(400).json(withRequestId(req, { message: 'Missing userId.' }));
    }

    if (!message) {
        return res.status(400).json(withRequestId(req, { message: 'Missing message.' }));
    }

    // Submission is now "accepted" (validation passed). Count exactly once
    // here and guarantee exactly one completed increment on every exit path
    // below (spec: "Submitted and completed counts reconcile"). The
    // `idempotent` label stays "false": this slice has no duplicate protection.
    const idempotent = 'false';
    chatMessagesSubmittedTotal.inc({ idempotent });
    const endLatencyTimer = chatE2eLatencySeconds.startTimer();
    let outcome = 'internal_error';

    // Observe a client→Express disconnect and propagate it downstream so the
    // in-flight inference generation is cancelled and no orphan MODEL reply is
    // persisted for a request nobody is waiting on (section 4.4/4.5; spec
    // "Outcome is recorded even when the client is gone"). We drive a single
    // AbortController from the request/response 'close' + 'aborted' events and
    // thread its signal into the service layer. `res.on('close')` fires on both
    // normal completion and premature disconnect, so we only treat it as a
    // disconnect when the response has NOT finished (`res.writableEnded`).
    const clientAbort = new AbortController();
    const onClientGone = () => {
        if (res.writableEnded || res.finished) return; // normal completion
        if (!clientAbort.signal.aborted) clientAbort.abort();
    };
    // Guard: `req`/`res` are EventEmitters in real Express and node-mocks-http,
    // but some unit callers pass plain objects. Only wire listeners when the
    // emitter API is present so disconnect observation degrades gracefully.
    const reqIsEmitter = typeof req?.on === 'function' && typeof req?.removeListener === 'function';
    const resIsEmitter = typeof res?.on === 'function' && typeof res?.removeListener === 'function';
    if (reqIsEmitter) req.on('aborted', onClientGone);
    if (resIsEmitter) res.on('close', onClientGone);
    const cleanupDisconnectListeners = () => {
        if (reqIsEmitter) req.removeListener('aborted', onClientGone);
        if (resIsEmitter) res.removeListener('close', onClientGone);
    };

    try {
        const result = await sendMessage(
            req.params.id,
            userId,
            message,
            req.requestId,
            { clientSignal: clientAbort.signal },
        );

        if (!result) {
            // Session not found: the submission is accounted, but no pipeline
            // work happened. Treat as internal_error for reconciliation (a
            // 404 is not a provider/timeout/overload condition).
            //
            // Exactly-once (round 5): attempt the 404 write INSIDE a guard so a
            // write failure (dead socket / EPIPE) cannot fall through to the
            // outer catch, which would record a SECOND completion and write a
            // spurious 400. The outcome is `internal_error` regardless of
            // whether the 404 body reaches the client; record it exactly once
            // AFTER the write attempt.
            outcome = 'internal_error';
            try {
                res.status(404).json(withRequestId(req, { message: 'Session not found.' }));
            } catch (writeError) {
                console.error('sendSessionMessage: 404 response write failed (client gone?):', writeError);
            }
            chatMessagesCompletedTotal.inc({ outcome });
            endLatencyTimer();
            cleanupDisconnectListeners();
            return;
        }

        const responseBody = {
            reply: result.response.text,
            messageId: result.storedMessage?.id || null,
            timestamp: result.storedMessage?.timestamp || new Date().toISOString(),
        };

        if (result.initialMeta) {
            responseBody.initialMode = result.initialMeta;
        }

        // Exactly-once + honest delivery accounting. Install the response
        // lifecycle listeners BEFORE writing, then attempt the 200 write, then
        // settle the terminal outcome from the RESPONSE LIFECYCLE — never from
        // the synchronous return of `res.json()` nor the deprecated
        // `res.finished` flag. A synchronous return only means the body was
        // queued on the stream; a dead/half-open socket surfaces the failure
        // LATER as an async `error` (EPIPE/ECONNRESET) or a premature `close`.
        // Installing the listeners first closes the race where a synchronous
        // finish/close could fire before we started listening.
        // `settleDeliveryOutcome` resolves exactly once on the first
        // authoritative finish/error/close signal so we never record a phantom
        // `delivered` for a reply that never flushed.
        const { promise: deliveryPromise, settleIfFlushed, cancel: cancelDelivery } = settleDeliveryOutcome(res);
        try {
            res.status(200).json(responseBody);
        } catch (writeError) {
            // Synchronous throw before any finish/error/close fired: detach the
            // delivery listeners so they don't linger on a keep-alive socket.
            cancelDelivery();
            if (isSocketWriteFailure(writeError)) {
                // Synchronous dead-socket write: the socket died between the
                // successful provider round-trip and the response write. Not a
                // delivery, not a provider/backend fault — a client disconnect.
                outcome = 'client_disconnected';
                console.error('sendSessionMessage: reply generated but response write failed on a dead socket:', writeError);
            } else {
                // Genuine server-side serialization/response bug: the provider
                // work succeeded but we could not encode/send the reply. Account
                // as internal_error, not delivered.
                outcome = 'internal_error';
                console.error('sendSessionMessage: reply generated but response serialization failed:', writeError);
            }
            chatMessagesCompletedTotal.inc({ outcome });
            endLatencyTimer();
            cleanupDisconnectListeners();
            return;
        }

        // No synchronous throw: settle any response that already fully flushed
        // inside `json()` (small bodies / in-memory test responses), otherwise
        // wait for the response to actually finish flushing (or a later socket
        // error/close to prove it did not).
        settleIfFlushed();
        outcome = await deliveryPromise;
        if (outcome === 'client_disconnected') {
            console.error('sendSessionMessage: reply generated but response did not reach the client (late socket error/close)');
        } else if (outcome === 'internal_error') {
            console.error('sendSessionMessage: reply generated but response stream errored server-side after write');
        }
        chatMessagesCompletedTotal.inc({ outcome });
        endLatencyTimer();
        cleanupDisconnectListeners();
        return;
    } catch (error) {
        outcome = outcomeForError(error);
        chatMessagesCompletedTotal.inc({ outcome });
        endLatencyTimer();
        cleanupDisconnectListeners();

        // Client is gone: record exactly one `client_disconnected` completion
        // (done above) and stop. There is no one to send a response to, no
        // provider alert to raise (this is not a backend fault). A late disconnect
        // may leave a committed MODEL row (task 4.5 remains deferred). Do NOT
        // forward to the error handler — that would attempt to write to a dead
        // socket and could dispatch a spurious 5xx alert.
        if (error?.code === 'CLIENT_DISCONNECTED') {
            return;
        }

        console.error('sendSessionMessage error:', error);

        // Typed inference/provider failures (status >= 500): forward to the
        // centralized Express error handler so it can dispatch a Discord
        // alert with the structured provider context. Returning 400 here
        // would silently bypass that path.
        const status = error?.status || error?.statusCode;
        if (error?.code === 'LLM_PROVIDER_ERROR' || (typeof status === 'number' && status >= 500)) {
            return next ? next(error) : res.status(502).json(withRequestId(req, {
                message: error?.safeMessage || 'The AI provider is temporarily unavailable. Please try again shortly.',
            }));
        }

        // Preserve existing 4xx behavior for validation/not-found errors and
        // the explicit 429 rate-limit signal from upstream services.
        const statusCode = status === 429 ? 429 : 400;
        return res.status(statusCode).json(withRequestId(req, { message: error.message }));
    }
};

/*
    Get paginated message history for a session.
    Query: ?limit&before
*/
export const getSessionMessages = async (req, res) => {
    try {
        const userId = req.user?.userId;
        if (!userId) {
            return res.status(400).json(withRequestId(req, { message: 'Missing userId.' }));
        }

        const limit = Number(req.query.limit) || 50;
        const before = req.query.before;

        const messages = await getMessages(req.params.id, userId, limit, before);

        if (!messages) {
            return res.status(404).json(withRequestId(req, { message: 'Session not found.' }));
        }

        res.status(200).json({
            messages: messages.map((message) => ({
                id: message.id,
                content: message.content,
                isFromUser: message.messageType === 'USER',
                chatbotType: message.chatbotType,
                timestamp: message.timestamp,
            })),
        });
    } catch (error) {
        res.status(400).json(withRequestId(req, { message: error.message }));
    }
};

/*
    Soft-delete a session.
*/
export const deleteChatSession = async (req, res) => {
    try {
        const userId = req.user?.userId;
        if (!userId) {
            return res.status(400).json(withRequestId(req, { message: 'Missing userId.' }));
        }

        const session = await deleteSession(req.params.id, userId);

        if (!session) {
            return res.status(404).json(withRequestId(req, { message: 'Session not found.' }));
        }

        res.status(200).json({ message: 'Session deleted successfully.' });
    } catch (error) {
        res.status(400).json(withRequestId(req, { message: error.message }));
    }
};

export default {
    createChatSession,
    listChatSessions,
    sendSessionMessage,
    getSessionMessages,
    deleteChatSession,
};
