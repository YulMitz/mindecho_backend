import dotenv from 'dotenv';
dotenv.config();

import crypto from 'node:crypto';
import prisma from '../config/database.js';
import { discordAlert } from './alert.js';
import { chatUserMessagesPersistedTotal, chatModelMessagesPersistedTotal } from '../middleware/metrics.js';

const INFERENCE_SERVICE_URL = process.env.INFERENCE_SERVICE_URL || 'http://localhost:6001';

/**
 * Default user-facing message for any LLM/inference upstream failure.
 * Stable, sanitized, safe to surface to the iOS client. See OpenSpec
 * change `catch-errors-from-llm-providers` design Decision 4 + spec
 * `Scenario: Client receives stable retry message`.
 */
export const DEFAULT_INFERENCE_ERROR_MESSAGE =
    'The AI provider is temporarily unavailable. Please try again shortly.';

/**
 * Typed error for any LLM provider / inference upstream failure.
 *
 * Carries enough structured context for the centralized Express error
 * handler to build a useful Discord alert (provider, model, phase,
 * category, status code, retryable flag, short user-message hash) without
 * leaking prompts or full message content.
 *
 * `status = 502` ensures `errorHandler` treats this as a 5xx upstream
 * failure and dispatches the alert; `code = 'LLM_PROVIDER_ERROR'` is a
 * stable identifier for log greppers and tests.
 */
export class InferenceProviderError extends Error {
    constructor(message, fields = {}) {
        super(message || DEFAULT_INFERENCE_ERROR_MESSAGE);
        this.name = 'InferenceProviderError';
        this.code = 'LLM_PROVIDER_ERROR';
        this.status = fields.status || 502;
        this.statusCode = this.status;
        this.provider = fields.provider || null;
        this.model = fields.model || null;
        this.phase = fields.phase || 'generation';
        this.providerStatusCode = fields.providerStatusCode ?? null;
        this.providerCode = fields.providerCode ?? null;
        this.category = fields.category || 'unknown';
        this.retryable = fields.retryable ?? false;
        this.sessionId = fields.sessionId || null;
        this.userMessageHash = fields.userMessageHash || null;
        this.requestId = fields.requestId || null;
        this.safeMessage = fields.safeMessage || DEFAULT_INFERENCE_ERROR_MESSAGE;
    }
}

/**
 * Defense-in-depth allowlist for `provider_code` on the Node boundary.
 *
 * The Python normalizer (`inference/src/provider_errors._sanitize_provider_code`)
 * is the primary gate, but `provider_code` flows from an external HTTP body
 * before reaching the Discord alert path. If the inference service is ever
 * bypassed, downgraded, or the structured-error contract drifts, a raw
 * provider exception field could otherwise leak Authorization headers,
 * bearer tokens, API keys, or user-message content into Discord context.
 * We re-apply the same strict identifier allowlist here: ASCII alphanumerics
 * plus `_.:-`, max 64 chars, no whitespace. Anything else becomes null.
 */
const PROVIDER_CODE_ALLOW = /^[A-Za-z0-9_.:-]{1,40}$/;
const PROVIDER_CODE_DENY_PREFIXES = [
    'sk-', 'sk_', 'pk-', 'pk_', 'rk-', 'rk_',
    'ghp_', 'ghs_', 'gho_', 'ghu_', 'ghr_',
    'xoxb-', 'xoxa-', 'xoxp-', 'xoxs-', 'xoxr-',
    'eyj', 'bearer', 'basic', 'token',
    'key-', 'api-', 'aws_', 'akia',
];
export const sanitizeProviderCode = (raw) => {
    if (typeof raw !== 'string') return null;
    const candidate = raw.trim();
    if (!candidate || candidate.length > 40) return null;
    if (!PROVIDER_CODE_ALLOW.test(candidate)) return null;
    const lower = candidate.toLowerCase();
    for (const deny of PROVIDER_CODE_DENY_PREFIXES) {
        if (lower.startsWith(deny)) return null;
    }
    return candidate;
};

/**
 * Build an 8-char SHA-1 hash of the user message for correlation in alerts
 * without ever exposing the message text. Returns null for empty/missing
 * input so absence is unambiguous.
 */
