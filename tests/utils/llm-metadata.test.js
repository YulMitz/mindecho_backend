/**
 * tests/utils/llm-metadata.test.js
 *
 * Phase 4 — verify buildResponseMetadata extracts tokens/model/latency
 * from both Gemini-shaped and Anthropic-shaped provider payloads, and
 * never throws on malformed input.
 */
import { describe, test, expect, vi } from 'vitest';

// Avoid pulling Prisma client at import time -- mock the module path used inside llm.js.
vi.mock('../../src/config/database.js', () => ({
    default: {
        chatSession: { findUnique: vi.fn(), update: vi.fn() },
        message: { count: vi.fn(), create: vi.fn(), findMany: vi.fn() },
    },
}));

const { buildResponseMetadata } = await import('../../src/utils/llm.js');

describe('buildResponseMetadata', () => {
    test('extracts Anthropic-shaped usage', () => {
        const meta = buildResponseMetadata(
            {
                text: 'hi',
                latencyMs: 123,
                model: 'claude-haiku-4-5',
                usage: { input_tokens: 12, output_tokens: 34 },
            },
            'ANTHROPIC',
        );
        expect(meta.tokens).toEqual({ input: 12, output: 34, total: 46 });
        expect(meta.provider).toBe('ANTHROPIC');
        expect(meta.model).toBe('claude-haiku-4-5');
        expect(meta.latencyMs).toBe(123);
    });

    test('extracts Gemini-shaped usage (input_tokens/output_tokens after inference normalizes them)', () => {
        const meta = buildResponseMetadata(
            { text: 'ok', model: 'gemini-2.0-flash', usage: { input_tokens: 5, output_tokens: 7 }, latencyMs: 50 },
            'GEMINI',
        );
        expect(meta.tokens).toEqual({ input: 5, output: 7, total: 12 });
        expect(meta.model).toBe('gemini-2.0-flash');
    });

    test('also accepts OpenAI-style prompt_tokens / completion_tokens', () => {
        const meta = buildResponseMetadata(
            { text: 'ok', usage: { prompt_tokens: 3, completion_tokens: 4 } },
            'OPENAI',
        );
        expect(meta.tokens).toEqual({ input: 3, output: 4, total: 7 });
    });

    test('null tokens when usage is missing', () => {
        const meta = buildResponseMetadata({ text: 'ok' }, 'GEMINI');
        expect(meta.tokens).toBeNull();
        expect(meta.provider).toBe('GEMINI');
    });

    test('does not throw on malformed input', () => {
        expect(() => buildResponseMetadata(null, 'X')).not.toThrow();
        expect(() => buildResponseMetadata(undefined, 'X')).not.toThrow();
        expect(() => buildResponseMetadata({ usage: 'nope' }, 'X')).not.toThrow();
        expect(() => buildResponseMetadata({ usage: { input_tokens: 'NaN' } }, 'X')).not.toThrow();
    });

    // ── OpenSpec add-anthropic-prompt-caching: cache token persistence ──
    test('persists cache.write and cache.read when Anthropic returns both', () => {
        const meta = buildResponseMetadata(
            {
                text: 'ok',
                usage: {
                    input_tokens: 10,
                    output_tokens: 5,
                    cache_creation_input_tokens: 200,
                    cache_read_input_tokens: 300,
                },
            },
            'ANTHROPIC',
        );
        expect(meta.cache).toEqual({ write: 200, read: 300 });
        // Token totals remain unchanged.
        expect(meta.tokens).toEqual({ input: 10, output: 5, total: 15 });
    });

    test('persists only the populated cache field when the other is absent', () => {
        const writeOnly = buildResponseMetadata(
            { text: 'ok', usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 42 } },
            'ANTHROPIC',
        );
        expect(writeOnly.cache).toEqual({ write: 42, read: null });

        const readOnly = buildResponseMetadata(
            { text: 'ok', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 17 } },
            'ANTHROPIC',
        );
        expect(readOnly.cache).toEqual({ write: null, read: 17 });
    });

    test('omits cache property when usage has no cache fields', () => {
        const meta = buildResponseMetadata(
            { text: 'ok', usage: { input_tokens: 1, output_tokens: 2 } },
            'ANTHROPIC',
        );
        expect(meta.cache).toBeUndefined();
    });

    test('ignores non-numeric / NaN cache fields without throwing', () => {
        const meta = buildResponseMetadata(
            {
                text: 'ok',
                usage: {
                    input_tokens: 1,
                    output_tokens: 1,
                    cache_creation_input_tokens: 'lots',
                    cache_read_input_tokens: NaN,
                },
            },
            'ANTHROPIC',
        );
        expect(meta.cache).toBeUndefined();
    });
});
