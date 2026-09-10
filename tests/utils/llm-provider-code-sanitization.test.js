/**
 * Regression tests for provider_code sanitization on the Node boundary.
 *
 * Spec: openspec/changes/catch-errors-from-llm-providers (llm-provider-error-observability).
 * The Python normalizer is the primary gate; sanitizeProviderCode is a
 * defense-in-depth Option-B STRUCTURAL filter (shape/length + known-secret
 * prefix deny-list), NOT a semantic secret detector. A poisoned / drifted
 * inference response carrying a provider_code that is non-identifier-shaped
 * (Authorization headers, bearer tokens, API keys, multi-line payloads,
 * user-message JSON) OR that begins with a KNOWN credential prefix MUST NOT
 * reach:
 *   1. the typed InferenceProviderError flowing through generateResponse,
 *   2. the selector_warning Discord alert payload built in src/utils/llm.js,
 *   3. the 5xx Discord alert context built in src/middleware/errorHandler.js.
 * ACCEPTED RESIDUAL (Option B): an unknown-prefix ≤40-char identifier-shaped
 * token (e.g. `hunter2`, `DIARY_ENTRY`) passes through verbatim — the filter
 * judges shape/known-prefix, not semantics. See
 * docs/provider-alert-context-sanitization.md.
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

// Accepted contract (OpenSpec option B): `provider_code` is DELIBERATELY an
// open, provider-defined identifier space — NOT a closed allowlist like
// provider/model/category. sanitizeProviderCode is a STRUCTURAL safety filter
// (identifier shape + length + a deny-list of KNOWN secret/credential prefixes),
// NOT a closed vocabulary and NOT a semantic secret detector: it preserves
// arbitrary *safe-character* identifiers and drops only values that are
// non-identifier-shaped (whitespace/newline/punctuation/over-length) OR begin
// with an enumerated known-secret prefix. So there is intentionally NO
// "safe-character providerCode poison drops to null" case here — that would
// contradict the accepted contract.
//
// ACCEPTED RESIDUAL RISK (documented, not a gap): a ≤40-char identifier-shaped
// token whose prefix is NOT in the deny-list — e.g. a short credential/user
// fragment like `hunter2` or `DIARY_ENTRY` — CAN pass through verbatim. The
// filter cannot judge the *semantics* of an identifier-shaped string, only its
// shape and known prefixes. The POISONED_PROVIDER_CODES below are all dropped
// because each carries whitespace, punctuation, over-length, or a known-secret
// prefix — NOT because the filter proves the absence of secrets. See
// docs/provider-alert-context-sanitization.md ("Residual risk (accepted)").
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

    // Explicit, honest characterization of the accepted residual: an
    // identifier-shaped token with an unknown (non-deny-listed) prefix passes
    // through even if a human would consider it secret/user content. This test
    // documents the contract's real boundary rather than overclaiming a
    // guarantee the filter does not provide.
    test('ACCEPTED RESIDUAL: an unknown-prefix identifier-shaped token is NOT dropped (option B open-identifier contract)', () => {
        for (const passesThrough of [
            'hunter2',                         // a short password-shaped token
            'DIARY_ENTRY',                     // user-content-shaped identifier
            'PROVIDER_CODE_LEAK_user_secret',  // ≤40 chars, safe charset, unknown prefix
        ]) {
            // These survive precisely because they are identifier-shaped and do
            // not begin with a deny-listed prefix. Contract-accurate, not a bug.
            expect(sanitizeProviderCode(passesThrough)).toBe(passesThrough);
        }
    });

    test('drops known-secret-prefixed or non-identifier-shaped values to null', () => {
        for (const blob of POISONED_PROVIDER_CODES) {
            expect(sanitizeProviderCode(blob)).toBeNull();
        }
    });

    test('drops non-string inputs to null', () => {
        for (const bogus of [null, undefined, 123, true, [], {}, Buffer.from('x')]) {
            expect(sanitizeProviderCode(bogus)).toBeNull();
        }
    });

    // Whitespace boundary (finding 2): the documented contract is "trim
    // leading/trailing whitespace first, then reject any INTERNAL whitespace".
    // These assertions pin that exact behaviour so the docs and code cannot
    // drift apart again.
    test('trims leading/trailing whitespace but rejects internal whitespace', () => {
        // Leading/trailing whitespace is canonicalized away → the inner
        // identifier is accepted.
        expect(sanitizeProviderCode('  rate_limit_error  ')).toBe('rate_limit_error');
        expect(sanitizeProviderCode('\trate_limit_error\n')).toBe('rate_limit_error');
        // Internal whitespace is NOT allowed (charset excludes it) → null.
        expect(sanitizeProviderCode('rate limit error')).toBeNull();
        expect(sanitizeProviderCode('rate_limit\nerror')).toBeNull();
        // Whitespace-only input trims to empty → null.
        expect(sanitizeProviderCode('   ')).toBeNull();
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

// ─── round 5: provider / model / category sanitization (beyond providerCode) ──
//
// The round-4 reviewer proved that only `provider_code` was sanitized while
// `provider`, `model`, and `category` were copied verbatim from the external
// inference response into the typed error and onward into the Discord alert
// context/payload — so a poisoned inference response could leak
// attacker/user-controlled values (auth headers, tokens, prompt text) via those
// three fields. These regressions poison all three and prove sanitized output
// end-to-end (generateResponse → errorHandler → alert payload).
describe('provider/model/category sanitization — full path (round 5)', () => {
    const POISON = 'user_secret Authorization: Bearer sk-live-DEADBEEF DIARY';
    const NEEDLES = ['user_secret', 'Authorization', 'Bearer', 'sk-live', 'DIARY'];

    test('poisoned provider/model/category on a structured ProviderError are stripped from the typed error', async () => {
        setSessionFound();
        global.fetch = vi.fn(() =>
            Promise.resolve({
                ok: false,
                status: 502,
                json: () => Promise.resolve({
                    detail: {
                        error_type: 'llm_provider_error',
                        provider: `PROVIDER_LEAK_${POISON}`,
                        model: `MODEL_LEAK_${POISON}`,
                        category: `CATEGORY_LEAK_${POISON}`,
                        phase: 'generation',
                        status_code: 503,
                        provider_code: 'server_error',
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
        // provider/model contain whitespace + secrets → dropped to null.
        expect(caught.provider).toBeNull();
        expect(caught.model).toBeNull();
        // category is not in the closed vocabulary → collapses to 'unknown'.
        expect(caught.category).toBe('unknown');
        const dump = JSON.stringify({
            provider: caught.provider, model: caught.model, category: caught.category,
        });
        for (const n of NEEDLES) expect(dump).not.toContain(n);
    });

    test('poisoned provider/model/category never appear in the Discord alert context (errorHandler)', () => {
        const err = new InferenceProviderError('boom', {
            provider: `PROVIDER_LEAK_${POISON}`,
            model: `MODEL_LEAK_${POISON}`,
            category: `CATEGORY_LEAK_${POISON}`,
            phase: 'generation',
            providerStatusCode: 503,
            providerCode: 'server_error',
            retryable: true,
            sessionId: 'sid-1',
            userMessageHash: 'deadbeef',
        });
        const req = { method: 'POST', originalUrl: '/api/chat', ip: '127.0.0.1', user: { userId: 'u1' } };
        const res = {
            headersSent: false, statusCode: null, body: null,
            status(code) { this.statusCode = code; return this; },
            json(payload) { this.body = payload; return this; },
        };
        errorHandler(err, req, res, () => {});

        expect(alertMock.discordAlert).toHaveBeenCalledTimes(1);
        const arg = alertMock.discordAlert.mock.calls[0][0];
        expect(arg.context.provider).toBeNull();
        expect(arg.context.model).toBeNull();
        expect(arg.context.category).toBe('unknown');
        const fullContext = JSON.stringify(arg.context);
        for (const n of NEEDLES) expect(fullContext).not.toContain(n);
    });

    test('safe provider/model/category are preserved', () => {
        const err = new InferenceProviderError('boom', {
            provider: 'GEMINI', model: 'gemini-2.0-flash', category: 'rate_limit',
            phase: 'generation', providerStatusCode: 429, providerCode: 'rate_limit_error',
            retryable: true,
        });
        const req = { method: 'POST', originalUrl: '/api/chat', ip: '127.0.0.1', user: { userId: 'u1' } };
        const res = {
            headersSent: false, statusCode: null, body: null,
            status(code) { this.statusCode = code; return this; },
            json(payload) { this.body = payload; return this; },
        };
        errorHandler(err, req, res, () => {});
        const arg = alertMock.discordAlert.mock.calls[0][0];
        expect(arg.context.provider).toBe('GEMINI');
        expect(arg.context.model).toBe('gemini-2.0-flash');
        expect(arg.context.category).toBe('rate_limit');
    });
});

// ─── round-6 exception fix: SAFE-CHARACTER poison on provider/model/category ──
//
// The round-5 reviewer proved the previous `sanitizeStructuredLabel` was only a
// character/length allowlist, so any attacker-controlled ASCII identifier with
// NO unsafe characters (e.g. `PROVIDER_LEAK_user_secret`, `MODEL_LEAK_user_secret`)
// still flowed verbatim into the typed error and the Discord alert. And the OK
// `selector_warning` path did not sanitize provider/model/category at all. These
// regressions poison all three with safe-character-only values on BOTH paths and
// prove the closed allowlists drop/collapse them.
describe('provider/model/category — safe-character poison, closed allowlist (round-6 exception fix)', () => {
    // Deliberately all-"safe" characters (no whitespace/colons/etc), so the old
    // regex allowlist would have passed them straight through.
    const SAFE_POISON_PROVIDER = 'PROVIDER_LEAK_user_secret';
    const SAFE_POISON_MODEL = 'MODEL_LEAK_user_secret';
    const SAFE_POISON_CATEGORY = 'CATEGORY_LEAK_user_secret';
    const NEEDLES = ['PROVIDER_LEAK', 'MODEL_LEAK', 'CATEGORY_LEAK', 'user_secret'];

    test('error path: safe-character poison on a structured ProviderError is dropped from the typed error', async () => {
        setSessionFound();
        global.fetch = vi.fn(() =>
            Promise.resolve({
                ok: false,
                status: 502,
                json: () => Promise.resolve({
                    detail: {
                        error_type: 'llm_provider_error',
                        provider: SAFE_POISON_PROVIDER,
                        model: SAFE_POISON_MODEL,
                        category: SAFE_POISON_CATEGORY,
                        phase: 'generation',
                        status_code: 503,
                        provider_code: 'server_error',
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
        expect(caught.provider).toBeNull();     // not in KNOWN_PROVIDERS
        expect(caught.model).toBeNull();        // not in KNOWN_MODELS
        expect(caught.category).toBe('unknown'); // not in closed vocabulary
        const dump = JSON.stringify({
            provider: caught.provider, model: caught.model, category: caught.category,
        });
        for (const n of NEEDLES) expect(dump).not.toContain(n);
    });

    test('error path: safe-character poison never reaches the Discord alert context (errorHandler)', () => {
        const err = new InferenceProviderError('boom', {
            provider: SAFE_POISON_PROVIDER,
            model: SAFE_POISON_MODEL,
            category: SAFE_POISON_CATEGORY,
            phase: 'generation',
            providerStatusCode: 503,
            providerCode: 'server_error',
            retryable: true,
            sessionId: 'sid-1',
            userMessageHash: 'deadbeef',
        });
        const req = { method: 'POST', originalUrl: '/api/chat', ip: '127.0.0.1', user: { userId: 'u1' } };
        const res = {
            headersSent: false, statusCode: null, body: null,
            status(code) { this.statusCode = code; return this; },
            json(payload) { this.body = payload; return this; },
        };
        errorHandler(err, req, res, () => {});

        expect(alertMock.discordAlert).toHaveBeenCalledTimes(1);
        const arg = alertMock.discordAlert.mock.calls[0][0];
        expect(arg.context.provider).toBeNull();
        expect(arg.context.model).toBeNull();
        expect(arg.context.category).toBe('unknown');
        const fullContext = JSON.stringify(arg.context);
        for (const n of NEEDLES) expect(fullContext).not.toContain(n);
    });

    test('selector_warning path: safe-character poison on provider/model/category never reaches the Discord alert payload', async () => {
        setSessionFound();
        global.fetch = vi.fn(() =>
            Promise.resolve({
                ok: true,
                json: () => Promise.resolve({
                    text: 'reply',
                    usage: { input_tokens: 1, output_tokens: 2 },
                    selector_warning: {
                        error_type: 'llm_provider_error',
                        provider: SAFE_POISON_PROVIDER,
                        model: SAFE_POISON_MODEL,
                        category: SAFE_POISON_CATEGORY,
                        phase: 'knowledge_selection',
                        status_code: 429,
                        provider_code: 'rate_limit_error',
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
        expect(arg.context.provider).toBeNull();
        expect(arg.context.model).toBeNull();
        expect(arg.context.category).toBe('unknown');
        const fullPayload = JSON.stringify(arg);
        for (const n of NEEDLES) expect(fullPayload).not.toContain(n);
    });

    test('selector_warning path: legitimate provider/model/category are preserved', async () => {
        setSessionFound();
        global.fetch = vi.fn(() =>
            Promise.resolve({
                ok: true,
                json: () => Promise.resolve({
                    text: 'reply',
                    selector_warning: {
                        error_type: 'llm_provider_error',
                        provider: 'GEMINI',
                        model: 'gemini-2.0-flash',
                        category: 'rate_limit',
                        phase: 'knowledge_selection',
                        status_code: 429,
                        provider_code: 'rate_limit_error',
                        retryable: true,
                    },
                }),
            }),
        );
        await generateResponse('sid-1', 'CBT', 'hi', 'GEMINI');
        const arg = alertMock.discordAlert.mock.calls[0][0];
        expect(arg.context.provider).toBe('GEMINI');
        expect(arg.context.model).toBe('gemini-2.0-flash');
        expect(arg.context.category).toBe('rate_limit');
    });
});
