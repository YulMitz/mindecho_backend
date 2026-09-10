/**
 * Tests for the InferenceProviderError mapping in src/utils/llm.js.
 *
 * Stubs prisma + global.fetch so the unit covers:
 *   - structured FastAPI ProviderError detail → typed error w/ provider fields
 *   - unstructured / non-JSON inference error body → typed error w/ defaults
 *   - fetch-level network failure → typed error w/ category=network
 *   - selector_warning round-trip → discordAlert called at level=warn
 */
import { vi, describe, test, expect, beforeEach } from 'vitest';

// ─── Prisma mock ──────────────────────────────────────────────────────────────
const prismaStubs = vi.hoisted(() => ({
    chatSession: {
        findUnique: vi.fn(),
        update: vi.fn(),
    },
    message: {
        count: vi.fn(),
        create: vi.fn(),
        findMany: vi.fn(),
    },
}));

vi.mock('../../prisma-client/index.js', () => ({
    PrismaClient: vi.fn(() => prismaStubs),
}));

// ─── Discord alert mock ───────────────────────────────────────────────────────
const alertMock = vi.hoisted(() => ({ discordAlert: vi.fn(() => Promise.resolve()) }));
vi.mock('../../src/utils/alert.js', () => ({
    discordAlert: alertMock.discordAlert,
    default: alertMock.discordAlert,
}));

import {
    generateResponse,
    InferenceProviderError,
    InferenceInternalError,
    DEFAULT_INFERENCE_ERROR_MESSAGE,
    hashUserMessage,
} from '../../src/utils/llm.js';

const session = {
    id: 's1',
    sessionId: 'sid-1',
    userId: 'u1',
    chatbotType: 'CBT',
    provider: 'GEMINI',
    updatedAt: new Date(Date.now() - 5 * 60 * 1000),
};

const setSessionFound = () => {
    prismaStubs.chatSession.findUnique.mockResolvedValue(session);
    prismaStubs.message.count.mockResolvedValue(0);
    prismaStubs.message.findMany.mockResolvedValue([]);
    prismaStubs.message.create.mockResolvedValue({ id: 'm1' });
};

beforeEach(() => {
    vi.clearAllMocks();
    alertMock.discordAlert.mockClear();
});

describe('hashUserMessage', () => {
    test('returns null for empty/missing input', () => {
        expect(hashUserMessage('')).toBeNull();
        expect(hashUserMessage(undefined)).toBeNull();
        expect(hashUserMessage(null)).toBeNull();
    });

    test('returns 8-char deterministic hex for same input', () => {
        const a = hashUserMessage('hello world');
        const b = hashUserMessage('hello world');
        expect(a).toEqual(b);
        expect(a).toMatch(/^[0-9a-f]{8}$/);
    });

    test('different inputs produce different hashes', () => {
        expect(hashUserMessage('a')).not.toEqual(hashUserMessage('b'));
    });
});

