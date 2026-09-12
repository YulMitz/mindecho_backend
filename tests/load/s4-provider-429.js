// tests/load/s4-provider-429.js
//
// OpenSpec change `improve-inference-availability-reliability`, task 3.3.
// S4 — Provider 429: the mock provider injects HTTP 429 (rate_limit) at a
// configured rate while the backend runs at target load. Feeds the S4 baseline
// used by the section-8 D10 fallback gate (post-retry final failure rate).
//
// Enable injection on the mock provider container:
//   MOCK_PROVIDER_RATE_429=0.3 (see README).

import { sleep } from 'k6';
import { submitMessage, classify, checkAccepted, THINK_TIME_S } from './common.js';

export const options = {
    scenarios: {
        s4_provider_429: {
            executor: 'constant-vus',
            vus: 100,
            duration: '10m',
        },
    },
    thresholds: {
        // Provider 429 should be absorbed by retries; surface the final rate in
        // the writeup rather than failing the run.
        http_req_failed: ['rate<0.50'],
    },
};

export default function s4() {
    const res = submitMessage({ message: 'S4 provider-429 message' });
    checkAccepted(res);
    // eslint-disable-next-line no-console
    console.log(`S4 outcome=${classify(res)} status=${res.status}`);
    sleep(THINK_TIME_S);
}
