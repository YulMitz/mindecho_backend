// tests/load/s5-provider-5xx.js
//
// OpenSpec change `improve-inference-availability-reliability`, task 3.3.
// S5 — Provider 5xx: the mock provider injects HTTP 5xx (server_error) at a
// configured rate at target load. Feeds the S5 baseline used by the section-8
// D10 fallback gate.
//
// Enable injection on the mock provider container:
//   MOCK_PROVIDER_RATE_5XX=0.3 MOCK_PROVIDER_STATUS_5XX=503 (see README).

import { sleep } from 'k6';
import { submitMessage, classify, checkAccepted, THINK_TIME_S } from './common.js';

export const options = {
    scenarios: {
        s5_provider_5xx: {
            executor: 'constant-vus',
            vus: 100,
            duration: '10m',
        },
    },
    thresholds: {
        http_req_failed: ['rate<0.50'],
    },
};

export default function s5() {
    const res = submitMessage({ message: 'S5 provider-5xx message' });
    checkAccepted(res);
    // eslint-disable-next-line no-console
    console.log(`S5 outcome=${classify(res)} status=${res.status}`);
    sleep(THINK_TIME_S);
}
