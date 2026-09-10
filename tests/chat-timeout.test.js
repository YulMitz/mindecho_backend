/**
 * OpenSpec change `improve-inference-availability-reliability`, section 4,
 * task 4.3. Verifies that a timeout surfaced from the chat service path:
 *   - is classified with outcome `timeout` (via outcomeForError → 504),
 *   - is returned to the client as HTTP 504 with the stable client message
 *     and the correlation id,
 *   - does NOT raise a provider Discord alert (no provider error context) —
 *     a slow inference call is not a provider failure.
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

import { sendSessionMessage, outcomeForError } from '../src/controllers/chatController.js';
import { errorHandler } from '../src/middleware/errorHandler.js';
import { InferenceTimeoutError, DEFAULT_INFERENCE_ERROR_MESSAGE } from '../src/utils/llm.js';

// Shared latency-timer end callback reset per test, so the timeout catch path
// can be asserted to record completion + end the timer exactly once.
let endLatencyTimer;
beforeEach(() => {
    vi.clearAllMocks();
    endLatencyTimer = vi.fn();
    metricsMock.chatE2eLatencySeconds.startTimer.mockReturnValue(endLatencyTimer);
});

afterEach(() => {
    delete process.env.DISCORD_ALERT_WEBHOOK_URL;
    delete process.env.NODE_ENV;
});

const invokeController = async ({ body, requestId }) => {
    const req = createRequest({
        method: 'POST',
        url: '/api/chat/sessions/abc/messages',
        params: { id: 'abc' },
        body,
    });
    req.user = { userId: 'u1' };
    if (requestId) req.requestId = requestId;
    const res = createResponse({ eventEmitter: EventEmitter });
    let nextErr;
    const next = (err) => {
        nextErr = err;
        errorHandler(err, req, res, () => {});
    };

    await new Promise((resolve) => {
        let settled = false;
        res.on('end', () => {
            settled = true;
            resolve();
        });
        Promise.resolve(sendSessionMessage(req, res, next)).then(() => {
            setImmediate(() => {
                if (!settled) resolve();
            });
        });
    });
    return { res, nextErr };
};

describe('outcomeForError — timeout classification (task 4.3)', () => {
    test('a typed InferenceTimeoutError (504) classifies as timeout', () => {
        expect(outcomeForError(new InferenceTimeoutError('x', { timeoutMs: 90000 }))).toBe('timeout');
    });
});

describe('chatController + errorHandler — timeout (task 4.3)', () => {
    test('maps InferenceTimeoutError to HTTP 504 with stable message + correlation id, no provider alert', async () => {
        process.env.NODE_ENV = 'production';
        process.env.DISCORD_ALERT_WEBHOOK_URL = 'https://example.test/wh';
        const rid = '11111111-2222-4333-8444-555555555555';

        serviceMock.sendMessage.mockRejectedValue(
            new InferenceTimeoutError(DEFAULT_INFERENCE_ERROR_MESSAGE, {
                status: 504,
                provider: 'GEMINI',
                phase: 'generation',
                timeoutMs: 90000,
                sessionId: 'abc',
                userMessageHash: 'deadbeef',
                requestId: rid,
            }),
        );

        const { res, nextErr } = await invokeController({ body: { message: 'hi' }, requestId: rid });

        // Forwarded to the central error handler (a 5xx), which renders 504.
        expect(nextErr).toBeInstanceOf(InferenceTimeoutError);
        expect(res.statusCode).toBe(504);
        const data = res._getJSONData();
        expect(data.message).toBe(DEFAULT_INFERENCE_ERROR_MESSAGE);
        expect(data.requestId).toBe(rid);

        // A timeout still fires the generic 5xx alert, but it MUST NOT carry
        // provider error context — that is reserved for typed
        // LLM_PROVIDER_ERROR failures. So no provider/model/category fields.
        expect(alertMock.discordAlert).toHaveBeenCalledTimes(1);
        const ctx = alertMock.discordAlert.mock.calls[0][0].context;
        expect(ctx.errorCode).toBeUndefined();
        expect(ctx.provider).toBeUndefined();
        expect(ctx.category).toBeUndefined();
        // Correlation id is still attached for tracing.
        expect(ctx.requestId).toBe(rid);
        // User message text never leaks into the alert context.
        expect(JSON.stringify(ctx)).not.toContain('hi');

        // The timeout catch path records exactly one completion labelled
        // `timeout` and ends the latency timer exactly once (deleting or
        // duplicating endLatencyTimer() on the catch path must fail this).
        expect(metricsMock.chatMessagesCompletedTotal.inc).toHaveBeenCalledTimes(1);
        expect(metricsMock.chatMessagesCompletedTotal.inc).toHaveBeenCalledWith({ outcome: 'timeout' });
        expect(endLatencyTimer).toHaveBeenCalledTimes(1);
    });
});
