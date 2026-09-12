/**
 * src/middleware/metrics.js
 *
 * OpenSpec change `improve-inference-availability-reliability`, section 2
 * (metrics). Owns the backend Prometheus registry and the chat-pipeline
 * counters/histograms. Kept dependency-light: a single default registry, no
 * default process metrics wired here (add-on decision left to ops), and the
 * closed outcome vocabulary is the single source of truth for label values.
 *
 * Cardinality discipline (spec: "Metric labels do not leak user content",
 * "Label cardinality is bounded"): NO label ever carries the correlation id,
 * user text, prompts, or user identifiers. Every label below is a small
 * closed set.
 */
import { Registry, Counter, Histogram } from 'prom-client';

// Dedicated registry so the metrics endpoint is explicit and testable and so
// tests can construct/inspect it without touching a global singleton.
export const registry = new Registry();

/**
 * Closed set of terminal outcomes for a chat submission. Exactly one is
 * recorded per accepted submission (spec: "Terminal outcome vocabulary").
 */
export const OUTCOMES = Object.freeze([
    'delivered',
    'duplicate',
    'client_disconnected',
    'timeout',
    'overloaded',
    'provider_error',
    'internal_error',
]);

/** Kinds of duplicate submission counted (spec 5.3/5.4). */
export const DUPLICATE_KINDS = Object.freeze(['replay', 'in_flight']);

export const chatMessagesSubmittedTotal = new Counter({
    name: 'chat_messages_submitted_total',
    help: 'Chat submissions accepted by the backend, labelled by whether the client supplied an idempotency key.',
    labelNames: ['idempotent'],
    registers: [registry],
});

export const chatMessagesCompletedTotal = new Counter({
    name: 'chat_messages_completed_total',
    help: 'Chat submissions that reached a terminal outcome, one increment per submission with exactly one outcome label.',
    labelNames: ['outcome'],
    registers: [registry],
});

export const chatUserMessagesPersistedTotal = new Counter({
    name: 'chat_user_messages_persisted_total',
    help: 'USER message rows written (WRITE #1). Difference from the model counter is the orphan count.',
    registers: [registry],
});

export const chatModelMessagesPersistedTotal = new Counter({
    name: 'chat_model_messages_persisted_total',
    help: 'MODEL reply rows written (WRITE #2).',
    registers: [registry],
});

export const chatDuplicateSubmissionsTotal = new Counter({
    name: 'chat_duplicate_submissions_total',
    help: 'Duplicate submissions detected, labelled by kind (replay of a completed submission or rejection of an in-flight one).',
    labelNames: ['kind'],
    registers: [registry],
});

export const chatE2eLatencySeconds = new Histogram({
    name: 'chat_e2e_latency_seconds',
    help: 'End-to-end latency of an accepted chat submission, from acceptance to terminal outcome.',
    // Buckets sized around the 90s request-timeout budget (design D6).
    buckets: [0.1, 0.25, 0.5, 1, 2, 5, 10, 20, 30, 60, 90, 120],
    registers: [registry],
});

/**
 * Render the current registry as Prometheus text. Async because prom-client
 * v15's `metrics()` returns a promise.
 */
export const renderMetrics = async () => registry.metrics();

export const metricsContentType = registry.contentType;

export default {
    registry,
    OUTCOMES,
    DUPLICATE_KINDS,
    chatMessagesSubmittedTotal,
    chatMessagesCompletedTotal,
    chatUserMessagesPersistedTotal,
    chatModelMessagesPersistedTotal,
    chatDuplicateSubmissionsTotal,
    chatE2eLatencySeconds,
    renderMetrics,
    metricsContentType,
};
