// tests/load/s3-overload-ramp.js
//
// OpenSpec change `improve-inference-availability-reliability`, task 3.3.
// S3 — Overload ramp: ramp concurrency from 100 to 300 sessions to push past
// the effective admission ceiling. Pass condition (spec §"Overload pass
// condition"): excess requests are rejected as `overloaded` (HTTP 503 with
// Retry-After) within the admission wait budget rather than hanging until the
// nginx read timeout.
//
// Mock provider config: no fault injection (overload is a backend/admission
// property, not a provider fault).

import { sleep } from 'k6';
import { submitMessage, classify, checkAccepted, THINK_TIME_S } from './common.js';

export const options = {
    scenarios: {
        s3_overload_ramp: {
            executor: 'ramping-vus',
            startVUs: 100,
            stages: [
                { duration: '2m', target: 100 },
                { duration: '4m', target: 300 },
                { duration: '2m', target: 300 },
            ],
            gracefulRampDown: '30s',
        },
    },
    thresholds: {
        // Overload must be fast rejection, not a hang: cap the tail latency.
        'http_req_duration{expected_response:true}': ['p(95)<10000'],
    },
};

export default function s3() {
    const res = submitMessage({ message: 'S3 overload-ramp message' });
    checkAccepted(res);
    // eslint-disable-next-line no-console
    console.log(`S3 outcome=${classify(res)} status=${res.status} retryAfter=${res.headers['Retry-After'] || ''}`);
    sleep(THINK_TIME_S);
}
