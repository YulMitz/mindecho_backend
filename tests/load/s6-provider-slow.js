// tests/load/s6-provider-slow.js
//
// OpenSpec change `improve-inference-availability-reliability`, task 3.3.
// S6 — Provider slow / timeout: the mock provider responds with high latency
// (30s / 90s / 180s tiers) so the backend's INFERENCE_REQUEST_TIMEOUT_MS
// budget and downstream cancellation (section 4) are exercised. Pass condition
// for the section-4 re-run: zero orphan delivered replies; every aborted
// request accounted as `timeout`.
//
// Set the tier on the mock provider container per run, e.g.:
//   MOCK_PROVIDER_LATENCY_MS=90000 (see README). LATENCY_TIER is echoed into
//   the log for the writeup.

import { sleep } from 'k6';
import { submitMessage, classify, checkAccepted, THINK_TIME_S } from './common.js';

const LATENCY_TIER = __ENV.LATENCY_TIER || 'unset';

export const options = {
    scenarios: {
        s6_provider_slow: {
            executor: 'constant-vus',
            vus: 20,
            duration: '10m',
        },
    },
    thresholds: {
        // Slow provider must not hang forever: the backend timeout should cap
        // request duration below the nginx read timeout.
        'http_req_duration': ['p(99)<200000'],
    },
};

export default function s6() {
    // Give k6 itself a long enough timeout to observe the backend's 504 rather
    // than aborting client-side first.
    const res = submitMessage({
        message: 'S6 provider-slow message',
        k6Params: { timeout: '240s' },
    });
    checkAccepted(res);
    // eslint-disable-next-line no-console
    console.log(`S6 tier=${LATENCY_TIER} outcome=${classify(res)} status=${res.status} dur=${res.timings.duration}`);
    sleep(THINK_TIME_S);
}
