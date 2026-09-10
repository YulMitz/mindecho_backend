/**
 * OpenSpec change `improve-inference-availability-reliability`, section 4,
 * tasks 4.4/4.5. End-to-end client-disconnect propagation on the
 * client → Express → inference path.
 *
 * Scenario reproduced: the client disconnects at ~60s while the provider would
 * finish at ~70s (< the 90s backend timeout). The controller must:
 *   - observe the disconnect and abort downstream work,
 *   - record exactly one `client_disconnected` completion,
 *   - NOT persist a delivered MODEL reply (service bails before storeResponse),
 *   - NOT forward to the error handler (no dead-socket write / spurious alert).
 *
 * The service layer is mocked so we drive the disconnect signal deterministically
 * without a real provider or timers.
 */
import { vi, describe, test, expect, beforeEach, afterEach } from 'vitest';
import { createRequest, createResponse } from 'node-mocks-http';
import { EventEmitter } from 'node:events';

const serviceMock = vi.hoisted(() => ({
    sendMessage: vi.fn(),
    isValidChatbotType: vi.fn(() => true),
    normalizeProvider: vi.fn(() => 'GEMINI'),
    createSession: vi.fn(),
    listSessions: vi.fn(),
    deleteSession: vi.fn(),
    getMessages: vi.fn(),
}));
vi.mock('../src/services/chatService.js', () => serviceMock);

const alertMock = vi.hoisted(() => ({ discordAlert: vi.fn(() => Promise.resolve()) }));
vi.mock('../src/utils/alert.js', () => ({
    discordAlert: alertMock.discordAlert,
    default: alertMock.discordAlert,
}));

const metricsMock = vi.hoisted(() => ({
    chatMessagesSubmittedTotal: { inc: vi.fn() },
    chatMessagesCompletedTotal: { inc: vi.fn() },
    chatE2eLatencySeconds: { startTimer: vi.fn(() => vi.fn()) },
}));
vi.mock('../src/middleware/metrics.js', () => metricsMock);

import { sendSessionMessage } from '../src/controllers/chatController.js';
import { ClientDisconnectedError } from '../src/utils/llm.js';

// A single latency-timer end callback shared per test, so we can assert the
// controller calls `endLatencyTimer()` EXACTLY once on every exit path (latency
// exactly-once regression: deleting or duplicating endLatencyTimer() must fail).
let endLatencyTimer;
beforeEach(() => {
    vi.clearAllMocks();
    endLatencyTimer = vi.fn();
    metricsMock.chatE2eLatencySeconds.startTimer.mockReturnValue(endLatencyTimer);
});

afterEach(() => {
    vi.restoreAllMocks();
});

const makeReqRes = () => {
    const req = createRequest({
        method: 'POST',
        url: '/api/chat/sessions/abc/messages',
        params: { id: 'abc' },
        body: { message: 'hi' },
    });
    req.user = { userId: 'u1' };
    req.requestId = '99999999-8888-4777-8666-555555555555';
    const res = createResponse({ eventEmitter: EventEmitter });
    return { req, res };
};

