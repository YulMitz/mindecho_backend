import { describe, test, expect } from 'vitest';

// OpenSpec change `improve-inference-availability-reliability`, task 3.1.
// The mock provider's fault injector must honour the configured injection
// rate for a fixed seed (deterministic, reproducible runs).
import { createInjector, mulberry32 } from './mock-provider/injector.js';

describe('mock provider fault injector (task 3.1)', () => {
    test('same seed yields an identical decision sequence', () => {
        const a = createInjector({ seed: 42, rate5xx: 0.3 });
        const b = createInjector({ seed: 42, rate5xx: 0.3 });
        const seqA = Array.from({ length: 50 }, () => a.decide().fault);
        const seqB = Array.from({ length: 50 }, () => b.decide().fault);
        expect(seqA).toEqual(seqB);
    });

    test('injection rate is approximately honoured over many draws', () => {
        const N = 20000;
        const inj = createInjector({ seed: 7, rate5xx: 0.2 });
        let faults = 0;
        for (let i = 0; i < N; i += 1) {
            if (inj.decide().fault === 'server_error') faults += 1;
        }
        const observed = faults / N;
        // Uniform PRNG: observed rate must be within a tight band of 0.2.
        expect(observed).toBeGreaterThan(0.18);
        expect(observed).toBeLessThan(0.22);
    });

    test('429 and 5xx are disjoint slices of the same draw', () => {
        const inj = createInjector({ seed: 3, rate429: 0.1, rate5xx: 0.1 });
        const counts = { rate_limit: 0, server_error: 0, pass: 0 };
        for (let i = 0; i < 10000; i += 1) {
            const f = inj.decide().fault;
            counts[f || 'pass'] += 1;
        }
        // Both fault types occur, and passes dominate (~0.8).
        expect(counts.rate_limit).toBeGreaterThan(0);
        expect(counts.server_error).toBeGreaterThan(0);
        expect(counts.pass / 10000).toBeGreaterThan(0.75);
    });

    test('zero rates never inject', () => {
        const inj = createInjector({ seed: 1 });
        for (let i = 0; i < 1000; i += 1) {
            expect(inj.decide().fault).toBeNull();
        }
    });

    test('latency includes base plus bounded jitter', () => {
        const inj = createInjector({ seed: 1, latencyMs: 100, latencyJitterMs: 50 });
        for (let i = 0; i < 500; i += 1) {
            const { latencyMs } = inj.decide();
            expect(latencyMs).toBeGreaterThanOrEqual(100);
            expect(latencyMs).toBeLessThan(150);
        }
    });

    test('mulberry32 is a stable stream for a seed', () => {
        const r = mulberry32(123);
        const first = [r(), r(), r()];
        const r2 = mulberry32(123);
        expect([r2(), r2(), r2()]).toEqual(first);
    });
});
