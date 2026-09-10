import { vi, describe, test, expect, beforeEach, afterEach } from 'vitest';

// OpenSpec change `improve-inference-availability-reliability`, section 4.
// Covers the Node side of the timeout/abort contract:
//   4.1 INFERENCE_REQUEST_TIMEOUT_MS parsing (unset/non-numeric/zero/negative)
//   4.2 AbortController on the inference fetch → typed 504 timeout error
//   4.5 no MODEL reply persisted for a timed-out (aborted) submission

// ─── Prisma mock (mirrors tests/utils/llm.test.js) ───────────────────────────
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

vi.stubGlobal('fetch', vi.fn(() =>
    Promise.resolve({ ok: true, json: () => Promise.resolve({ text: 'reply', usage: {} }) })
));

import {
    generateResponse,
    storeResponse,
    resolveInferenceRequestTimeoutMs,
    DEFAULT_INFERENCE_REQUEST_TIMEOUT_MS,
    InferenceTimeoutError,
    ClientDisconnectedError,
} from '../../src/utils/llm.js';

const session = {
    id: 's1',
    sessionId: 'sid-1',
    userId: 'u1',
    chatbotType: 'CBT',
    provider: 'GEMINI',
    updatedAt: new Date(Date.now() - 5 * 60 * 1000),
};

beforeEach(() => {
    vi.clearAllMocks();
    prismaStubs.chatSession.findUnique.mockResolvedValue(session);
    prismaStubs.message.count.mockResolvedValue(0);
    prismaStubs.message.findMany.mockResolvedValue([]);
    prismaStubs.message.create.mockResolvedValue({ id: 'm1' });
});

// ─── 4.1 env parsing ─────────────────────────────────────────────────────────
describe('resolveInferenceRequestTimeoutMs — env parsing safety (task 4.1)', () => {
    test('unset → default 90000 (warns: unset is defaulted, not silent)', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        expect(resolveInferenceRequestTimeoutMs(undefined)).toBe(DEFAULT_INFERENCE_REQUEST_TIMEOUT_MS);
        expect(DEFAULT_INFERENCE_REQUEST_TIMEOUT_MS).toBe(90000);
        expect(warn).toHaveBeenCalledOnce();
        expect(warn.mock.calls[0][0]).toMatch(/unset/i);
        warn.mockRestore();
    });
    test('null → default 90000 (warns exactly once, unset branch)', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        expect(resolveInferenceRequestTimeoutMs(null)).toBe(DEFAULT_INFERENCE_REQUEST_TIMEOUT_MS);
        expect(resolveInferenceRequestTimeoutMs(null)).toBe(90000);
        // Two calls above → two warnings; assert the per-call cardinality is
        // exactly one by isolating a single call.
        warn.mockClear();
        expect(resolveInferenceRequestTimeoutMs(null)).toBe(90000);
        expect(warn).toHaveBeenCalledOnce();
        expect(warn.mock.calls[0][0]).toMatch(/unset/i);
        warn.mockRestore();
    });
    test('empty string → default (warns)', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        expect(resolveInferenceRequestTimeoutMs('')).toBe(90000);
        expect(warn).toHaveBeenCalledOnce();
        warn.mockRestore();
    });
    test('valid positive integer string → that value', () => {
        expect(resolveInferenceRequestTimeoutMs('30000')).toBe(30000);
    });
    test('non-numeric → default (warns, does not disable)', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        expect(resolveInferenceRequestTimeoutMs('foo')).toBe(90000);
        expect(warn).toHaveBeenCalledOnce();
        warn.mockRestore();
    });
    test('zero → default (would disable the timeout)', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        expect(resolveInferenceRequestTimeoutMs('0')).toBe(90000);
        expect(warn).toHaveBeenCalledOnce();
        warn.mockRestore();
    });
    test('negative → default', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        expect(resolveInferenceRequestTimeoutMs('-1')).toBe(90000);
        expect(warn).toHaveBeenCalledOnce();
        warn.mockRestore();
    });
    test('float string → default (non-integer)', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        expect(resolveInferenceRequestTimeoutMs('2.5')).toBe(90000);
        warn.mockRestore();
    });
});

