/**
 * OpenSpec change `improve-inference-availability-reliability`, section 4
 * (narrow-fix exception, card t_ae42c649).
 *
 * REAL `http.ServerResponse` delivery-accounting regression.
 *
 * The round-6 async tests in `tests/chat-disconnect.test.js` drive the
 * controller with a purpose-built `EventEmitter` whose `json()` leaves both
 * `finished` and `writableFinished` false. That fake cannot reproduce the exact
 * failure the reviewer proved: a REAL Node `ServerResponse` reports
 * `{ finished: true, writableFinished: false }` the instant `res.end()` is
 * called on a client that has already gone away — and the old accounting logic
 * (`res.finished || res.writableFinished` → delivered) mis-counted that as
 * `delivered`.
 *
 * These tests wire the ACTUAL controller `sendSessionMessage` into a real
 * `http.Server`, so `req`/`res` are genuine Node `IncomingMessage` /
 * `ServerResponse` objects with real `finished` / `writableFinished` /
 * `finish` / `close` semantics. Only the service + metrics layers are mocked.
 */
import { vi, describe, test, expect, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import { Socket } from 'node:net';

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

let endLatencyTimer;
beforeEach(() => {
    vi.clearAllMocks();
    endLatencyTimer = vi.fn();
    metricsMock.chatE2eLatencySeconds.startTimer.mockReturnValue(endLatencyTimer);
});

afterEach(() => {
    vi.restoreAllMocks();
});

/**
 * Build a REAL Node `http.IncomingMessage` / `http.ServerResponse` pair, with a
 * minimal Express-compatible shim for the two helpers the controller calls
 * (`res.status`, `res.json`). The ServerResponse is a genuine Node object, so
 * `res.finished`, `res.writableFinished`, and the `finish` / `error` / `close`
 * events carry real Node semantics — the exact thing the fake-EventEmitter
 * tests in `chat-disconnect.test.js` cannot reproduce.
 *
 * `transport` selects the underlying socket:
 *   - 'stalled': a Socket whose `_write` never completes, so `res.end()` leaves
 *     `writableFinished` FALSE while `res.finished` flips TRUE — the precise
 *     `{finished:true, writableFinished:false}` state the reviewer proved the
 *     old `res.finished || res.writableFinished` logic mis-counted as delivered.
 *   - 'flushing': a Socket that drains normally, so a small body fully flushes
 *     and `finish` fires (a real delivery).
 */
const makeRealReqRes = (transport) => {
    const req = new http.IncomingMessage(null);
    req.method = 'POST';
    req.url = '/api/chat/sessions/abc/messages';
    req.user = { userId: 'u1' };
    req.requestId = '00000000-1111-4222-8333-444444444444';
    req.params = { id: 'abc' };
    req.body = { message: 'hi' };

    const res = new http.ServerResponse(req);
    const sink = new Socket();
    if (transport === 'stalled') {
        // Writes are accepted but never complete → no drain → writableFinished
        // never becomes true. This is a real writable back-pressure stall.
        sink._write = () => {};
        sink._writev = () => {};
    } else {
        // Drains immediately: each write completes synchronously.
        sink._write = (_c, _e, cb) => cb();
        sink._writev = (_c, cb) => cb();
    }
    res.assignSocket(sink);

    // Express helper shims over the REAL ServerResponse writes.
    res.status = (code) => { res.statusCode = code; return res; };
    res.json = (payload) => { res.end(JSON.stringify(payload)); return res; };

    return { req, res, sink };
};

describe('sendSessionMessage — REAL http.ServerResponse delivery accounting (section 4 narrow fix)', () => {
    test('a real ServerResponse in {finished:true, writableFinished:false} whose client then closes is NOT counted delivered', async () => {
        // The provider produced a reply, `res.json()` calls `res.end()`, but the
        // transport is stalled (client back-pressured / half-open), so the body
        // never flushed: a REAL ServerResponse reports finished=true,
        // writableFinished=false. The client then vanishes (`close` before the
        // body ever flushed). The controller MUST settle `client_disconnected`,
        // never `delivered` — this is exactly the mis-count the old logic made.
        serviceMock.sendMessage.mockResolvedValue({
            response: { text: 'hello there' },
            storedMessage: { id: 'm1', timestamp: new Date().toISOString() },
            initialMeta: null,
        });

        const { req, res } = makeRealReqRes('stalled');

        // Sanity: confirm the real ServerResponse actually reaches the
        // {finished:true, writableFinished:false} state after a stalled end(),
        // so this test genuinely exercises the reviewer's scenario.
        const next = vi.fn();
        const promise = sendSessionMessage(req, res, next);

        // Let res.json()/res.end() run, then assert the real flag state and drive
        // the client-gone `close` before any flush completes.
        await Promise.resolve();
        await Promise.resolve();
        expect(res.finished).toBe(true);
        expect(res.writableFinished).toBe(false);
        res.emit('close');

        await promise;

        expect(metricsMock.chatMessagesCompletedTotal.inc).toHaveBeenCalledTimes(1);
        const outcome = metricsMock.chatMessagesCompletedTotal.inc.mock.calls[0][0].outcome;
        expect(outcome).toBe('client_disconnected');
        expect(endLatencyTimer).toHaveBeenCalledTimes(1);
        expect(next).not.toHaveBeenCalled();
        expect(alertMock.discordAlert).not.toHaveBeenCalled();
    });

    test('a real ServerResponse that fully flushes a small reply is counted delivered exactly once', async () => {
        // Happy path on a real ServerResponse whose transport drains: the small
        // body flushes fully, `finish` fires, outcome is `delivered` — proving
        // the writableFinished/finish-based settle still records real deliveries.
        serviceMock.sendMessage.mockResolvedValue({
            response: { text: 'hello there' },
            storedMessage: { id: 'm1', timestamp: new Date().toISOString() },
            initialMeta: null,
        });

        const { req, res } = makeRealReqRes('flushing');

        const next = vi.fn();
        await sendSessionMessage(req, res, next);

        expect(metricsMock.chatMessagesCompletedTotal.inc).toHaveBeenCalledTimes(1);
        expect(metricsMock.chatMessagesCompletedTotal.inc).toHaveBeenCalledWith({ outcome: 'delivered' });
        expect(res.writableFinished).toBe(true);
        expect(endLatencyTimer).toHaveBeenCalledTimes(1);
        expect(next).not.toHaveBeenCalled();
        expect(alertMock.discordAlert).not.toHaveBeenCalled();
    });

    test('a real ServerResponse whose stalled write later errors with EPIPE is counted client_disconnected', async () => {
        // Same stalled-transport state, but the socket surfaces an async EPIPE
        // (the dead-socket write failure) rather than a bare close. Must settle
        // `client_disconnected`, exactly once, never `delivered`.
        serviceMock.sendMessage.mockResolvedValue({
            response: { text: 'hello there' },
            storedMessage: { id: 'm1', timestamp: new Date().toISOString() },
            initialMeta: null,
        });

        const { req, res } = makeRealReqRes('stalled');
        const next = vi.fn();
        const promise = sendSessionMessage(req, res, next);

        await Promise.resolve();
        await Promise.resolve();
        expect(res.writableFinished).toBe(false);
        const epipe = new Error('write EPIPE');
        epipe.code = 'EPIPE';
        res.emit('error', epipe);
        res.emit('close');

        await promise;

        expect(metricsMock.chatMessagesCompletedTotal.inc).toHaveBeenCalledTimes(1);
        expect(metricsMock.chatMessagesCompletedTotal.inc).toHaveBeenCalledWith({ outcome: 'client_disconnected' });
        expect(endLatencyTimer).toHaveBeenCalledTimes(1);
        expect(next).not.toHaveBeenCalled();
        expect(alertMock.discordAlert).not.toHaveBeenCalled();
    });
});