describe('sendSessionMessage — client disconnect propagation (task 4.4/4.5)', () => {
    test('a client disconnect at 60s (< 90s budget) records client_disconnected, no MODEL persist, no error forward', async () => {
        const { req, res } = makeReqRes();

        // Service observes the caller signal and throws ClientDisconnectedError
        // once the client goes away — mirroring the real chatService/generateResponse
        // path where the abort cancels the in-flight fetch before storeResponse.
        serviceMock.sendMessage.mockImplementation((_id, _uid, _msg, _rid, options) => {
            return new Promise((_resolve, reject) => {
                const signal = options?.clientSignal;
                const bail = () =>
                    reject(new ClientDisconnectedError('gone', { requestId: req.requestId }));
                if (signal?.aborted) return bail();
                signal?.addEventListener('abort', bail);
            });
        });

        const next = vi.fn();
        const promise = sendSessionMessage(req, res, next);

        // Simulate the client dropping the connection mid-flight (the provider
        // would still be working). node-mocks-http emits 'close' on the response.
        res.emit('close');

        await promise;

        // Exactly one completed increment, labelled client_disconnected.
        expect(metricsMock.chatMessagesCompletedTotal.inc).toHaveBeenCalledTimes(1);
        expect(metricsMock.chatMessagesCompletedTotal.inc).toHaveBeenCalledWith({
            outcome: 'client_disconnected',
        });
        // Latency timer ended exactly once on this catch/error exit (deleting or
        // duplicating endLatencyTimer() on the catch path must fail this).
        expect(endLatencyTimer).toHaveBeenCalledTimes(1);
        // No forward to the centralized error handler → no dead-socket write,
        // no spurious provider/5xx alert.
        expect(next).not.toHaveBeenCalled();
        expect(alertMock.discordAlert).not.toHaveBeenCalled();
    });

    test('a normal completion still records delivered exactly once', async () => {
        const { req, res } = makeReqRes();
        serviceMock.sendMessage.mockResolvedValue({
            response: { text: 'hello there' },
            storedMessage: { id: 'm1', timestamp: new Date().toISOString() },
            initialMeta: null,
        });
        const next = vi.fn();
        await sendSessionMessage(req, res, next);

        expect(metricsMock.chatMessagesCompletedTotal.inc).toHaveBeenCalledTimes(1);
        expect(metricsMock.chatMessagesCompletedTotal.inc).toHaveBeenCalledWith({ outcome: 'delivered' });
        expect(endLatencyTimer).toHaveBeenCalledTimes(1);
        expect(next).not.toHaveBeenCalled();
        expect(res.statusCode).toBe(200);
    });

    test('a synchronous ERR_HTTP_HEADERS_SENT after a successful reply counts as internal_error, not client_disconnected (round-7)', async () => {
        const { req, res } = makeReqRes();
        serviceMock.sendMessage.mockResolvedValue({
            response: { text: 'hello there' },
            storedMessage: { id: 'm1', timestamp: new Date().toISOString() },
            initialMeta: null,
        });

        // ERR_HTTP_HEADERS_SENT means the server attempted an illegal header
        // mutation after headers were already sent — a server-side fault, NOT a
        // client disconnect. It must be classified internal_error.
        const headersSent = new Error('Cannot set headers after they are sent to the client');
        headersSent.code = 'ERR_HTTP_HEADERS_SENT';
        vi.spyOn(res, 'json').mockImplementation(() => {
            throw headersSent;
        });

        const next = vi.fn();
        await sendSessionMessage(req, res, next);

        expect(metricsMock.chatMessagesCompletedTotal.inc).toHaveBeenCalledTimes(1);
        expect(metricsMock.chatMessagesCompletedTotal.inc).toHaveBeenCalledWith({ outcome: 'internal_error' });
        expect(endLatencyTimer).toHaveBeenCalledTimes(1);
        expect(next).not.toHaveBeenCalled();
        expect(alertMock.discordAlert).not.toHaveBeenCalled();
    });

    test('a 404 (session missing) whose write throws does NOT double-complete or emit a second 400 (round 5)', async () => {
        const { req, res } = makeReqRes();
        // Session missing → chatService.sendMessage resolves falsy.
        serviceMock.sendMessage.mockResolvedValue(null);

        // The 404 response write throws (e.g. the client already closed). The
        // controller must swallow it: exactly ONE completion (internal_error),
        // one latency end, and NO fall-through to the outer catch that would
        // record a second completion and write a spurious 400.
        const writeError = new Error('write EPIPE (client gone)');
        writeError.code = 'EPIPE';
        vi.spyOn(res, 'json').mockImplementation(() => {
            throw writeError;
        });

        const next = vi.fn();
        await sendSessionMessage(req, res, next);

        expect(metricsMock.chatMessagesCompletedTotal.inc).toHaveBeenCalledTimes(1);
        expect(metricsMock.chatMessagesCompletedTotal.inc).toHaveBeenCalledWith({ outcome: 'internal_error' });
        expect(endLatencyTimer).toHaveBeenCalledTimes(1);
        // res.json was attempted exactly once (the 404), never a second 400.
        expect(res.json).toHaveBeenCalledTimes(1);
        expect(endLatencyTimer).toHaveBeenCalledTimes(1);
        expect(next).not.toHaveBeenCalled();
        expect(alertMock.discordAlert).not.toHaveBeenCalled();
    });

    test('a dead-socket write failure (EPIPE) AFTER a successful reply counts exactly once as client_disconnected, not delivered (round 5)', async () => {
        const { req, res } = makeReqRes();
        serviceMock.sendMessage.mockResolvedValue({
            response: { text: 'hello there' },
            storedMessage: { id: 'm1', timestamp: new Date().toISOString() },
            initialMeta: null,
        });

        // The service produced a reply, but writing the 200 response throws with
        // a dead-socket errno — the client closed the connection between the
        // successful provider round-trip and the response write. The reply never
        // reached anyone, so it must NOT be counted as `delivered`; it is a
        // `client_disconnected`. The controller must still record exactly one
        // completion and must NOT fall through to the catch block (double count).
        const writeError = new Error('write EPIPE (client gone)');
        writeError.code = 'EPIPE';
        vi.spyOn(res, 'json').mockImplementation(() => {
            throw writeError;
        });

        const next = vi.fn();
        await sendSessionMessage(req, res, next);

        expect(metricsMock.chatMessagesCompletedTotal.inc).toHaveBeenCalledTimes(1);
        expect(metricsMock.chatMessagesCompletedTotal.inc).toHaveBeenCalledWith({ outcome: 'client_disconnected' });
        expect(endLatencyTimer).toHaveBeenCalledTimes(1);
        expect(next).not.toHaveBeenCalled();
        expect(alertMock.discordAlert).not.toHaveBeenCalled();
    });

    test('a genuine response-serialization failure (no socket errno) AFTER a successful reply counts exactly once as internal_error, not delivered (round 5)', async () => {
        const { req, res } = makeReqRes();
        serviceMock.sendMessage.mockResolvedValue({
            response: { text: 'hello there' },
            storedMessage: { id: 'm1', timestamp: new Date().toISOString() },
            initialMeta: null,
        });

        // A server-side serialization bug (not a dead socket): the reply could
        // not be encoded/sent. It is NOT a delivery and NOT a client disconnect
        // — account it as internal_error, exactly once, without falling through
        // to the catch block.
        const serializeError = new Error('Converting circular structure to JSON');
        vi.spyOn(res, 'json').mockImplementation(() => {
            throw serializeError;
        });

        const next = vi.fn();
        await sendSessionMessage(req, res, next);

        expect(metricsMock.chatMessagesCompletedTotal.inc).toHaveBeenCalledTimes(1);
        expect(metricsMock.chatMessagesCompletedTotal.inc).toHaveBeenCalledWith({ outcome: 'internal_error' });
        expect(endLatencyTimer).toHaveBeenCalledTimes(1);
        expect(next).not.toHaveBeenCalled();
        expect(alertMock.discordAlert).not.toHaveBeenCalled();
    });

    test('a synchronous response-write throw removes the delivery lifecycle listeners (no leak onto a keep-alive socket)', async () => {
        const { req, res } = makeReqRes();
        serviceMock.sendMessage.mockResolvedValue({
            response: { text: 'hello there' },
            storedMessage: { id: 'm1', timestamp: new Date().toISOString() },
            initialMeta: null,
        });

        // A synchronous throw from res.json() (circular serialization or
        // ERR_HTTP_HEADERS_SENT) returns before any finish/error/close fires.
        // The controller records the terminal outcome from the thrown error and
        // must detach the delivery listeners it installed on `res` — otherwise
        // one finish/error closure set leaks per failed request onto a
        // keep-alive socket.
        const serializeError = new Error('Converting circular structure to JSON');
        vi.spyOn(res, 'json').mockImplementation(() => {
            throw serializeError;
        });

        const next = vi.fn();
        await sendSessionMessage(req, res, next);

        // settleDeliveryOutcome installs 'finish' and 'error' delivery listeners;
        // after the synchronous-throw cancel path they must be gone.
        expect(res.listenerCount('finish')).toBe(0);
        expect(res.listenerCount('error')).toBe(0);
        expect(metricsMock.chatMessagesCompletedTotal.inc).toHaveBeenCalledWith({ outcome: 'internal_error' });
        expect(endLatencyTimer).toHaveBeenCalledTimes(1);
    });

    // ─── round-6 exception fix: ASYNC socket write failure accounting ─────────
    //
    // The round-5 fix only covered a SYNCHRONOUS throw from `res.json()`. On a
    // real dead/half-open socket, `res.json()` returns synchronously (the body
    // is queued on the writable stream) and the failure surfaces LATER as an
    // asynchronous `error` (EPIPE/ECONNRESET) and/or a premature `close` before
    // `finish`. The controller must NOT record `delivered` just because
    // `res.json()` returned — it must settle from the response lifecycle and
    // account such a reply as `client_disconnected`, exactly once.
    //
    // We use a purpose-built EventEmitter response whose `json()` returns
    // synchronously WITHOUT finishing the stream, then emit the async failure on
    // the next tick — modelling the real controller/HTTP behaviour the mocked
    // node-mocks-http response cannot (it finishes synchronously).
    const makeAsyncRes = () => {
        const res = new EventEmitter();
        res.statusCode = null;
        res.headersSent = false;
        res.writableFinished = false;
        res.finished = false;
        res.status = (code) => { res.statusCode = code; return res; };
        res.json = (payload) => { res.body = payload; return res; };
        return res;
    };

    test('a 200 reply whose socket fails ASYNCHRONOUSLY with EPIPE after json() returns counts exactly once as client_disconnected, not delivered (round-6 exception fix)', async () => {
        const req = createRequest({
            method: 'POST',
            url: '/api/chat/sessions/abc/messages',
            params: { id: 'abc' },
            body: { message: 'hi' },
        });
        req.user = { userId: 'u1' };
        req.requestId = '11111111-2222-4333-8444-555555555555';
        const res = makeAsyncRes();

        serviceMock.sendMessage.mockResolvedValue({
            response: { text: 'hello there' },
            storedMessage: { id: 'm1', timestamp: new Date().toISOString() },
            initialMeta: null,
        });

        const next = vi.fn();
        const promise = sendSessionMessage(req, res, next);

        // json() has returned synchronously; the socket now dies asynchronously.
        // This is the exact scenario the reviewer proved was mis-accounted as
        // delivered. Emit on the next tick, before any `finish`.
        await Promise.resolve();
        const epipe = new Error('write EPIPE');
        epipe.code = 'EPIPE';
        res.emit('error', epipe);
        res.emit('close');

        await promise;

        // The reply never reached the client → exactly one client_disconnected,
        // NOT delivered.
        expect(metricsMock.chatMessagesCompletedTotal.inc).toHaveBeenCalledTimes(1);
        expect(metricsMock.chatMessagesCompletedTotal.inc).toHaveBeenCalledWith({ outcome: 'client_disconnected' });
        expect(endLatencyTimer).toHaveBeenCalledTimes(1);
        expect(next).not.toHaveBeenCalled();
        expect(alertMock.discordAlert).not.toHaveBeenCalled();
    });

    test('a 200 reply whose socket CLOSES before finishing (no error event) counts exactly once as client_disconnected (round-6 exception fix)', async () => {
        const req = createRequest({
            method: 'POST',
            url: '/api/chat/sessions/abc/messages',
            params: { id: 'abc' },
            body: { message: 'hi' },
        });
        req.user = { userId: 'u1' };
        req.requestId = '22222222-3333-4444-8555-666666666666';
        const res = makeAsyncRes();

        serviceMock.sendMessage.mockResolvedValue({
            response: { text: 'hello there' },
            storedMessage: { id: 'm1', timestamp: new Date().toISOString() },
            initialMeta: null,
        });

        const next = vi.fn();
        const promise = sendSessionMessage(req, res, next);

        // Client vanished: the response is destroyed (`close`) before it ever
        // `finish`ed flushing. Not a delivery.
        await Promise.resolve();
        res.emit('close');

        await promise;

        expect(metricsMock.chatMessagesCompletedTotal.inc).toHaveBeenCalledTimes(1);
        expect(metricsMock.chatMessagesCompletedTotal.inc).toHaveBeenCalledWith({ outcome: 'client_disconnected' });
        expect(endLatencyTimer).toHaveBeenCalledTimes(1);
        expect(next).not.toHaveBeenCalled();
        expect(alertMock.discordAlert).not.toHaveBeenCalled();
    });

    test('a 200 reply that FINISHES flushing before any error counts exactly once as delivered (round-6 exception fix)', async () => {
        const req = createRequest({
            method: 'POST',
            url: '/api/chat/sessions/abc/messages',
            params: { id: 'abc' },
            body: { message: 'hi' },
        });
        req.user = { userId: 'u1' };
        req.requestId = '33333333-4444-4555-8666-777777777777';
        const res = makeAsyncRes();

        serviceMock.sendMessage.mockResolvedValue({
            response: { text: 'hello there' },
            storedMessage: { id: 'm1', timestamp: new Date().toISOString() },
            initialMeta: null,
        });

        const next = vi.fn();
        const promise = sendSessionMessage(req, res, next);

        // The body flushed fully: emit `finish`, then the normal post-finish
        // `close`. The late close must NOT flip the already-delivered outcome.
        await Promise.resolve();
        res.writableFinished = true;
        res.finished = true;
        res.emit('finish');
        res.emit('close');

        await promise;

        expect(metricsMock.chatMessagesCompletedTotal.inc).toHaveBeenCalledTimes(1);
        expect(metricsMock.chatMessagesCompletedTotal.inc).toHaveBeenCalledWith({ outcome: 'delivered' });
        expect(endLatencyTimer).toHaveBeenCalledTimes(1);
        expect(next).not.toHaveBeenCalled();
        expect(alertMock.discordAlert).not.toHaveBeenCalled();
    });
});