// ─── 4.2 AbortController → typed 504 timeout error ──────────────────────────
describe('generateResponse timeout/abort (task 4.2)', () => {
    test('passes an AbortController signal to the inference fetch', async () => {
        global.fetch = vi.fn(() =>
            Promise.resolve({ ok: true, json: () => Promise.resolve({ text: 'r', usage: {} }) })
        );
        await generateResponse('sid-1', 'CBT', 'Hello', 'GEMINI');
        const [, options] = global.fetch.mock.calls[0];
        expect(options.signal).toBeInstanceOf(AbortSignal);
    });

    test('an aborted fetch is mapped to a typed 504 timeout error with the correlation id', async () => {
        const rid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
        // Simulate fetch rejecting because the AbortController fired: the
        // controller's signal is marked aborted, then fetch rejects.
        global.fetch = vi.fn((_url, options) => {
            // Mimic a genuine abort: flip the signal then reject like undici.
            const err = new Error('The operation was aborted');
            err.name = 'AbortError';
            // Force the signal into an aborted state so generateResponse's
            // `signal.aborted` branch is taken.
            Object.defineProperty(options.signal, 'aborted', { value: true, configurable: true });
            return Promise.reject(err);
        });

        await expect(
            generateResponse('sid-1', 'CBT', 'Hello', 'GEMINI', rid)
        ).rejects.toMatchObject({
            code: 'INFERENCE_TIMEOUT',
            status: 504,
            outcome: 'timeout',
            requestId: rid,
        });
    });

    test('InferenceTimeoutError is not a provider error (distinct code/outcome)', () => {
        const err = new InferenceTimeoutError('x', { timeoutMs: 90000 });
        expect(err.code).toBe('INFERENCE_TIMEOUT');
        expect(err.code).not.toBe('LLM_PROVIDER_ERROR');
        expect(err.status).toBe(504);
        expect(err.outcome).toBe('timeout');
        expect(err.timeoutMs).toBe(90000);
    });

    test('a genuine transport failure (not aborted) stays a 502 internal error', async () => {
        global.fetch = vi.fn(() => Promise.reject(new Error('ECONNREFUSED')));
        await expect(
            generateResponse('sid-1', 'CBT', 'Hello', 'GEMINI')
        ).rejects.toMatchObject({ code: 'INFERENCE_INTERNAL_ERROR', status: 502 });
    });
});

// ─── 4.2b timeout stays armed through the body parse (stalled response.json) ──
describe('generateResponse timeout bounds body consumption (task 4.2)', () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });
    afterEach(() => {
        vi.useRealTimers();
    });

    test('fetch resolves headers promptly but response.json() stalls past the budget → typed 504 timeout', async () => {
        const rid = 'ffffffff-1111-4222-8333-444444444444';

        // fetch resolves headers immediately; response.json() only settles when
        // the fetch signal aborts (mimics a provider that flushed headers then
        // stalled mid-body). If the timer were cleared after headers, this would
        // never abort and would resolve successfully — the regression we guard.
        // The module-level budget is the default 90000ms (resolved at import),
        // so we advance fake timers past that.
        global.fetch = vi.fn((_url, options) => {
            const signal = options.signal;
            return Promise.resolve({
                ok: true,
                json: () =>
                    new Promise((_resolve, reject) => {
                        if (signal.aborted) {
                            const e = new Error('aborted');
                            e.name = 'AbortError';
                            return reject(e);
                        }
                        signal.addEventListener('abort', () => {
                            const e = new Error('aborted');
                            e.name = 'AbortError';
                            reject(e);
                        });
                    }),
            });
        });

        const promise = generateResponse('sid-1', 'CBT', 'Hello', 'GEMINI', rid);
        const assertion = expect(promise).rejects.toMatchObject({
            code: 'INFERENCE_TIMEOUT',
            status: 504,
            outcome: 'timeout',
            requestId: rid,
        });
        // Advance past the default 90s budget: the timer must still be armed and
        // abort the stalled body read (not merely the headers fetch).
        await vi.advanceTimersByTimeAsync(90001);
        await assertion;
    });

    test('NON-OK response flushes headers promptly but error body stalls past the budget → typed 504 timeout, not a swallowed 502 (round 5)', async () => {
        const rid = 'eeeeeeee-2222-4333-8444-555555555555';

        // A provider/inference error: headers say 503 immediately, then the
        // error body hangs until the abort. Previously `response.json().catch(
        // () => ({}))` swallowed the AbortError as an empty body and mapped it
        // to InferenceInternalError 502, so the timeout→504 classification was
        // never reached. The fix re-throws the abort so it is classified as a
        // timeout.
        global.fetch = vi.fn((_url, options) => {
            const signal = options.signal;
            return Promise.resolve({
                ok: false,
                status: 503,
                json: () =>
                    new Promise((_resolve, reject) => {
                        const rejectAborted = () => {
                            const e = new Error('aborted');
                            e.name = 'AbortError';
                            reject(e);
                        };
                        if (signal.aborted) return rejectAborted();
                        signal.addEventListener('abort', rejectAborted, { once: true });
                    }),
            });
        });

        const promise = generateResponse('sid-1', 'CBT', 'Hello', 'GEMINI', rid);
        const assertion = expect(promise).rejects.toMatchObject({
            code: 'INFERENCE_TIMEOUT',
            status: 504,
            outcome: 'timeout',
            requestId: rid,
        });
        await vi.advanceTimersByTimeAsync(90001);
        await assertion;
    });

    test('NON-OK response with a genuinely malformed (non-JSON) body — no abort — still maps by status, not a timeout (round 5)', async () => {
        // Guard the OTHER branch: a real non-JSON error body (json() rejects
        // WITHOUT an abort) must still be treated as an empty body and mapped by
        // the upstream status, not misclassified as a timeout.
        global.fetch = vi.fn(() =>
            Promise.resolve({
                ok: false,
                status: 500,
                json: () => Promise.reject(new SyntaxError('Unexpected token < in JSON')),
            }),
        );
        await expect(
            generateResponse('sid-1', 'CBT', 'Hello', 'GEMINI'),
        ).rejects.toMatchObject({ code: 'INFERENCE_INTERNAL_ERROR', status: 502 });
    });
});

