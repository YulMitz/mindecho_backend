/**
 * Regression tests for provider_code sanitization on the Node boundary.
 *
 * Spec: openspec/changes/catch-errors-from-llm-providers (llm-provider-error-observability).
 * The Python normalizer is the primary gate, but if a malicious / drifted
 * inference response or a directly-constructed InferenceProviderError carries
 * a poisoned provider_code (Authorization headers, bearer tokens, API keys,
 * user-message content, multi-line payloads), the value MUST NOT reach:
 *   1. the typed InferenceProviderError flowing through generateResponse,
 *   2. the selector_warning Discord alert payload built in src/utils/llm.js,
 *   3. the 5xx Discord alert context built in src/middleware/errorHandler.js.
 */
import { vi, describe, test, expect, beforeEach } from 'vitest';

const prismaStubs = vi.hoisted(() => ({
    chatSession: { findUnique: vi.fn(), update: vi.fn() },
    message: { count: vi.fn(), create: vi.fn(), findMany: vi.fn() },
}));

vi.mock('../../prisma-client/index.js', () => ({
    PrismaClient: vi.fn(() => prismaStubs),
}));

const alertMock = vi.hoisted(() => ({ discordAlert: vi.fn(() => Promise.resolve()) }));
vi.mock('../../src/utils/alert.js', () => ({
    discordAlert: alertMock.discordAlert,
    default: alertMock.discordAlert,
}));

import {
    generateResponse,
    InferenceProviderError,
    sanitizeProviderCode,
} from '../../src/utils/llm.js';
import { errorHandler } from '../../src/middleware/errorHandler.js';

const session = {
    id: 's1', sessionId: 'sid-1', userId: 'u1', chatbotType: 'CBT',
    provider: 'GEMINI', updatedAt: new Date(Date.now() - 5 * 60 * 1000),
};

const setSessionFound = () => {
    prismaStubs.chatSession.findUnique.mockResolvedValue(session);
    prismaStubs.message.count.mockResolvedValue(0);
    prismaStubs.message.findMany.mockResolvedValue([]);
    prismaStubs.message.create.mockResolvedValue({ id: 'm1' });
};

const POISONED_PROVIDER_CODES = [
    'sk-live_abcdef0123456789',
    'Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
    'Authorization: Bearer sk-live_abc',
    'x-api-key: abcd1234',
    'user said: SSN 123-45-6789 password=hunter2',
    '{"messages":[{"role":"user","content":"DIARY ENTRY"}]}',
    'rate_limit_error\nAuthorization: Bearer sk-live_abc',
    '  rate limit exceeded for tier free  ',
    'x'.repeat(200),
    '錯誤：使用者輸入包含 Authorization Bearer token',
];

const LEAK_NEEDLES = [
    'sk-live', 'Bearer', 'Authorization',
    'api-key', 'hunter2', 'SSN', 'DIARY',
];

beforeEach(() => {
    vi.clearAllMocks();
    alertMock.discordAlert.mockClear();
});

describe('sanitizeProviderCode (unit)', () => {
    test('preserves safe identifiers', () => {
        for (const ok of [
            'rate_limit_error',
            'INVALID_ARGUMENT',
            'PERMISSION_DENIED',
            'model.not_found',
            'rpc:UNAVAILABLE',
            'error-001',
        ]) {
            expect(sanitizeProviderCode(ok)).toBe(ok);
        }
    });

    test('drops every poisoned payload to null', () => {
        for (const blob of POISONED_PROVIDER_CODES) {
            expect(sanitizeProviderCode(blob)).toBeNull();
        }
    });

    test('drops non-string inputs to null', () => {
        for (const bogus of [null, undefined, 123, true, [], {}, Buffer.from('x')]) {
            expect(sanitizeProviderCode(bogus)).toBeNull();
        }
    });
});