export const hashUserMessage = (text) => {
    if (typeof text !== 'string' || text.length === 0) return null;
    return crypto.createHash('sha1').update(text).digest('hex').slice(0, 8);
};

/**
 * Convert a FastAPI inference response into a typed InferenceProviderError.
 * Defensively handles structured ProviderError detail, plain-string detail,
 * and malformed/non-JSON bodies. Always returns an InferenceProviderError
 * with at least the upstream HTTP status preserved.
 */
const buildInferenceError = ({ inferenceStatus, body, sessionId, userMessageHash, requestId }) => {
    const detail = body && typeof body === 'object' ? body.detail : undefined;

    if (detail && typeof detail === 'object' && detail.error_type === 'llm_provider_error') {
        // Structured ProviderError from inference/src/provider_errors.py.
        return new InferenceProviderError(DEFAULT_INFERENCE_ERROR_MESSAGE, {
            status: 502,
            provider: detail.provider || null,
            model: detail.model || null,
            phase: detail.phase || 'generation',
            providerStatusCode: detail.status_code ?? null,
            providerCode: sanitizeProviderCode(detail.provider_code),
            category: detail.category || 'unknown',
            retryable: !!detail.retryable,
            sessionId,
            userMessageHash,
            requestId,
        });
    }

    // Unstructured / legacy `detail: "..."` or empty body.
    const safeStatus = Number.isFinite(inferenceStatus) ? inferenceStatus : 502;
    return new InferenceProviderError(DEFAULT_INFERENCE_ERROR_MESSAGE, {
        status: safeStatus >= 500 ? 502 : 502, // always normalize to 502 upstream
        sessionId,
        userMessageHash,
        requestId,
    });
};

/*
    Session definition configuration
    - Two confitions can determine if an user's chat session is active:
        - User is sending messages within time window.
        - If the topic that user is sending message to, have history length less than configuration.
*/
const ACTIVE_SESSION_WINDOW = 10 * 60 * 1000; // 10 minutes in milliseconds
const MAX_HISTORY_MESSAGES = 50;

// Maximum number of rounds allowed in an INITIAL consultation session.
// 1 round = 1 user message + 1 AI response.
export const INITIAL_MAX_ROUNDS = 20;

/*
    Parse the hidden mode-selection marker appended by the AI in INITIAL mode.
    Returns { cleanText, selectedMode } where selectedMode is null if the marker is absent.
*/
export const parseInitialModeMarker = (text) => {
    const match = text.match(/\n?<<SELECTED_MODE:(CBT|MBT|MBCT|DBT)>>\s*$/);
    if (!match) return { cleanText: text, selectedMode: null };
    return {
        cleanText: text.slice(0, match.index).trimEnd(),
        selectedMode: match[1],
    };
};

/**
 * Stable, category-safe message strings for selector-warning Discord alerts.
 * The provider-side `selector_warning.message` is itself sanitized today, but
 * to satisfy spec `llm-provider-error-observability` (Scenario "Alerting does
 * not leak sensitive content") we deliberately ignore that field on the alert
 * path and key the alert text off `category` only. This keeps the alert text
 * deterministic and immune to any future regression on the inference side.
 */
const SELECTOR_WARNING_TEXT = {
    rate_limit: 'rate limit',
    auth: 'authentication failure',
    quota: 'quota exhausted',
    timeout: 'timeout',
    network: 'network error',
    server: 'provider server error',
    bad_request: 'bad request',
    blocked: 'safety block',
    unknown: 'provider error',
};

const selectorWarningSummary = (category) =>
    SELECTOR_WARNING_TEXT[category] || SELECTOR_WARNING_TEXT.unknown;

