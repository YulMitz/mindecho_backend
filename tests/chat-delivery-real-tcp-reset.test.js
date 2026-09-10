/**
 * OpenSpec change `improve-inference-availability-reliability`, section 4.
 *
 * REAL TCP-reset delivery-accounting regression (round-7 blocker).
 *
 * The reviewer proved that a genuine `http.createServer` handling a client that
 * RSTs after `res.json()` observes the failure on `res.socket` (ECONNRESET),
 * NOT on the `ServerResponse`, and Node then still emits `res.finish` with
 * `writableFinished === true`. A `finish`-only accounting path therefore
 * mis-counts a dead client as `delivered`.
 *
 * These tests wire the ACTUAL controller `sendSessionMessage` into a real
 * `http.Server`, connect a real TCP client, and `resetAndDestroy()` it. Only
 * the service + metrics + alert layers are mocked. If the controller counts
 * such a reset as `delivered`, these tests fail.
 */
import { vi, describe, test, expect, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import net from 'node:net';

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

// Shared latency-timer end callback, reset per test, so we can assert the
// controller calls endLatencyTimer() EXACTLY once on the real-TCP delivery and
// reset paths (deleting/duplicating the call must fail).
let endLatencyTimer;
beforeEach(() => {
    vi.clearAllMocks();
    endLatencyTimer = vi.fn();
    metricsMock.chatE2eLatencySeconds.startTimer.mockReturnValue(endLatencyTimer);
});

afterEach(() => {
    vi.restoreAllMocks();
});

// A large reply so the OS send buffer cannot swallow it in one shot: the client
// resets before the body is fully flushed to the OS, guaranteeing the socket
// error/close arrives while the flush is still in flight.
const BIG_REPLY = 'x'.repeat(8 * 1024 * 1024);

/**
 * Boot a real http.Server that routes every request through the actual
 * controller. Returns { server, port, completed } where `completed` resolves
 * with the outcome recorded by chatMessagesCompletedTotal.inc for one request.
 */
const bootServer = (replyText) =>
    new Promise((resolve) => {
        serviceMock.sendMessage.mockResolvedValue({
            response: { text: replyText },
            storedMessage: { id: 'm1', timestamp: new Date().toISOString() },
            initialMeta: null,
        });

        let resolveCompleted;
        const completed = new Promise((r) => { resolveCompleted = r; });
        metricsMock.chatMessagesCompletedTotal.inc.mockImplementation((label) => {
            resolveCompleted(label.outcome);
        });

        const server = http.createServer((req, res) => {
            // Minimal Express shim the controller relies on.
            req.user = { userId: 'u1' };
            req.requestId = '00000000-1111-4222-8333-444444444444';
            req.params = { id: 'abc' };
            req.body = { message: 'hi' };
            res.status = (code) => { res.statusCode = code; return res; };
            res.json = (payload) => { res.end(JSON.stringify(payload)); return res; };
            sendSessionMessage(req, res, () => {});
        });
        server.listen(0, '127.0.0.1', () => {
            resolve({ server, port: server.address().port, completed });
        });
    });

describe('sendSessionMessage — REAL TCP reset delivery accounting (section 4, round-7)', () => {
    test('a client that RSTs after the reply starts flushing is NOT counted delivered', async () => {
        const { server, port, completed } = await bootServer(BIG_REPLY);
        try {
            await new Promise((resolveConn, rejectConn) => {
                const client = net.connect(port, '127.0.0.1', () => {
                    client.write(
                        'POST /api/chat/sessions/abc/messages HTTP/1.1\r\n' +
                        'Host: 127.0.0.1\r\n' +
                        'Content-Type: application/json\r\n' +
                        'Content-Length: 11\r\n' +
                        '\r\n' +
                        '{"a":"bcd"}',
                    );
                });
                // Read the first chunk, then hard-reset the connection so the
                // server sees ECONNRESET on the socket before the body flushes.
                client.once('data', () => {
                    client.resetAndDestroy();
                    resolveConn();
                });
                client.once('error', () => resolveConn()); // reset can surface here
                setTimeout(rejectConn, 5000, new Error('timed out waiting for reply chunk'));
            });

            const outcome = await completed;
            expect(outcome).toBe('client_disconnected');
            expect(metricsMock.chatMessagesCompletedTotal.inc).toHaveBeenCalledTimes(1);
            expect(endLatencyTimer).toHaveBeenCalledTimes(1);
            expect(alertMock.discordAlert).not.toHaveBeenCalled();
        } finally {
            await new Promise((r) => server.close(r));
        }
    });

    test('a client that reads the full small reply is counted delivered exactly once', async () => {
        const { server, port, completed } = await bootServer('hello there');
        try {
            await new Promise((resolveConn, rejectConn) => {
                const client = net.connect(port, '127.0.0.1', () => {
                    client.write(
                        'POST /api/chat/sessions/abc/messages HTTP/1.1\r\n' +
                        'Host: 127.0.0.1\r\n' +
                        'Content-Type: application/json\r\n' +
                        'Content-Length: 11\r\n' +
                        '\r\n' +
                        '{"a":"bcd"}',
                    );
                });
                let body = '';
                client.setEncoding('utf8');
                client.on('data', (d) => {
                    body += d;
                    if (body.includes('hello there')) {
                        client.end();
                        resolveConn();
                    }
                });
                setTimeout(rejectConn, 5000, new Error('timed out waiting for full reply'));
            });

            const outcome = await completed;
            expect(outcome).toBe('delivered');
            expect(metricsMock.chatMessagesCompletedTotal.inc).toHaveBeenCalledTimes(1);
            expect(endLatencyTimer).toHaveBeenCalledTimes(1);
        } finally {
            await new Promise((r) => server.close(r));
        }
    });
});
