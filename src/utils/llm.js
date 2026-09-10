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
 * forwarding full prompts or full message content. Note the documented
 * exceptions: `providerCode` is a shape/length/known-prefix–filtered short
 * identifier (Option B accepted residual), and `phase`/`providerStatusCode`
 * on the provider-error path are copied from the external body without
 * enum/numeric coercion — see `docs/provider-alert-context-sanitization.md`.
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
 * Typed error for an internal inference-service failure that is NOT attributable
 * to an LLM provider — e.g. a FastAPI 500 raised before any provider call
 * (prompt-assembly bug, response-validation error, unhandled exception), or an
 * unstructured/opaque non-2xx body we cannot prove came from the provider.
 *
 * Distinct `code = 'INFERENCE_INTERNAL_ERROR'` (NOT 'LLM_PROVIDER_ERROR') so:
 *   - `chatController.outcomeForError` classifies it as `internal_error`, not
 *     `provider_error` — an internal fault must not pollute the provider_error
 *     series or trip a provider-specific alert (reviewer finding: only a
 *     *structured* provider error becomes a provider_error).
 *   - `errorHandler.buildProviderErrorContext` (keyed on LLM_PROVIDER_ERROR)
 *     does not build provider alert context for it; it still surfaces as a
 *     generic 5xx alert.
 * Still `status = 502` so the client sees a stable upstream-unavailable reply.
 */
export class InferenceInternalError extends Error {
    constructor(message, fields = {}) {
        super(message || DEFAULT_INFERENCE_ERROR_MESSAGE);
        this.name = 'InferenceInternalError';
        this.code = 'INFERENCE_INTERNAL_ERROR';
        this.status = fields.status || 502;
        this.statusCode = this.status;
        this.provider = fields.provider || null;
        this.phase = fields.phase || 'generation';
        this.providerStatusCode = fields.providerStatusCode ?? null;
        this.sessionId = fields.sessionId || null;
        this.userMessageHash = fields.userMessageHash || null;
        this.requestId = fields.requestId || null;
        this.safeMessage = fields.safeMessage || DEFAULT_INFERENCE_ERROR_MESSAGE;
    }
}

/**
 * Typed error for a Node→inference request that exceeded its time budget and
 * was aborted via `AbortController` (OpenSpec section 4, tasks 4.2/4.3).
 *
 * Distinct `code = 'INFERENCE_TIMEOUT'` and `status = 504` so:
 *   - `chatController.outcomeForError` classifies it as `timeout` (already the
 *     504 branch) — a distinct terminal outcome, NOT `provider_error`, so a
 *     slow provider and a real provider failure stay distinguishable in
 *     metrics (spec: "Provider is slow but does not error").
 *   - `errorHandler.buildProviderErrorContext` (keyed on LLM_PROVIDER_ERROR)
 *     does NOT build provider alert context for it, so a timeout never trips a
 *     provider-specific Discord alert.
 * The client still sees the stable upstream-unavailable message and the
 * correlation id (via the 5xx branch in chatController/errorHandler).
 */
export class InferenceTimeoutError extends Error {
    constructor(message, fields = {}) {
        super(message || DEFAULT_INFERENCE_ERROR_MESSAGE);
        this.name = 'InferenceTimeoutError';
        this.code = 'INFERENCE_TIMEOUT';
        this.status = fields.status || 504;
        this.statusCode = this.status;
        this.provider = fields.provider || null;
        this.phase = fields.phase || 'generation';
        this.outcome = 'timeout';
        this.timeoutMs = Number.isFinite(fields.timeoutMs) ? fields.timeoutMs : null;
        this.sessionId = fields.sessionId || null;
        this.userMessageHash = fields.userMessageHash || null;
        this.requestId = fields.requestId || null;
        this.safeMessage = fields.safeMessage || DEFAULT_INFERENCE_ERROR_MESSAGE;
    }
}

