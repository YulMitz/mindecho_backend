// tests/load/s8-duplicate-submit.js
//
// OpenSpec change `improve-inference-availability-reliability`, task 3.3.
// S8 — Duplicate submit: the same logical submission is sent twice, both
// (a) 2 seconds apart (completed-duplicate replay) and (b) concurrently
// (in-flight duplicate rejection). Exercises the idempotency path (section 5).
// Pass condition (section 5.7): zero duplicate USER rows and zero duplicate
// MODEL rows for a repeated key.
//
// Uses a shared clientMessageId per VU iteration as the idempotency key. The
// mock provider needs no fault injection for this scenario.

import http from 'k6/http';
import { sleep } from 'k6';
import {
    messagesPath,
    baseHeaders,
    classify,
    uuid,
    THINK_TIME_S,
} from './common.js';

export const options = {
    scenarios: {
        s8_duplicate_submit: {
            executor: 'constant-vus',
            vus: 20,
            duration: '10m',
        },
    },
};

function post(key, requestId) {
    const body = JSON.stringify({ message: 'S8 duplicate message', clientMessageId: key });
    return http.post(messagesPath(), body, { headers: baseHeaders(requestId) });
}

export default function s8() {
    // (a) Sequential duplicate, 2s apart → expect the second to replay (200)
    //     without a second inference call.
    const seqKey = uuid();
    const a1 = post(seqKey);
    sleep(2);
    const a2 = post(seqKey);
    // eslint-disable-next-line no-console
    console.log(`S8 seq key=${seqKey} first=${classify(a1)}/${a1.status} second=${classify(a2)}/${a2.status}`);

    // (b) Concurrent duplicate → expect exactly one to proceed and the other to
    //     be rejected as in-flight (409) or deduped.
    const conKey = uuid();
    const batch = http.batch([
        ['POST', messagesPath(), JSON.stringify({ message: 'S8 concurrent', clientMessageId: conKey }), { headers: baseHeaders() }],
        ['POST', messagesPath(), JSON.stringify({ message: 'S8 concurrent', clientMessageId: conKey }), { headers: baseHeaders() }],
    ]);
    // eslint-disable-next-line no-console
    console.log(`S8 con key=${conKey} r0=${classify(batch[0])}/${batch[0].status} r1=${classify(batch[1])}/${batch[1].status}`);

    sleep(THINK_TIME_S);
}