// ─── 4.4/4.5 client disconnect propagation ──────────────────────────────────
describe('generateResponse client-disconnect propagation (task 4.4/4.5)', () => {
    test('an in-flight caller abort maps to a typed ClientDisconnectedError, not a timeout', async () => {
        const rid = 'aaaaaaaa-cccc-4ddd-8eee-ffffffffffff';
        const clientAbort = new AbortController();

        global.fetch = vi.fn((_url, options) => {
            const signal = options.signal;
            return new Promise((_resolve, reject) => {
                const rejectAborted = () => {
                    const e = new Error('aborted');
                    e.name = 'AbortError';
                    reject(e);
                };
                if (signal.aborted) return rejectAborted();
                signal.addEventListener('abort', rejectAborted);
            });
        });

        const promise = generateResponse('sid-1', 'CBT', 'Hello', 'GEMINI', rid, {
            clientSignal: clientAbort.signal,
        });
        // Client goes away while inference is in flight.
        clientAbort.abort();

        await expect(promise).rejects.toMatchObject({
            code: 'CLIENT_DISCONNECTED',
            outcome: 'client_disconnected',
            requestId: rid,
        });
        // Distinct from a backend timeout.
        await expect(promise).rejects.not.toMatchObject({ code: 'INFERENCE_TIMEOUT' });
    });

    test('no MODEL reply is persisted when the client disconnects', async () => {
        const clientAbort = new AbortController();
        global.fetch = vi.fn((_url, options) => {
            const signal = options.signal;
            return new Promise((_resolve, reject) => {
                const rejectAborted = () => {
                    const e = new Error('aborted');
                    e.name = 'AbortError';
                    reject(e);
                };
                if (signal.aborted) return rejectAborted();
                signal.addEventListener('abort', rejectAborted);
            });
        });

        const promise = generateResponse('sid-1', 'CBT', 'Hello', 'GEMINI', undefined, {
            clientSignal: clientAbort.signal,
        });
        clientAbort.abort();
        await expect(promise).rejects.toMatchObject({ code: 'CLIENT_DISCONNECTED' });

        const createdTypes = prismaStubs.message.create.mock.calls.map((c) => c[0].data.messageType);
        expect(createdTypes).toEqual(['USER']);
        expect(createdTypes).not.toContain('MODEL');
    });

    test('ClientDisconnectedError carries a 499 status and distinct code', () => {
        const err = new ClientDisconnectedError('gone', {});
        expect(err.code).toBe('CLIENT_DISCONNECTED');
        expect(err.code).not.toBe('INFERENCE_TIMEOUT');
        expect(err.status).toBe(499);
        expect(err.outcome).toBe('client_disconnected');
    });
});

// ─── 4.5 no MODEL reply persisted for a timed-out submission ────────────────
describe('aborted submission persistence (task 4.5)', () => {
    test('USER row is written but no MODEL reply is stored on timeout', async () => {
        global.fetch = vi.fn((_url, options) => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            Object.defineProperty(options.signal, 'aborted', { value: true, configurable: true });
            return Promise.reject(err);
        });
        const storeSpy = vi.spyOn({ storeResponse }, 'storeResponse');

        await expect(generateResponse('sid-1', 'CBT', 'Hello', 'GEMINI')).rejects.toMatchObject({
            code: 'INFERENCE_TIMEOUT',
        });

        // Exactly one message.create — the USER write (WRITE #1). The MODEL
        // write lives in storeResponse, which the caller never reaches because
        // generateResponse threw, so no MODEL reply is persisted (delivered or
        // otherwise) for the aborted submission.
        const createdTypes = prismaStubs.message.create.mock.calls.map((c) => c[0].data.messageType);
        expect(createdTypes).toEqual(['USER']);
        expect(createdTypes).not.toContain('MODEL');
        storeSpy.mockRestore();
    });
});
