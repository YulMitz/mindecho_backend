// tests/load/s2-target.js
//
// OpenSpec change `improve-inference-availability-reliability`, task 3.3.
// S2 — Target load: 100 sessions, 1 message / 30s, 10 minutes. This is the
// 100-concurrent-session target. Pass condition (spec §"Target load pass
// condition"): submitted and completed counts reconcile and no submission is
// left without a terminal outcome.
//
// Mock provider config: no fault injection.

import { sleep } from 'k6';
import { submitMessage, classify, checkAccepted, THINK_TIME_S } from './common.js';

export const options = {
    scenarios: {
        s2_target: {
            executor: 'constant-vus',
            vus: 100,
            duration: '10m',
        },
    },
    thresholds: {
        http_req_failed: ['rate<0.05'],
    },
};

export default function s2() {
    const res = submitMessage({ message: 'S2 target-load message' });
    checkAccepted(res);
    // eslint-disable-next-line no-console
    console.log(`S2 outcome=${classify(res)} status=${res.status}`);
    sleep(THINK_TIME_S);
}
