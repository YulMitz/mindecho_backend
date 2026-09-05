/**
 * tests/load/mock-provider/injector.js
 *
 * OpenSpec change `improve-inference-availability-reliability`, task 3.1.
 *
 * Deterministic fault-injection core for the load-harness mock provider.
 * Pure, dependency-free, and separately unit-testable so a fixed seed yields
 * a reproducible sequence of inject/pass decisions (spec: "deterministic
 * seeding so runs are comparable").
 *
 * A mulberry32 PRNG gives a fast, seedable uniform stream. `decide()` returns
 * the fault to inject for the next request (or null to pass through) using the
 * configured 429/5xx rates. Latency is returned alongside so the HTTP server
 * can sleep before responding.
 */

'use strict';

/** mulberry32 — tiny seeded PRNG returning floats in [0, 1). */
export function mulberry32(seed) {
    let a = seed >>> 0;
    return function next() {
        a |= 0;
        a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/**
 * Build an injector from a config object.
 *
 * config:
 *   seed              integer PRNG seed (default 1)
 *   rate429           P(inject HTTP 429) in [0, 1] (default 0)
 *   rate5xx           P(inject HTTP 5xx) in [0, 1] (default 0)
 *   status5xx         which 5xx to inject (default 503)
 *   latencyMs         fixed base latency added to every response (default 0)
 *   latencyJitterMs   uniform extra latency in [0, jitter) (default 0)
 *
 * 429 is evaluated before 5xx, so their probabilities are disjoint slices of
 * the same uniform draw and never exceed 1 combined by construction.
 */
export function createInjector(config = {}) {
    const seed = Number.isFinite(config.seed) ? config.seed : 1;
    const rate429 = clamp01(config.rate429);
    const rate5xx = clamp01(config.rate5xx);
    const status5xx = Number.isFinite(config.status5xx) ? config.status5xx : 503;
    const latencyMs = Math.max(0, config.latencyMs || 0);
    const latencyJitterMs = Math.max(0, config.latencyJitterMs || 0);
    const rand = mulberry32(seed);

    return {
        /**
         * Decide the outcome for the next request.
         * @returns {{ fault: null|'rate_limit'|'server_error', status: number, latencyMs: number }}
         */
        decide() {
            const draw = rand();
            let fault = null;
            let status = 200;
            if (draw < rate429) {
                fault = 'rate_limit';
                status = 429;
            } else if (draw < rate429 + rate5xx) {
                fault = 'server_error';
                status = status5xx;
            }
            const latency = latencyMs + (latencyJitterMs ? rand() * latencyJitterMs : 0);
            return { fault, status, latencyMs: latency };
        },
    };
}

function clamp01(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return 0;
    if (n < 0) return 0;
    if (n > 1) return 1;
    return n;
}

