/**
 * Verifies that an LLM/inference provider failure surfaced from the chat
 * service path:
 *   - reaches the centralized Express errorHandler (not swallowed as 400),
 *   - triggers discordAlert() with whitelisted provider context,
 *   - surfaces the safe default client message to the API caller.
 */
import { vi, describe, test, expect, beforeEach, afterEach } from 'vitest';
import { createRequest, createResponse } from 'node-mocks-http';
import { EventEmitter } from 'node:events';

// Mock the chat service so we can throw a typed InferenceProviderError on
// demand without invoking real prisma / inference / providers.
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

// Mock discordAlert so we never hit the network and can assert calls.
const alertMock = vi.hoisted(() => ({ discordAlert: vi.fn(() => Promise.resolve()) }));
vi.mock('../src/utils/alert.js', () => ({
    discordAlert: alertMock.discordAlert,
    default: alertMock.discordAlert,
}));

import { sendSessionMessage } from '../src/controllers/chatController.js';
import { errorHandler } from '../src/middleware/errorHandler.js';
import { InferenceProviderError, DEFAULT_INFERENCE_ERROR_MESSAGE } from '../src/utils/llm.js';

beforeEach(() => {
    vi.clearAllMocks();
});

afterEach(() => {
    delete process.env.DISCORD_ALERT_WEBHOOK_URL;
});

const invokeController = async ({ body }) => {
    const req = createRequest({
        method: 'POST',
        url: '/api/chat/sessions/abc/messages',
        params: { id: 'abc' },
        body,
    });
    req.user = { userId: 'u1' };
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
            // Give errorHandler a tick to flush response if it ran via next().
            setImmediate(() => {
                if (!settled) resolve();
            });
        });
    });
    return { res, nextErr };
};

describe('chatController + errorHandler — provider failures', () => {
    test('forwards typed InferenceProviderError to errorHandler → 502 + Discord alert', async () => {
        process.env.NODE_ENV = 'production';
        process.env.DISCORD_ALERT_WEBHOOK_URL = 'https://example.test/wh';

        serviceMock.sendMessage.mockRejectedValue(
            new InferenceProviderError(DEFAULT_INFERENCE_ERROR_MESSAGE, {
                status: 502,
                provider: 'GEMINI',
                model: 'gemini-2.0-flash',
                phase: 'generation',
                providerStatusCode: 503,
                category: 'server',
                retryable: true,
                sessionId: 'abc',
                userMessageHash: 'deadbeef',
            }),
        );

        const { res, nextErr } = await invokeController({ body: { message: 'hi' } });

        expect(nextErr).toBeInstanceOf(InferenceProviderError);
        expect(res.statusCode).toBe(502);
        const data = res._getJSONData();
        expect(data.message).toBe(DEFAULT_INFERENCE_ERROR_MESSAGE);

        expect(alertMock.discordAlert).toHaveBeenCalledTimes(1);
        const arg = alertMock.discordAlert.mock.calls[0][0];
        expect(arg.level).toBe('error');
        expect(arg.context.errorCode).toBe('LLM_PROVIDER_ERROR');
        expect(arg.context.provider).toBe('GEMINI');
        expect(arg.context.phase).toBe('generation');
        expect(arg.context.providerStatusCode).toBe(503);
        expect(arg.context.userMessageHash).toBe('deadbeef');
        expect(arg.context.sessionId).toBe('abc');
        const dump = JSON.stringify(arg.context);
        expect(dump).not.toContain('hi'); // user message text never leaks
        expect(dump.toLowerCase()).not.toContain('api_key');
        expect(dump.toLowerCase()).not.toContain('authorization');
    });

    test('returns 400 (no Discord alert) for plain validation error: missing message', async () => {
        process.env.NODE_ENV = 'production';
        process.env.DISCORD_ALERT_WEBHOOK_URL = 'https://example.test/wh';

        const { res } = await invokeController({ body: {} });
        expect(res.statusCode).toBe(400);
        expect(alertMock.discordAlert).not.toHaveBeenCalled();
    });

    test('returns 404 (no Discord alert) when service reports session not found', async () => {
        process.env.NODE_ENV = 'production';
        process.env.DISCORD_ALERT_WEBHOOK_URL = 'https://example.test/wh';
        serviceMock.sendMessage.mockResolvedValue(null);

        const { res } = await invokeController({ body: { message: 'hi' } });
        expect(res.statusCode).toBe(404);
        expect(alertMock.discordAlert).not.toHaveBeenCalled();
    });
});
