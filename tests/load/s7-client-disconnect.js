// tests/load/s7-client-disconnect.js
//
// OpenSpec change `improve-inference-availability-reliability`, task 3.3.
// S7 — Client disconnect at 60s + resend: the client aborts the in-flight
// submission at ~60s (k6 request timeout) then resends. Exercises the
// downstream-cancellation path (section 4.4): the semaphore permit must be
// released on disconnect rather than held to completion, and no MODEL reply
// may be stored as delivered for the aborted submission.
//
// Pair with a slow mock provider so the request is still in flight at 60s:
//   MOCK_PROVIDER_LATENCY_MS=180000 (see README).

import { sleep } from 'k6';
import { submitMessage, classify, uuid, THINK_TIME_S } from './common.js';

export const options = {
    scenarios: {
        s7_client_disconnect: {
            executor: 'constant-vus',
            vus: 20,
            duration: '10m',
        },
    },
};

export default function s7() {
    const key = uuid();
    // First attempt: abort at ~60s by capping the k6 client timeout.
    const first = submitMessage({
        message: 'S7 disconnect message',
        extraBody: { clientMessageId: key },
        k6Params: { timeout: '60s' },
    });
    // eslint-disable-next-line no-console
    console.log(`S7 first key=${key} outcome=${classify(first)} status=${first.status} err=${first.error_code || ''}`);

    // Resend the same logical submission after a short pause.
    sleep(2);
    const resend = submitMessage({
        message: 'S7 disconnect message',
        extraBody: { clientMessageId: key },
        k6Params: { timeout: '240s' },
    });
    // eslint-disable-next-line no-console
    console.log(`S7 resend key=${key} outcome=${classify(resend)} status=${resend.status}`);

    sleep(THINK_TIME_S);
}
