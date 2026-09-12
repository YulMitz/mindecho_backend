import { EventEmitter } from 'node:events';
import { beforeAll, describe, expect, test } from 'vitest';
import { createRequest, createResponse } from 'node-mocks-http';
import app from '../src/app.js';

// OpenSpec change `improve-inference-availability-reliability`, task 2.2.
// The internal metrics endpoint must be reachable at `/metrics` and must NOT
// be mounted under the public `/api/` path (nginx proxies `/api/` only).
beforeAll(() => {
    process.env.NODE_ENV = 'test';
    process.env.GEMINI_API_KEY='***';
});

const executeRequest = async (options) => {
    const req = createRequest(options);
    const res = createResponse({ eventEmitter: EventEmitter });
    return new Promise((resolve, reject) => {
        res.on('end', () => resolve(res));
        res.on('error', reject);
        app.handle(req, res);
    });
};

describe('internal metrics endpoint (task 2.2)', () => {
    test('GET /metrics exposes Prometheus exposition', async () => {
        const res = await executeRequest({ method: 'GET', url: '/metrics' });
        expect(res.statusCode).toBe(200);
        expect(res.getHeader('Content-Type')).toMatch(/text\/plain/);
        expect(res._getData()).toContain('chat_messages_submitted_total');
    });

    test('metrics route is registered outside the public /api namespace', () => {
        // Inspect the Express router stack directly rather than dispatching an
        // unmatched request (node-mocks-http cannot drive Express's 404
        // finalhandler cleanly). A `/metrics` GET route must exist, and no
        // route/mount may sit under `/api/metrics`.
        const layers = app.router?.stack || app._router?.stack || [];
        const paths = [];
        for (const layer of layers) {
            if (layer.route?.path) paths.push(String(layer.route.path));
            else if (layer.regexp) paths.push(String(layer.regexp));
        }
        const hasMetrics = layers.some(
            (l) => l.route?.path === '/metrics' && l.route?.methods?.get
        );
        expect(hasMetrics).toBe(true);
        // No mounted router or route path may live under /api/metrics.
        const leaksUnderApi = paths.some((p) => /\/api\\?\/metrics/.test(p));
        expect(leaksUnderApi).toBe(false);
    });
});
