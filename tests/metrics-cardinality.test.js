import { describe, test, expect } from 'vitest';

// OpenSpec change `improve-inference-availability-reliability`, task 2.8.
// Cardinality guard for the backend metrics registry: no chat metric may
// declare a label that could carry the correlation id, user text, or a user
// identifier, and the rendered exposition must never contain such a value.
import {
    registry,
    chatMessagesSubmittedTotal,
    chatMessagesCompletedTotal,
    chatUserMessagesPersistedTotal,
    chatModelMessagesPersistedTotal,
    chatDuplicateSubmissionsTotal,
    chatE2eLatencySeconds,
    renderMetrics,
} from '../src/middleware/metrics.js';

// Any label name here would be a cardinality/PII hazard.
const FORBIDDEN_LABELS = new Set([
    'request_id',
    'requestId',
    'correlation_id',
    'user_id',
    'userId',
    'user',
    'message',
    'text',
    'prompt',
    'session_id',
    'sessionId',
]);

const ALL_METRICS = [
    chatMessagesSubmittedTotal,
    chatMessagesCompletedTotal,
    chatUserMessagesPersistedTotal,
    chatModelMessagesPersistedTotal,
    chatDuplicateSubmissionsTotal,
    chatE2eLatencySeconds,
];

describe('metrics cardinality guard (task 2.8)', () => {
    test('no chat metric declares a forbidden label', () => {
        for (const metric of ALL_METRICS) {
            const labelNames = metric.labelNames || [];
            for (const name of labelNames) {
                expect(FORBIDDEN_LABELS.has(name)).toBe(false);
            }
        }
    });

    test('declared labels are the small closed sets from the spec', () => {
        expect(chatMessagesSubmittedTotal.labelNames).toEqual(['idempotent']);
        expect(chatMessagesCompletedTotal.labelNames).toEqual(['outcome']);
        expect(chatDuplicateSubmissionsTotal.labelNames).toEqual(['kind']);
        // Persisted counters and latency histogram carry no labels at all.
        expect(chatUserMessagesPersistedTotal.labelNames).toEqual([]);
        expect(chatModelMessagesPersistedTotal.labelNames).toEqual([]);
    });

    test('rendered exposition never leaks a correlation id value', async () => {
        const rid = '11111111-2222-4333-8444-555555555555';
        // Exercise every metric with only closed-set label values.
        chatMessagesSubmittedTotal.inc({ idempotent: 'false' });
        chatMessagesCompletedTotal.inc({ outcome: 'delivered' });
        chatUserMessagesPersistedTotal.inc();
        chatModelMessagesPersistedTotal.inc();
        chatDuplicateSubmissionsTotal.inc({ kind: 'replay' });
        chatE2eLatencySeconds.observe(0.5);

        const text = await renderMetrics();
        expect(text).not.toContain(rid);
        expect(text).not.toMatch(/request_?id/i);
        // Sanity: the registry actually rendered our metrics.
        expect(text).toContain('chat_messages_submitted_total');
        expect(registry).toBeDefined();
    });
});