/**
 * Typed error for a Node→inference request that was aborted because the
 * downstream CLIENT (the iOS app talking to Express) disconnected before the
 * reply could be delivered — NOT because the backend's own timeout budget
 * elapsed (OpenSpec section 4, tasks 4.4/4.5; spec "Outcome is recorded even
 * when the client is gone").
 *
 * Distinct `code = 'CLIENT_DISCONNECTED'` and `outcome = 'client_disconnected'`
 * so it never gets misclassified as a backend `timeout`: the two share the
 * "request aborted" mechanism (both drive the same AbortController) but must
 * stay distinguishable in metrics. This error is raised only when the abort was
 * triggered by the caller-supplied disconnect signal, and it is generally
 * swallowed by the controller (which records the outcome and skips the client
 * response) rather than surfaced to a client that is, by definition, gone.
 */
export class ClientDisconnectedError extends Error {
    constructor(message, fields = {}) {
        super(message || 'Client disconnected before the reply was delivered.');
        this.name = 'ClientDisconnectedError';
        this.code = 'CLIENT_DISCONNECTED';
        this.status = fields.status || 499;
        this.statusCode = this.status;
        this.provider = fields.provider || null;
        this.phase = fields.phase || 'generation';
        this.outcome = 'client_disconnected';
        this.sessionId = fields.sessionId || null;
        this.userMessageHash = fields.userMessageHash || null;
        this.requestId = fields.requestId || null;
    }
}

/**
 * Resolve INFERENCE_REQUEST_TIMEOUT_MS from env with a validated default of
 * 90000ms (OpenSpec section 4, task 4.1; design D6: strictly below nginx's
 * 120s `proxy_read_timeout`). Mirrors the env-parsing safety used in
 * `inference/src/router.py:_resolve_max_concurrent_llm_calls`: unset,
 * non-numeric, zero, or negative values fall back to the default and emit a
 * startup warning rather than disabling the timeout (spec: "Timeout budget is
 * configurable and validated").
 */
export const DEFAULT_INFERENCE_REQUEST_TIMEOUT_MS = 90000;

export const resolveInferenceRequestTimeoutMs = (
    raw = process.env.INFERENCE_REQUEST_TIMEOUT_MS,
) => {
    if (raw === undefined || raw === null || raw === '') {
        // Unset/empty is a valid-but-noteworthy configuration: the timeout is
        // still enforced at the default, but the spec ("Timeout budget is
        // configurable and validated" → unset case) requires a startup warning
        // so operators know the budget is defaulted rather than deliberately
        // tuned. Warn here too — not just on invalid values — so an unset var is
        // never silent.
        console.warn(
            `[llm] INFERENCE_REQUEST_TIMEOUT_MS is unset; ` +
                `falling back to default ${DEFAULT_INFERENCE_REQUEST_TIMEOUT_MS}ms`,
        );
        return DEFAULT_INFERENCE_REQUEST_TIMEOUT_MS;
    }
    const value = Number(raw);
    if (!Number.isFinite(value) || !Number.isInteger(value)) {
        console.warn(
            `[llm] Invalid INFERENCE_REQUEST_TIMEOUT_MS=${JSON.stringify(raw)} ` +
                `(not an integer); falling back to default ${DEFAULT_INFERENCE_REQUEST_TIMEOUT_MS}ms`,
        );
        return DEFAULT_INFERENCE_REQUEST_TIMEOUT_MS;
    }
    if (value <= 0) {
        console.warn(
            `[llm] Non-positive INFERENCE_REQUEST_TIMEOUT_MS=${JSON.stringify(raw)} ` +
                `would disable the timeout; falling back to default ` +
                `${DEFAULT_INFERENCE_REQUEST_TIMEOUT_MS}ms`,
        );
        return DEFAULT_INFERENCE_REQUEST_TIMEOUT_MS;
    }
    return value;
};

// Resolved once at module load so an invalid value warns exactly once at
// startup (spec: "log a warning at startup"), not on every request.
const INFERENCE_REQUEST_TIMEOUT_MS = resolveInferenceRequestTimeoutMs();

