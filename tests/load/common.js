// tests/load/common.js
//
// OpenSpec change `improve-inference-availability-reliability`, task 3.3.
//
// Shared helpers for the k6 load scenarios (S1–S8). These scripts drive the
// backend chat submission endpoint against the docker-compose.test.yml stack
// with the mock provider enabled (the `load` profile). They NEVER use live
// provider keys — the mock provider injects latency/429/5xx deterministically
// (see tests/load/mock-provider/).
//
// Config via env vars (pass with `k6 run -e NAME=value`):
//   BASE_URL          backend base URL (default http://localhost:3000)
//   AUTH_TOKEN        bearer token for `authenticate` middleware (required to
//                     exercise the real path; without it requests 401 and the
//                     run only measures rejection handling)
//   SESSION_ID        single chat session id (back-compat / smoke). For the
//                     multi-session scenarios (S1=20, S2=100) prefer
//                     SESSION_IDS below so each VU posts to its own session.
//   SESSION_IDS       comma-separated list of seeded session ids. Each VU is
//                     assigned one id by its __VU index (round-robin), so S1
//                     drives 20 distinct sessions and S2 drives 100 — matching
//                     the documented scenarios instead of hammering one row.
//                     Falls back to SESSION_ID when unset.
//   THINK_TIME_S      per-session cadence in seconds (default 30 per spec)
//
// Every scenario tags requests with a unique X-Request-Id so the submitted-vs-
// completed reconciliation in the baseline can trace individual submissions.

import http from 'k6/http';
import { check } from 'k6';
import exec from 'k6/execution';

export const BASE_URL = __ENV.BASE_URL || 'http://localhost:3000';
export const AUTH_TOKEN = __ENV.AUTH_TOKEN || '';
export const SESSION_ID = __ENV.SESSION_ID || '';
// Parsed list of seeded session ids (SESSION_IDS takes precedence; falls back
// to the single SESSION_ID). Empty entries are dropped so a trailing comma is
// harmless.
export const SESSION_IDS = (__ENV.SESSION_IDS || SESSION_ID)
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
export const THINK_TIME_S = Number(__ENV.THINK_TIME_S || 30);

// Distinct session id for the current VU. k6's `exec.vu.idInTest` is a stable
// 1-based global VU index, so VU N maps to session N (round-robin if fewer
// ids than VUs were seeded). This is what makes S1 drive 20 distinct sessions
// and S2 drive 100 instead of every VU sharing one SESSION_ID.
export function sessionForVU() {
    if (SESSION_IDS.length === 0) return SESSION_ID;
    const idx = (exec.vu.idInTest - 1) % SESSION_IDS.length;
    return SESSION_IDS[idx];
}

// A message endpoint path built from the seeded session id. When no explicit
// sessionId is passed, uses the current VU's assigned session.
export function messagesPath(sessionId) {
    return `${BASE_URL}/api/chat/sessions/${sessionId || sessionForVU()}/messages`;
}

// RFC4122-ish v4 uuid using k6's crypto-free environment. Good enough for a
// correlation id; not used for security.
export function uuid() {
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
        const r = (Math.random() * 16) | 0;
        const v = c === 'x' ? r : (r & 0x3) | 0x8;
        return v.toString(16);
    });
}

export function baseHeaders(requestId) {
    const h = {
        'Content-Type': 'application/json',
        'X-Request-Id': requestId || uuid(),
    };
    if (AUTH_TOKEN) h.Authorization = `Bearer ${AUTH_TOKEN}`;
    return h;
}

// Submit one chat message. `extraBody` merges into the JSON body so scenarios
// can add e.g. clientMessageId for the duplicate-submission tests.
export function submitMessage(params = {}) {
    const { sessionId, message, extraBody, requestId, k6Params } = params;
    const body = JSON.stringify({
        message: message || 'load-test message',
        ...(extraBody || {}),
    });
    const res = http.post(messagesPath(sessionId), body, {
        headers: baseHeaders(requestId),
        ...(k6Params || {}),
    });
    return res;
}

// Classify a response into the outcome vocabulary the backend emits so the
// baseline writeup can reconcile submitted vs completed without scraping
// /metrics for every request.
export function classify(res) {
    if (res.error_code) return 'client_error_or_timeout';
    switch (res.status) {
        case 200:
        case 201:
            return 'delivered';
        case 409:
            return 'duplicate';
        case 503:
            return 'overloaded';
        case 504:
            return 'timeout';
        case 401:
        case 403:
            return 'unauthorized';
        default:
            return `http_${res.status}`;
    }
}

export function checkAccepted(res) {
    return check(res, {
        'status is a defined outcome': (r) =>
            [200, 201, 401, 403, 409, 503, 504].includes(r.status),
    });
}
