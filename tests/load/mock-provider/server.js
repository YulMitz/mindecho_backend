/**
 * tests/load/mock-provider/server.js
 *
 * OpenSpec change `improve-inference-availability-reliability`, task 3.1/3.2.
 *
 * A zero-dependency HTTP mock of the **Anthropic Messages API** (`POST
 * /v1/messages`) for the load harness. It sits at the PROVIDER boundary,
 * BEHIND the real inference service: the test compose points the inference
 * Anthropic client at this server via `ANTHROPIC_BASE_URL`, so a load request
 * still traverses the real request path
 *
 *     k6 → backend (/api/chat/.../messages)
 *        → inference /generate  (semaphore, retry, cancel, metrics, request-id)
 *        → THIS mock (outbound provider call only)
 *
 * exercising the section 1–3 instrumentation instead of replacing it. It
 * NEVER calls a live provider. Behaviour is controlled by env vars so
 * `docker-compose.test.yml` can select and tune it:
 *
 *   MOCK_PROVIDER_PORT       listen port (default 9099)
 *   MOCK_PROVIDER_SEED       PRNG seed for deterministic injection (default 1)
 *   MOCK_PROVIDER_RATE_429   P(HTTP 429) in [0,1] (default 0)
 *   MOCK_PROVIDER_RATE_5XX   P(HTTP 5xx) in [0,1] (default 0)
 *   MOCK_PROVIDER_STATUS_5XX which 5xx to inject (default 503)
 *   MOCK_PROVIDER_LATENCY_MS fixed base latency per response (default 0)
 *   MOCK_PROVIDER_JITTER_MS  uniform extra latency in [0, jitter) (default 0)
 *
 * Endpoints:
 *   GET  /health      → { status: 'ok' }  (never faulted)
 *   POST /v1/messages → an Anthropic Messages API success body on success, or
 *                       an injected 429 / 5xx (Anthropic error envelope) per
 *                       the configured rates. Retriable statuses drive the
 *                       inference tenacity retry path; 429 carries Retry-After.
 *
 * The X-Request-Id header is echoed back so the harness can trace requests.
 */

'use strict';

import http from 'node:http';
import { createInjector } from './injector.js';

const num = (v, d) => (v === undefined || v === '' || Number.isNaN(Number(v)) ? d : Number(v));

const config = {
    seed: num(process.env.MOCK_PROVIDER_SEED, 1),
    rate429: num(process.env.MOCK_PROVIDER_RATE_429, 0),
    rate5xx: num(process.env.MOCK_PROVIDER_RATE_5XX, 0),
    status5xx: num(process.env.MOCK_PROVIDER_STATUS_5XX, 503),
    latencyMs: num(process.env.MOCK_PROVIDER_LATENCY_MS, 0),
    latencyJitterMs: num(process.env.MOCK_PROVIDER_JITTER_MS, 0),
};
const PORT = num(process.env.MOCK_PROVIDER_PORT, 9099);

const injector = createInjector(config);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const server = http.createServer(async (req, res) => {
    const rid = req.headers['x-request-id'];
    if (rid) res.setHeader('X-Request-Id', rid);

    if (req.method === 'GET' && req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ status: 'ok' }));
    }

    if (req.method === 'POST' && req.url === '/v1/messages') {
        // Drain the body (we don't need its content, but must consume it).
        for await (const _chunk of req) { /* discard */ }

        const { fault, status, latencyMs } = injector.decide();
        if (latencyMs > 0) await sleep(latencyMs);

        if (fault) {
            // Anthropic error envelope so the inference SDK surfaces an
            // APIStatusError with .status_code, driving retry_utils' transient
            // retry path (429/5xx ∈ _TRANSIENT_STATUSES). 429 carries a
            // Retry-After header like the real API.
            const headers = { 'Content-Type': 'application/json' };
            if (status === 429) headers['Retry-After'] = '1';
            res.writeHead(status, headers);
            return res.end(
                JSON.stringify({
                    type: 'error',
                    error: {
                        type: fault === 'rate_limit' ? 'rate_limit_error' : 'api_error',
                        message: `mock provider injected ${status}`,
                    },
                })
            );
        }

        // Minimal Anthropic Messages API success body. The inference Anthropic
        // provider reads `content[0].text` and `usage.{input,output}_tokens`.
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(
            JSON.stringify({
                id: 'msg_mock',
                type: 'message',
                role: 'assistant',
                model: 'mock-model',
                content: [{ type: 'text', text: 'mock reply' }],
                stop_reason: 'end_turn',
                usage: { input_tokens: 0, output_tokens: 2 },
            })
        );
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
});

server.listen(PORT, () => {
    // eslint-disable-next-line no-console
    console.log(
        `mock-provider listening on :${PORT} ` +
            `(seed=${config.seed} rate429=${config.rate429} rate5xx=${config.rate5xx} ` +
            `latencyMs=${config.latencyMs} jitterMs=${config.latencyJitterMs})`
    );
});

export { server };
