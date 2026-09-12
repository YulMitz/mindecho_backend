/**
 * src/middleware/requestId.js
 *
 * OpenSpec change `improve-inference-availability-reliability`, section 1
 * (correlation id). Attaches a stable request correlation id to every
 * request so a single user submission can be traced end-to-end across the
 * Node backend, the Python inference service, logs, and metrics exemplars.
 *
 * Behaviour:
 *   - If the inbound request carries a syntactically valid `X-Request-Id`
 *     header, that value is adopted verbatim (spec: "Inbound correlation id
 *     is honoured"). "Valid" is a conservative shape: a UUID or a bounded
 *     URL-safe opaque token, so a client's existing trace id survives but a
 *     junk/huge/unsafe header cannot poison logs or downstream headers.
 *   - Otherwise a fresh UUIDv4 is generated (spec: "Correlation id generated
 *     at the edge").
 *   - The resolved id is stored on `req.requestId` and echoed on the
 *     `X-Request-Id` response header (spec: "Correlation id is returned to
 *     the client").
 *
 * Mount this before the routes in the Express app bootstrap.
 */
import crypto from 'node:crypto';

// UUID (any version) OR a bounded URL-safe opaque token. Built from strings
// via RegExp so the literals stay simple. Deliberately strict so an
// attacker-controlled header cannot inject control chars or unbounded length
// into logs / outbound headers.
const UUID_RE = new RegExp(
    '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$',
    'i',
);
const OPAQUE_TOKEN_RE = new RegExp('^[A-Za-z0-9._~-]{8,128}$');

/**
 * Return true if the value is a syntactically acceptable correlation id,
 * either a canonical UUID or a bounded URL-safe opaque token.
 */
export const isValidRequestId = (value) => {
    if (typeof value !== 'string') return false;
    const v = value.trim();
    if (!v) return false;
    return UUID_RE.test(v) || OPAQUE_TOKEN_RE.test(v);
};

export const requestId = (req, res, next) => {
    const inbound = req.get ? req.get('X-Request-Id') : req.headers?.['x-request-id'];
    const id = isValidRequestId(inbound) ? inbound.trim() : crypto.randomUUID();
    req.requestId = id;
    res.setHeader('X-Request-Id', id);
    next();
};

export default requestId;
