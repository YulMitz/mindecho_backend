// tests/load/s1-normal.js
//
// OpenSpec change `improve-inference-availability-reliability`, task 3.3.
// S1 — Normal load: 20 sessions, 1 message / 30s, 10 minutes. Establishes the
// low-water reference for the submitted-vs-completed reconciliation baseline.
//
// Mock provider config: no fault injection (MOCK_PROVIDER_RATE_* = 0).
// Run: see tests/load/README.md.

import { sleep } from 'k6';
import { submitMessage, classify, checkAccepted, THINK_TIME_S } from './common.js';

export const options = {
    scenarios: {
        s1_normal: {
            executor: 'constant-vus',
            vus: 20,
            duration: '10m',
        },
    },
    thresholds: {
        // Reconciliation is asserted in the writeup; keep a soft latency guard.
        http_req_failed: ['rate<0.05'],
    },
};

export default function s1() {
    const res = submitMessage({ message: 'S1 normal-load message' });
    checkAccepted(res);
    // eslint-disable-next-line no-console
    console.log(`S1 outcome=${classify(res)} status=${res.status}`);
    sleep(THINK_TIME_S);
}