/**
 * Accepted contract for `provider_code` on the Node boundary (OpenSpec option B).
 *
 * IMPORTANT — `provider_code` is DELIBERATELY NOT a closed allowlist, unlike
 * `provider`, `model`, and `category` (which are canonicalised/derived against
 * fixed vocabularies below). Provider codes are an open, provider-defined space
 * (`INVALID_ARGUMENT`, `rate_limit_error`, `rpc:UNAVAILABLE`, `error-001`, new
 * codes providers add over time), so enumerating them is neither possible nor
 * desirable. Mulkooo's decision B is that `provider_code` MAY pass through as an
 * arbitrary *safe structured identifier* — it is NOT treated as secret-bearing
 * free text, and it is NOT covered by the closed-vocabulary sanitization
 * guarantee that applies to provider/model/category.
 *
 * The guarantee it DOES carry is a structural safety filter, not a closed
 * vocabulary and NOT a semantic secret detector: the value is accepted only if
 * it is a short, single-token identifier (ASCII alphanumerics plus `_.:-`, 1–40
 * chars) AND does not begin with a KNOWN secret/credential prefix; anything
 * else becomes null. Leading/trailing whitespace is trimmed first, then the
 * trimmed token must contain NO internal whitespace/newlines (the charset
 * regex rejects them). This bounds the field to identifier-shaped strings so a
 * poisoned or drifted inference response cannot smuggle multi-line payloads,
 * Authorization headers, JWTs, or values with a known credential prefix into
 * the Discord alert context.
 *
 * ACCEPTED RESIDUAL (option B, NOT a closed guarantee): because the filter
 * judges shape/length/known-prefix only — not semantics — a ≤40-char
 * identifier-shaped token with an UNKNOWN prefix (e.g. a short password like
 * `hunter2`, or a user fragment shaped like `DIARY_ENTRY`) CAN still pass
 * through verbatim into the alert. This is accepted per Mulkooo's decision B:
 * the alert audience is the internal dev team and the field is bounded to a
 * short identifier. It is NOT claimed that this field proves the absence of
 * secrets or user content. The Python normalizer
 * (`inference/src/provider_errors._sanitize_provider_code`) is the primary gate;
 * this is a defense-in-depth re-application on the Node side.
 *
 * See docs/provider-alert-context-sanitization.md for the full contract.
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
 * Closed allowlist for `provider`. The only providers this backend can ever
 * legitimately call are enumerated in `prisma/models/LLM.prisma` (LLMProvider
 * enum) and mirrored in `inference/src/provider_errors.py`. An external /
 * poisoned inference response could otherwise put an attacker-controlled ASCII
 * identifier (e.g. `PROVIDER_LEAK_user_secret`) in this field even though it
 * contains only "safe" characters — a character/length allowlist is NOT enough.
 * We therefore compare (case-insensitively) against a fixed set and echo back
 * the canonical UPPERCASE token, or drop to null. This means no external string
 * can ever reach the Discord alert via `provider`, only one of our own constants.
 */
const KNOWN_PROVIDERS = new Set(['GEMINI', 'ANTHROPIC']);
export const sanitizeProvider = (raw) => {
    if (typeof raw !== 'string') return null;
    const candidate = raw.trim().toUpperCase();
    return KNOWN_PROVIDERS.has(candidate) ? candidate : null;
};

/**
 * Closed allowlist for `model`. Model identifiers are not a free-form field:
 * this backend only ever configures the models listed here (defaults in
 * `inference/src/providers/{gemini,anthropic}.py` and the `*_MODEL_NAME` /
 * `RAG_LLM_MODEL_*` env vars, plus the dedicated selection models in
 * `inference/src/knowledge.py`). A character/length allowlist previously let
 * safe-character poison such as `MODEL_LEAK_user_secret` flow straight into the
 * Discord alert. We now accept a model only if it appears in the configured
 * allowlist (extended at load time from the environment); anything else → null.
 */
const KNOWN_MODELS = new Set([
    // Compiled-in defaults (kept in sync with inference provider defaults).
    'gemini-2.0-flash',
    'claude-haiku-4-5-20251001',
    'claude-haiku-4-5',
    // Dedicated knowledge-selection models (inference/src/knowledge.py).
    'gemini-2.0-flash',
    'claude-haiku-4-5-20251001',
]);
// Extend the closed model allowlist from the same environment variables the
// inference service reads, so an operator-configured model is still recognised
// without opening the field up to arbitrary external strings.
for (const envKey of [
    'GEMINI_MODEL_NAME', 'ANTHROPIC_MODEL_NAME',
    'RAG_LLM_MODEL_GEMINI', 'RAG_LLM_MODEL_ANTHROPIC',
]) {
    const v = process.env[envKey];
    if (typeof v === 'string' && v.trim()) KNOWN_MODELS.add(v.trim());
}
export const sanitizeModel = (raw) => {
    if (typeof raw !== 'string') return null;
    const candidate = raw.trim();
    return KNOWN_MODELS.has(candidate) ? candidate : null;
};