describe('generateResponse — inference error mapping', () => {
    test('structured ProviderError detail becomes typed InferenceProviderError', async () => {
        setSessionFound();
        global.fetch = vi.fn(() =>
            Promise.resolve({
                ok: false,
                status: 502,
                json: () =>
                    Promise.resolve({
                        detail: {
                            error_type: 'llm_provider_error',
                            provider: 'GEMINI',
                            model: 'gemini-2.0-flash',
                            phase: 'generation',
                            status_code: 503,
                            provider_code: 'unavailable',
                            category: 'server',
                            retryable: true,
                            message: 'upstream 503',
                        },
                    }),
            }),
        );

        await expect(
            generateResponse('sid-1', 'CBT', 'hello there', 'GEMINI'),
        ).rejects.toMatchObject({
            name: 'InferenceProviderError',
            code: 'LLM_PROVIDER_ERROR',
            status: 502,
            provider: 'GEMINI',
            model: 'gemini-2.0-flash',
            phase: 'generation',
            providerStatusCode: 503,
            providerCode: 'unavailable',
            category: 'server',
            retryable: true,
            sessionId: 'sid-1',
            safeMessage: DEFAULT_INFERENCE_ERROR_MESSAGE,
        });

        // Caught error should also carry the user-message hash for correlation.
        try {
            await generateResponse('sid-1', 'CBT', 'hello there', 'GEMINI');
        } catch (err) {
            expect(err.userMessageHash).toMatch(/^[0-9a-f]{8}$/);
        }
    });

    test('unstructured non-OK body → typed 502 INTERNAL error (not provider)', async () => {
        setSessionFound();
        global.fetch = vi.fn(() =>
            Promise.resolve({
                ok: false,
                status: 500,
                json: () => Promise.reject(new Error('not json')),
            }),
        );

        // No structured error_type ⇒ cannot be attributed to a provider.
        let caught;
        try {
            await generateResponse('sid-1', 'CBT', 'hi', 'GEMINI');
        } catch (err) {
            caught = err;
        }
        expect(caught).toBeInstanceOf(InferenceInternalError);
        expect(caught.code).toBe('INFERENCE_INTERNAL_ERROR');
        expect(caught.status).toBe(502);
        expect(caught.sessionId).toBe('sid-1');
        expect(caught.safeMessage).toBe(DEFAULT_INFERENCE_ERROR_MESSAGE);
    });

    test('fetch-level transport failure becomes typed 502 INTERNAL error (not provider)', async () => {
        setSessionFound();
        // ECONNREFUSED / DNS / connection reset: the request never reached an
        // LLM provider, so there is no structured llm_provider_error. It must
        // NOT be classified as a provider error (would pollute provider_error
        // metrics and trip a provider Discord alert) — it is an internal /
        // upstream connectivity fault.
        global.fetch = vi.fn(() => Promise.reject(new Error('ECONNREFUSED')));

        let caught;
        try {
            await generateResponse('sid-1', 'CBT', 'hi', 'GEMINI');
        } catch (err) {
            caught = err;
        }
        expect(caught).toBeInstanceOf(InferenceInternalError);
        expect(caught).not.toBeInstanceOf(InferenceProviderError);
        expect(caught.code).toBe('INFERENCE_INTERNAL_ERROR');
        expect(caught.status).toBe(502);
        expect(caught.provider).toBe('GEMINI');
        expect(caught.sessionId).toBe('sid-1');
        expect(caught.safeMessage).toBe(DEFAULT_INFERENCE_ERROR_MESSAGE);
    });

    test('selector_warning in OK response triggers a Discord warn alert', async () => {
        setSessionFound();
        global.fetch = vi.fn(() =>
            Promise.resolve({
                ok: true,
                json: () =>
                    Promise.resolve({
                        text: 'reply',
                        usage: { input_tokens: 1, output_tokens: 2 },
                        selector_warning: {
                            error_type: 'llm_provider_error',
                            provider: 'GEMINI',
                            model: 'gemini-2.0-flash',
                            phase: 'knowledge_selection',
                            status_code: 429,
                            category: 'rate_limit',
                            retryable: true,
                            // Simulate an inference-side regression where the
                            // sanitizer leaks raw provider text. The Node
                            // alert path MUST ignore this field entirely.
                            message:
                                'Authorization: Bearer sk-live-LEAK-DEADBEEF; user said hunter2',
                        },
                    }),
            }),
        );

        const out = await generateResponse('sid-1', 'CBT', 'hi', 'GEMINI');
        expect(out.text).toBe('reply');
        expect(alertMock.discordAlert).toHaveBeenCalledTimes(1);
        const arg = alertMock.discordAlert.mock.calls[0][0];
        expect(arg.level).toBe('warn');
        expect(arg.context.phase).toBe('knowledge_selection');
        expect(arg.context.category).toBe('rate_limit');
        expect(arg.context.provider).toBe('GEMINI');
        expect(arg.context.sessionId).toBe('sid-1');
        // Stable, category-keyed alert text — not the inference-supplied one.
        expect(arg.message).toBe('LLM knowledge-selection degraded: rate limit');
        // Belt-and-braces: nothing from the (deliberately-poisoned) sw.message
        // may appear anywhere in the alert payload.
        const fullPayload = JSON.stringify(arg);
        for (const needle of [
            'Authorization',
            'Bearer',
            'sk-live',
            'LEAK',
            'DEADBEEF',
            'hunter2',
            'hi', // user message text
        ]) {
            expect(fullPayload).not.toContain(needle);
        }
    });

    test('OK response without selector_warning does not alert', async () => {
        setSessionFound();
        global.fetch = vi.fn(() =>
            Promise.resolve({
                ok: true,
                json: () =>
                    Promise.resolve({
                        text: 'reply',
                        usage: { input_tokens: 1, output_tokens: 2 },
                    }),
            }),
        );

        await generateResponse('sid-1', 'CBT', 'hi', 'GEMINI');
        expect(alertMock.discordAlert).not.toHaveBeenCalled();
    });
});
