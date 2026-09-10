import { vi, describe, test, expect, beforeEach } from 'vitest';

// OpenSpec change `improve-inference-availability-reliability`, section 1.
// Covers the Node side of the correlation-id contract:
//   - generate: middleware assigns/adopts an id (see requestId middleware test)
//   - propagate: the id is sent as an X-Request-Id header on the inference fetch
//   - honour/echo/absent: exercised via the middleware unit + this fetch test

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
    Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ text: 'reply', usage: {} }),
    })
));

import { generateResponse } from '../../src/utils/llm.js';
import { isValidRequestId } from '../../src/middleware/requestId.js';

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
    global.fetch = vi.fn(() =>
        Promise.resolve({
            ok: true,
            json: () => Promise.resolve({ text: 'reply', usage: {} }),
        })
    );
    prismaStubs.chatSession.findUnique.mockResolvedValue(session);
    prismaStubs.message.count.mockResolvedValue(0);
    prismaStubs.message.findMany.mockResolvedValue([]);
    prismaStubs.message.create.mockResolvedValue({ id: 'm1' });
});

describe('correlation id propagation to inference (task 1.3)', () => {
    test('sends X-Request-Id header when a requestId is provided', async () => {
        const rid = '11111111-2222-4333-8444-555555555555';
        await generateResponse('sid-1', 'CBT', 'Hello', 'GEMINI', rid);

        const [, options] = global.fetch.mock.calls[0];
        expect(options.headers['X-Request-Id']).toBe(rid);
        expect(options.headers['Content-Type']).toBe('application/json');
    });

    test('omits X-Request-Id header when no requestId is provided (legacy)', async () => {
        await generateResponse('sid-1', 'CBT', 'Hello', 'GEMINI');

        const [, options] = global.fetch.mock.calls[0];
        expect(options.headers).not.toHaveProperty('X-Request-Id');
    });

    test('propagated id is carried on a typed error for absent inference', async () => {
        const rid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
        global.fetch = vi.fn(() => Promise.reject(new Error('ECONNREFUSED')));

        // A transport-level failure reaching the inference service (DNS /
        // ECONNREFUSED / connection reset) never reached an LLM provider and
        // carries NO structured `detail.error_type === 'llm_provider_error'`.
        // It must be typed as a non-provider InferenceInternalError
        // (INFERENCE_INTERNAL_ERROR) so it does not pollute the provider_error
        // metric or trip a provider Discord alert — while still carrying the
        // propagated correlation id.
        await expect(
            generateResponse('sid-1', 'CBT', 'Hello', 'GEMINI', rid)
        ).rejects.toMatchObject({ code: 'INFERENCE_INTERNAL_ERROR', requestId: rid });
    });
});

describe('requestId validation (tasks 1.1 generate/honour)', () => {
    test('accepts a canonical UUID', () => {
        expect(isValidRequestId('11111111-2222-4333-8444-555555555555')).toBe(true);
    });
    test('accepts a bounded opaque token', () => {
        expect(isValidRequestId('trace_abc-123.XYZ')).toBe(true);
    });
    test('rejects empty, oversized, and unsafe values', () => {
        expect(isValidRequestId('')).toBe(false);
        expect(isValidRequestId('short')).toBe(false); // < 8 chars, not a UUID
        expect(isValidRequestId('has space here')).toBe(false);
        expect(isValidRequestId('a'.repeat(200))).toBe(false);
        expect(isValidRequestId(undefined)).toBe(false);
    });
});