export const generateResponse = async (sessionId, chatbotType, text, provider = 'GEMINI', requestId = undefined) => {
  try {
    // Get session info to check last activity
    const session = await prisma.chatSession.findUnique({
      where: { sessionId }
    });

    if (!session) {
      throw new Error('Session not found');
    }

    const now = new Date();
    const lastActivity = new Date(session.updatedAt);
    const timeSinceLastActivity = now - lastActivity;

    // Check if user is actively chatting (within time window)
    const isActiveSession = timeSinceLastActivity <= ACTIVE_SESSION_WINDOW;

    // Get message count for the session
    const messageCount = await prisma.message.count({
      where: { sessionId }
    });

    let conversationHistory = [];

    // Load history based on conditions
    if (isActiveSession || messageCount < MAX_HISTORY_MESSAGES) {
      console.log(`Loading full history: ${isActiveSession ? 'active session' : 'message count not reach limit'} (${messageCount} messages)`);

      conversationHistory = await prisma.message.findMany({
        where: { sessionId },
        orderBy: { timestamp: 'asc' }
      });
    } else {
      console.log(`Session inactive and has ${messageCount} messages - using recent context only`);

      // Load only recent messages (last 20) for context
      const recentHistory = await prisma.message.findMany({
        where: { sessionId },
        orderBy: { timestamp: 'desc' },
        take: 20
      });

      conversationHistory = recentHistory.reverse(); // Restore chronological order
    }

    // For INITIAL mode, determine the current round number BEFORE storing the user message.
    // Round = number of USER messages already stored + 1 (the one about to be stored).
    let promptOptions = {};
    if (chatbotType === 'INITIAL') {
      const priorUserMessages = await prisma.message.count({
        where: { sessionId, messageType: 'USER' },
      });
      promptOptions = { currentRound: priorUserMessages + 1, maxRounds: INITIAL_MAX_ROUNDS };
    }

    // Store user message first
    await prisma.message.create({
      data: {
        sessionId,
        userId: session.userId,
        messageType: 'USER',
        chatbotType,
        content: text,
      }
    });
    // WRITE #1 succeeded. Count the USER persist; the orphan count is the
    // difference between this and the MODEL persist counter (spec: "Orphans
    // are measurable").
    chatUserMessagesPersistedTotal.inc();

    // Call the Python inference service
    const inferenceBody = {
      session_id: sessionId,
      chatbot_type: chatbotType,
      message: text,
      conversation_history: conversationHistory.map((msg) => ({
        role: msg.messageType === 'USER' ? 'user' : 'model',
        content: msg.content,
      })),
      provider,
      prompt_options: promptOptions,
    };

    const inferenceStartedAt = Date.now();
    const userMessageHash = hashUserMessage(text);
    let inferenceResponse;
    try {
      inferenceResponse = await fetch(`${INFERENCE_SERVICE_URL}/generate`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          // Propagate the correlation id so the inference service can bind it
          // to its request-scoped logs (spec: "Correlation id reaches the
          // inference service"). Omitted entirely when absent so legacy
          // callers keep byte-identical request shapes.
          ...(requestId ? { 'X-Request-Id': requestId } : {}),
        },
        body: JSON.stringify(inferenceBody),
      });
    } catch (fetchErr) {
      // Network/DNS/connection failure reaching the Python inference service.
      // Map to a typed 502 so the centralized error middleware sends a Discord
      // alert instead of leaking a generic 400 to the iOS client.
      throw new InferenceProviderError(DEFAULT_INFERENCE_ERROR_MESSAGE, {
        status: 502,
        provider,
        phase: 'generation',
        category: 'network',
        retryable: true,
        sessionId,
        userMessageHash,
        requestId,
      });
    }

    if (!inferenceResponse.ok) {
      const errorBody = await inferenceResponse.json().catch(() => ({}));
      throw buildInferenceError({
        inferenceStatus: inferenceResponse.status,
        body: errorBody,
        sessionId,
        userMessageHash,
        requestId,
      });
    }

    const result = await inferenceResponse.json();
    // Attach observed end-to-end latency for downstream metadata storage.
    result.latencyMs = Date.now() - inferenceStartedAt;

    // Non-blocking RAG/selector degradation: surface as a Discord warning
    // alert with sanitized provider context. Never let the alert path
    // throw — the chat reply must still be returned to the client.
    if (result.selector_warning && typeof result.selector_warning === 'object') {
      try {
        const sw = result.selector_warning;
        const category = typeof sw.category === 'string' ? sw.category : 'unknown';
        // NOTE: We deliberately do not interpolate sw.message into the alert
        // text. Even though the inference normalizer sanitizes it, keeping the
        // alert text keyed on `category` only guarantees no provider-supplied
        // string ever reaches the Discord webhook payload.
        discordAlert({
          level: 'warn',
          message: `LLM knowledge-selection degraded: ${selectorWarningSummary(category)}`,
          context: {
            errorCode: 'LLM_PROVIDER_ERROR',
            provider: sw.provider || null,
            model: sw.model || null,
            phase: 'knowledge_selection',
            category: category || null,
            providerStatusCode: sw.status_code ?? null,
            providerCode: sanitizeProviderCode(sw.provider_code),
            retryable: !!sw.retryable,
            sessionId,
            userMessageHash,
          },
        });
      } catch (_e) {
        // discordAlert is internally safe; this is belt-and-braces.
      }
    }

    return result;
  } catch (error) {
    console.error('Error generating response:', error);
    throw error;
  }
};

