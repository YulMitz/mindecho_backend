/**
 * Unit tests for chatController.outcomeForError — the closed-set outcome
 * classifier feeding chat_messages_completed_total{outcome}.
 *
 * Reviewer supplemental finding 2a: a bare 5xx (DB failure, programming bug,
 * any un-typed internal fault) must NOT be classified as `provider_error`;
 * only a *typed* LLM provider error (code === 'LLM_PROVIDER_ERROR') is a
 * provider_error. Otherwise internal faults pollute the provider_error series
 * and break closed-outcome semantics.
 *
 * Pure function test — no service/prisma/network mocks needed.
 */
import { describe, test, expect } from 'vitest';
import { outcomeForError } from '../src/controllers/chatController.js';

describe('outcomeForError — closed-set outcome classification', () => {
    test('504 → timeout', () => {
        expect(outcomeForError({ status: 504 })).toBe('timeout');
    });

    test('503 → overloaded', () => {
        expect(outcomeForError({ status: 503 })).toBe('overloaded');
    });

    test('typed LLM provider error → provider_error', () => {
        expect(outcomeForError({ code: 'LLM_PROVIDER_ERROR', status: 502 })).toBe('provider_error');
        // A typed provider error with no status is still provider_error.
        expect(outcomeForError({ code: 'LLM_PROVIDER_ERROR' })).toBe('provider_error');
    });

    test('untyped 500/502 (internal fault) → internal_error, NOT provider_error', () => {
        expect(outcomeForError({ status: 500 })).toBe('internal_error');
        expect(outcomeForError({ status: 502 })).toBe('internal_error');
        // e.g. a Prisma/DB error carrying a 500 must not be blamed on the provider.
        expect(outcomeForError({ statusCode: 500, name: 'PrismaClientKnownRequestError' })).toBe(
            'internal_error',
        );
    });

    test('4xx / unknown → internal_error', () => {
        expect(outcomeForError({ status: 400 })).toBe('internal_error');
        expect(outcomeForError({})).toBe('internal_error');
        expect(outcomeForError(undefined)).toBe('internal_error');
    });
});