/**
 * `category` is a closed vocabulary from `inference/src/provider_errors.py`.
 * Restrict it to that allowlist so no free-form external string reaches an
 * alert. Unknown/poisoned values collapse to `'unknown'`.
 */
const KNOWN_ERROR_CATEGORIES = new Set([
    'rate_limit', 'auth', 'quota', 'timeout', 'network',
    'server', 'bad_request', 'blocked', 'unknown',
]);
export const sanitizeErrorCategory = (raw) => {
    if (typeof raw !== 'string') return 'unknown';
    const candidate = raw.trim();
    return KNOWN_ERROR_CATEGORIES.has(candidate) ? candidate : 'unknown';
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
            provider: sanitizeProvider(detail.provider),
            model: sanitizeModel(detail.model),
            phase: detail.phase || 'generation',
            providerStatusCode: detail.status_code ?? null,
            providerCode: sanitizeProviderCode(detail.provider_code),
            category: sanitizeErrorCategory(detail.category),
            retryable: !!detail.retryable,
            sessionId,
            userMessageHash,
            requestId,
        });
    }

    // Unstructured / legacy `detail: "..."` or empty body. We CANNOT prove
    // this came from an LLM provider — it may be an internal FastAPI 500 raised
    // before any provider call. Type it as a distinct InferenceInternalError so
    // it is classified as `internal_error` (not `provider_error`) and does not
    // trip a provider alert. Still normalized to a 502 upstream for the client.
    return new InferenceInternalError(DEFAULT_INFERENCE_ERROR_MESSAGE, {
        status: 502,
        providerStatusCode: Number.isFinite(inferenceStatus) ? inferenceStatus : null,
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

export const generateResponse = async (sessionId, chatbotType, text, provider = 'GEMINI', requestId = undefined, options = {}) => {
  // Optional caller-supplied AbortSignal for end-to-end client-disconnect
  // propagation (section 4.4/4.5). When the Express request/response emits a
  // disconnect, the controller aborts this signal; we then cancel the in-flight
  // inference fetch AND classify the failure as `client_disconnected` (not the
  // backend's own `timeout`). Absent → identical behaviour to before.
  const clientSignal = options.clientSignal || null;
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
    let result;
    // Bound the Node→inference call in time (spec: "Inference call exceeds its
    // budget"). We drive an AbortController from a timer rather than relying on
    // nginx's proxy_read_timeout so the BACKEND is the component that decides
    // the request is over — that lets us record a `timeout` outcome and return
    // a stable 504 instead of the connection silently vanishing at the proxy.
    //
    // Crucially the timer stays armed through the COMPLETE response — headers
    // AND body consumption (`response.json()`) — not merely until fetch
    // resolves headers. A provider can flush headers promptly and then stall
    // mid-body; clearing the timer in a fetch-only `finally` would let that
    // stall run unbounded past the configured budget. We only clear the timer
    // once the body is fully parsed or an error is mapped (single `finally`
    // wrapping the whole request/parse). Aborting the same controller also
    // aborts the in-flight body stream.
    const abortController = new AbortController();
    // Track WHY we aborted so the catch can pick the right typed error:
    // `timeout` (our timer fired) vs `client_disconnected` (caller's signal).
    let abortReason = null;
    const timeoutHandle = setTimeout(() => {
        abortReason = abortReason || 'timeout';
        abortController.abort();
    }, INFERENCE_REQUEST_TIMEOUT_MS);
    // Propagate a downstream client disconnect into the same abort so the fetch
    // and body stream are cancelled and the inference service sees the socket
    // close (task 4.4). If the signal is already aborted, abort immediately.
    const onClientAbort = () => {
        abortReason = abortReason || 'client_disconnected';
        abortController.abort();
    };
    if (clientSignal) {
        if (clientSignal.aborted) {
            onClientAbort();
        } else {
            clientSignal.addEventListener('abort', onClientAbort, { once: true });
        }
    }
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
        // Aborting this signal both fails the pending fetch AND closes the
        // underlying socket, which the FastAPI side detects as a client
        // disconnect so it can cancel the in-flight generation and release its
        // semaphore permit (task 4.4).
        signal: abortController.signal,
      });

      if (!inferenceResponse.ok) {
        // Body consumption on the non-OK path is STILL inside the timed/
        // abortable region. A provider can flush non-OK headers promptly and
        // then stall the error body past the budget; the timer then aborts the
        // stream and `response.json()` rejects with an AbortError. We must NOT
        // swallow that abort as an empty `{}` body (which would mis-map to a
        // typed InferenceInternalError 502 and never reach the timeout→504
        // classification below). Re-throw an abort so the outer catch maps it
        // to the correct typed error by `abortReason` (timeout/client_disconnected).
        // Only a genuine malformed/non-JSON error body (no abort) is treated as
        // empty and mapped by upstream status.
        let errorBody = {};
        try {
          errorBody = await inferenceResponse.json();
        } catch (bodyErr) {
          if (abortController.signal.aborted) throw bodyErr;
          errorBody = {};
        }
        throw buildInferenceError({
          inferenceStatus: inferenceResponse.status,
          body: errorBody,
          sessionId,
          userMessageHash,
          requestId,
        });
      }

      // Body consumption is STILL inside the timed/abortable region: a stalled
      // `response.json()` beyond the budget aborts the stream and rejects here.
      result = await inferenceResponse.json();
    } catch (fetchErr) {
      // Re-throw already-typed inference errors (e.g. a non-2xx mapped above)
      // untouched — they are not abort/transport faults.
      if (
        fetchErr instanceof InferenceProviderError ||
        fetchErr instanceof InferenceInternalError ||
        fetchErr instanceof InferenceTimeoutError ||
        fetchErr instanceof ClientDisconnectedError
      ) {
        throw fetchErr;
      }
      // Distinguish a timeout-abort, a client-disconnect-abort, and a genuine
      // transport failure. When our own abort fired (timer or client signal),
      // `fetch`/`response.json()` rejects with an AbortError; map it to the
      // typed error matching WHY we aborted, so a slow-provider timeout and a
      // vanished client stay distinguishable in metrics (spec: "Provider is
      // slow but does not error" and "Outcome is recorded even when the client
      // is gone").
      if (abortController.signal.aborted) {
        if (abortReason === 'client_disconnected') {
          throw new ClientDisconnectedError('Client disconnected before the reply was delivered.', {
            provider,
            phase: 'generation',
            sessionId,
            userMessageHash,
            requestId,
          });
        }
        throw new InferenceTimeoutError(DEFAULT_INFERENCE_ERROR_MESSAGE, {
          status: 504,
          provider,
          phase: 'generation',
          timeoutMs: INFERENCE_REQUEST_TIMEOUT_MS,
          sessionId,
          userMessageHash,
          requestId,
        });
      }
      // Transport-level failure reaching the Python inference service:
      // DNS resolution failure, ECONNREFUSED (inference down / restarting),
      // connection reset, TLS error, etc. There is NO provider response and
      // NO structured `detail.error_type === 'llm_provider_error'` here — the
      // request never reached an LLM provider. Classifying it as a provider
      // error would pollute the provider_error metric series and trip a
      // provider-specific Discord alert for what is really a Node↔inference
      // internal/upstream connectivity fault. Type it as InferenceInternalError
      // so it is classified `internal_error` (not `provider_error`). Still a
      // 502 so the iOS client sees the stable upstream-unavailable reply.
      throw new InferenceInternalError(DEFAULT_INFERENCE_ERROR_MESSAGE, {
        status: 502,
        provider,
        phase: 'generation',
        sessionId,
        userMessageHash,
        requestId,
      });
    } finally {
      // Clear the timer only now that the FULL response has been consumed (or
      // an error mapped): a fast/successful response does not leak a pending
      // handle, and a stalled body can no longer outrun the budget because the
      // timer was live for the whole request+parse window. Also detach the
      // client-abort listener so a later disconnect cannot abort a reused
      // controller.
      clearTimeout(timeoutHandle);
      if (clientSignal) clientSignal.removeEventListener('abort', onClientAbort);
    }

    // Attach observed end-to-end latency for downstream metadata storage.
    result.latencyMs = Date.now() - inferenceStartedAt;

    // Non-blocking RAG/selector degradation: surface as a Discord warning
    // alert with sanitized provider context. Never let the alert path
    // throw — the chat reply must still be returned to the client.
    if (result.selector_warning && typeof result.selector_warning === 'object') {
      try {
        const sw = result.selector_warning;
        // Sanitize category through the closed vocabulary BEFORE it keys the
        // alert summary, so an external/poisoned selector warning cannot inject
        // a free-form string even into the (already category-only) alert text.
        const category = sanitizeErrorCategory(sw.category);
        // NOTE: We deliberately do not interpolate sw.message into the alert
        // text. Even though the inference normalizer sanitizes it, keeping the
        // alert text keyed on `category` only guarantees no provider-supplied
        // string ever reaches the Discord webhook payload.
        discordAlert({
          level: 'warn',
          message: `LLM knowledge-selection degraded: ${selectorWarningSummary(category)}`,
          context: {
            errorCode: 'LLM_PROVIDER_ERROR',
            // provider/model/category are external, provider-controlled fields
            // on the selector warning — they must pass through the same closed
            // allowlists as the error path, NOT flow through raw. A poisoned
            // selector_warning previously leaked attacker-controlled provider/
            // model/category verbatim into the Discord context.
            provider: sanitizeProvider(sw.provider),
            model: sanitizeModel(sw.model),
            phase: 'knowledge_selection',
            category,
            providerStatusCode: sw.status_code ?? null,
            providerCode: sanitizeProviderCode(sw.provider_code),
            retryable: !!sw.retryable,
            sessionId,
            userMessageHash,
            // Correlation id so the selector-warning alert can be tied back to
            // the originating submission (task 1.4 alert-context requirement).
            ...(requestId ? { requestId } : {}),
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
  provider = 'GEMINI',
  options = {}
) => {
  const clientSignal = options.clientSignal || null;
  try {
    // Store the bot response (with token/model/latency metadata when available).
    //
    // Race closed here (OpenSpec 4.5): the client can disconnect in the narrow
    // window AFTER generateResponse resolved but WHILE this write is in flight.
    // chatService re-checks the signal before calling us, but that check cannot
    // cover the write itself. We therefore perform the MODEL insert + session
    // touch inside a single interactive transaction and re-read the disconnect
    // signal immediately before the transaction commits. If the client is gone,
    // we throw ClientDisconnectedError from inside the transaction: Prisma rolls
    // the whole unit back, so NO MODEL row is committed and the persisted
    // counter below is never reached. This is a genuine DB rollback within the
    // write window — not a compensating delete. A disconnect after the final
    // callback check can still leave a committed row; task 4.5 stays deferred.
    //
    // Residual (honest scope note): a disconnect that lands AFTER commit is out
    // of this window — the reply IS durably persisted at that point and is
    // correctly counted as persisted; distinguishing "persisted but undelivered
    // because the socket died post-commit" requires the section-6 message state
    // column and is explicitly deferred there. We do not claim to cover it.
    const metadata = buildResponseMetadata(response, provider);
    const message = await prisma.$transaction(async (tx) => {
      const created = await tx.message.create({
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

      // Update session timestamp for activity tracking (same unit of work so a
      // rollback leaves the session untouched too).
      await tx.chatSession.update({
        where: { sessionId },
        data: { updatedAt: new Date() }
      });

      // Final pre-commit disconnect check. Aborting here rolls back the insert.
      if (clientSignal && clientSignal.aborted) {
        throw new ClientDisconnectedError('Client disconnected before the reply was delivered.', {
          provider,
          sessionId,
          requestId: options.requestId,
        });
      }

      return created;
    });

    // WRITE #2 committed. Count the MODEL persist (spec 2.4 / "Orphans are
    // measurable"): user_persisted - model_persisted is the orphan delta.
    // Reached only when the transaction above committed, so a rolled-back
    // (disconnected) write is never counted as persisted.
    chatModelMessagesPersistedTotal.inc();

    console.log('Response stored successfully for session:', sessionId);
    return message;
  } catch (error) {
    // A client-disconnect rollback is an expected control-flow signal, not a
    // storage fault: re-throw it untouched (chatService/controller map it to
    // the `client_disconnected` outcome) and do not log it as an error.
    if (error instanceof ClientDisconnectedError) throw error;
    console.error('Error storing response:', error);
    throw error;
  }
};

export default {
  generateResponse,
  storeResponse,
};
