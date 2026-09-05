/**
 * src/middleware/errorHandler.js
 *
 * Centralized Express error handler. Logs to stderr (so the log-rotator
 * captures it) and forwards 5xx errors to Discord via discordAlert().
 *
 * Plug in last: `app.use(errorHandler)`.
 */
import { discordAlert } from '../utils/alert.js';
import { sanitizeProviderCode } from '../utils/llm.js';

/**
 * Whitelisted fields lifted off a typed LLM/inference error onto the
 * Discord alert context. Anything not in this list (full prompts, raw
 * provider payloads, message content, auth headers) MUST stay out.
 */
const buildProviderErrorContext = (err) => {
    if (!err || err.code !== 'LLM_PROVIDER_ERROR') return null;
    const ctx = {
        errorCode: err.code,
        provider: err.provider || null,
        model: err.model || null,
        phase: err.phase || null,
        category: err.category || null,
        providerStatusCode: err.providerStatusCode ?? null,
        providerCode: sanitizeProviderCode(err.providerCode),
        retryable: !!err.retryable,
    };
    if (err.sessionId) ctx.sessionId = err.sessionId;
    if (err.userMessageHash) ctx.userMessageHash = err.userMessageHash;
    if (err.requestId) ctx.requestId = err.requestId;
    if (err.safeMessage) ctx.safeMessage = err.safeMessage;
    return ctx;
};

export const errorHandler = (err, req, res, next) => {
    // eslint-disable-next-line no-unused-vars
    const status = err?.status || err?.statusCode || 500;

    // Correlation id for this request: the middleware-assigned id is the
    // authoritative source; fall back to any id carried on a typed error.
    const requestId = req?.requestId || err?.requestId || null;

    // Always log -- file/Docker capture this.
    // eslint-disable-next-line no-console
    console.error(
        `[error] ${req.method} ${req.originalUrl || req.url} → ${status}` +
            (requestId ? ` [req ${requestId}]` : ''),
        err?.stack || err?.message || err,
    );

    if (status >= 500) {
        const providerContext = buildProviderErrorContext(err);
        const baseContext = {
            userId: req.user?.userId || req.user?.id || null,
            ip: req.ip,
        };
        if (requestId) baseContext.requestId = requestId;

        // Fire-and-forget; alerter is internally safe.
        discordAlert({
            level: 'error',
            message: `${req.method} ${req.originalUrl || req.url} → ${status}: ${err?.message || 'unknown error'}`,
            error: err,
            context: providerContext ? { ...baseContext, ...providerContext } : baseContext,
        });
    }

    if (res.headersSent) return next(err);

    // Typed LLM/inference errors expose a stable client-safe message via
    // `safeMessage`; never echo provider internals to the API client.
    const isProviderError = err?.code === 'LLM_PROVIDER_ERROR';
    const clientMessage = isProviderError
        ? (err.safeMessage || 'The AI provider is temporarily unavailable. Please try again shortly.')
        : (status >= 500 ? 'Something went wrong!' : err?.message || 'Request failed');

    const responseBody = {
        message: clientMessage,
        error: process.env.NODE_ENV === 'production' ? {} : err?.stack,
    };
    // Include the correlation id in every error body so a client bug report
    // can be tied back to server-side logs and metrics (spec: "Correlation
    // id is returned to the client").
    if (requestId) responseBody.requestId = requestId;

    res.status(status).json(responseBody);
};

export default errorHandler;