/**
 * Build the per-message metadata blob persisted on Message.metadata.
 *
 * Phase 4 of the monitor-and-logs plan: capture tokens, model, latencyMs.
 * Always returns a plain object — never throws — so storeResponse cannot
 * fail because of a malformed provider payload.
 */
export const buildResponseMetadata = (response, provider) => {
    const meta = {
        provider: provider || null,
        model: null,
        tokens: null,
        latencyMs: null,
    };
    if (!response || typeof response !== 'object') return meta;

    if (typeof response.latencyMs === 'number') meta.latencyMs = response.latencyMs;
    if (typeof response.model === 'string') meta.model = response.model;

    const usage = response.usage;
    if (usage && typeof usage === 'object') {
        const input =
            typeof usage.input_tokens === 'number'
                ? usage.input_tokens
                : typeof usage.prompt_tokens === 'number'
                  ? usage.prompt_tokens
                  : null;
        const output =
            typeof usage.output_tokens === 'number'
                ? usage.output_tokens
                : typeof usage.completion_tokens === 'number'
                  ? usage.completion_tokens
                  : null;
        if (input !== null || output !== null) {
            meta.tokens = {
                input,
                output,
                total: (input ?? 0) + (output ?? 0),
            };
        }

        // OpenSpec `add-anthropic-prompt-caching`: when Anthropic returns
        // prompt-cache usage fields, persist them as metadata.cache without
        // a schema migration. Only attach when at least one field is a
        // finite number — absent fields leave `cache` undefined so existing
        // payloads remain byte-for-byte compatible.
        const cacheWrite =
            typeof usage.cache_creation_input_tokens === 'number' &&
            Number.isFinite(usage.cache_creation_input_tokens)
                ? usage.cache_creation_input_tokens
                : null;
        const cacheRead =
            typeof usage.cache_read_input_tokens === 'number' &&
            Number.isFinite(usage.cache_read_input_tokens)
                ? usage.cache_read_input_tokens
                : null;
        if (cacheWrite !== null || cacheRead !== null) {
            meta.cache = { write: cacheWrite, read: cacheRead };
        }
    }
    return meta;
};

/*
    Handle metadata and response storage after sending a message
*/
export const storeResponse = async (
  sessionId,
  userId,
  chatbotType,
  response,
  provider = 'GEMINI'
) => {
  try {
    // Store the bot response (with token/model/latency metadata when available)
    const metadata = buildResponseMetadata(response, provider);
    const message = await prisma.message.create({
      data: {
        sessionId,
        userId,
        messageType: 'MODEL',
        chatbotType,
        provider,
        content: response.text,
        metadata,
      }
    });
    // WRITE #2 succeeded. Count the MODEL persist (spec 2.4 / "Orphans are
    // measurable"): user_persisted - model_persisted is the orphan delta.
    chatModelMessagesPersistedTotal.inc();

    // Update session timestamp for activity tracking
    await prisma.chatSession.update({
      where: { sessionId },
      data: { updatedAt: new Date() }
    });

    console.log('Response stored successfully for session:', sessionId);
    return message;
  } catch (error) {
    console.error('Error storing response:', error);
    throw error;
  }
};

export default {
  generateResponse,
  storeResponse,
};