describe('generateResponse — poisoned provider_code never reaches typed error or alert', () => {
    test.each(POISONED_PROVIDER_CODES)(
        'structured ProviderError with poisoned provider_code=%j → providerCode=null',
        async (poison) => {
            setSessionFound();
            global.fetch = vi.fn(() =>
                Promise.resolve({
                    ok: false,
                    status: 502,
                    json: () => Promise.resolve({
                        detail: {
                            error_type: 'llm_provider_error',
                            provider: 'GEMINI',
                            model: 'gemini-2.0-flash',
                            phase: 'generation',
                            status_code: 503,
                            provider_code: poison,
                            category: 'server',
                            retryable: true,
                            message: 'Provider returned a server error.',
                        },
                    }),
                }),
            );

            let caught;
            try {
                await generateResponse('sid-1', 'CBT', 'hi', 'GEMINI');
            } catch (err) { caught = err; }
            expect(caught).toBeInstanceOf(InferenceProviderError);
            expect(caught.providerCode).toBeNull();
            const dump = JSON.stringify({
                providerCode: caught.providerCode,
                category: caught.category,
                provider: caught.provider,
            });
            for (const n of LEAK_NEEDLES) expect(dump).not.toContain(n);
        },
    );

    test.each(POISONED_PROVIDER_CODES)(
        'selector_warning with poisoned provider_code=%j never appears in Discord alert payload',
        async (poison) => {
            setSessionFound();
            global.fetch = vi.fn(() =>
                Promise.resolve({
                    ok: true,
                    json: () => Promise.resolve({
                        text: 'reply',
                        usage: { input_tokens: 1, output_tokens: 2 },
                        selector_warning: {
                            error_type: 'llm_provider_error',
                            provider: 'GEMINI',
                            model: 'gemini-2.0-flash',
                            phase: 'knowledge_selection',
                            status_code: 429,
                            provider_code: poison,
                            category: 'rate_limit',
                            retryable: true,
                            message: 'sanitized text',
                        },
                    }),
                }),
            );

            const out = await generateResponse('sid-1', 'CBT', 'hi', 'GEMINI');
            expect(out.text).toBe('reply');
            expect(alertMock.discordAlert).toHaveBeenCalledTimes(1);
            const arg = alertMock.discordAlert.mock.calls[0][0];
            expect(arg.context.providerCode).toBeNull();
            const fullPayload = JSON.stringify(arg);
            for (const n of LEAK_NEEDLES) expect(fullPayload).not.toContain(n);
        },
    );

    test('safe provider_code is preserved end-to-end through selector_warning', async () => {
        setSessionFound();
        global.fetch = vi.fn(() =>
            Promise.resolve({
                ok: true,
                json: () => Promise.resolve({
                    text: 'reply',
                    selector_warning: {
                        error_type: 'llm_provider_error',
                        provider: 'GEMINI', model: 'm',
                        phase: 'knowledge_selection',
                        status_code: 429,
                        provider_code: 'rate_limit_error',
                        category: 'rate_limit',
                        retryable: true,
                    },
                }),
            }),
        );
        await generateResponse('sid-1', 'CBT', 'hi', 'GEMINI');
        const arg = alertMock.discordAlert.mock.calls[0][0];
        expect(arg.context.providerCode).toBe('rate_limit_error');
    });
});

describe('errorHandler — poisoned providerCode on InferenceProviderError never reaches Discord context', () => {
    const buildReqRes = () => {
        const req = { method: 'POST', originalUrl: '/api/chat', ip: '127.0.0.1', user: { userId: 'u1' } };
        const res = {
            headersSent: false,
            statusCode: null,
            body: null,
            status(code) { this.statusCode = code; return this; },
            json(payload) { this.body = payload; return this; },
        };
        return { req, res };
    };

    test.each(POISONED_PROVIDER_CODES)(
        'errorHandler drops poisoned providerCode=%j from alert context',
        (poison) => {
            const err = new InferenceProviderError('boom', {
                provider: 'GEMINI',
                model: 'm',
                phase: 'generation',
                category: 'server',
                providerStatusCode: 503,
                providerCode: poison,
                retryable: true,
                sessionId: 'sid-1',
                userMessageHash: 'deadbeef',
            });
            const { req, res } = buildReqRes();
            errorHandler(err, req, res, () => {});

            expect(alertMock.discordAlert).toHaveBeenCalledTimes(1);
            const arg = alertMock.discordAlert.mock.calls[0][0];
            expect(arg.context.providerCode).toBeNull();
            const fullPayload = JSON.stringify(arg.context);
            for (const n of LEAK_NEEDLES) expect(fullPayload).not.toContain(n);
        },
    );

    test('errorHandler preserves safe providerCode', () => {
        const err = new InferenceProviderError('boom', {
            provider: 'GEMINI', model: 'm', phase: 'generation',
            category: 'server', providerStatusCode: 503,
            providerCode: 'INVALID_ARGUMENT', retryable: false,
        });
        const { req, res } = buildReqRes();
        errorHandler(err, req, res, () => {});
        const arg = alertMock.discordAlert.mock.calls[0][0];
        expect(arg.context.providerCode).toBe('INVALID_ARGUMENT');
    });
});
