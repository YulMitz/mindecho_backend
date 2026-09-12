/**
 * OpenSpec change `improve-inference-availability-reliability`, section 4,
 * tasks 4.4/4.5 — END-TO-END client-disconnect regression.
 *
 * Unlike `tests/chat-disconnect.test.js` (which mocks the entire chatService
 * and therefore cannot detect a regression in the service→inference bridge),
 * this test drives the REAL path:
 *
 *     chatController.sendSessionMessage
 *        → real chatService.sendMessage
 *        → real llm.generateResponse
 *        → fetch (mocked infra)
 *
 * Only infrastructure is mocked: Prisma (../config/database.js), the outbound
 * fetch, the metrics registry, and the Discord alert. The controller's own
 * AbortController is threaded through the real service into the real
 * generateResponse; a mid-flight response close must abort the fetch signal,
 * record exactly one `client_disconnected` completion, forward nothing to the
 * error handler, raise no provider alert, and persist NO MODEL row.
 *
 * REGRESSION GUARD: if chatService stops forwarding `options.clientSignal` to
 * generateResponse, the abort never reaches the fetch, the mocked fetch stays
 * pending forever, `sendMessage` never resolves, and this test fails by
 * timeout. The explicit `fetchSignal.aborted` assertion pins the same
 * property deterministically.
 */
import { vi, describe, test, expect, beforeEach, afterEach } from 'vitest';
import { createRequest, createResponse } from 'node-mocks-http';
import { EventEmitter } from 'node:events';

// ─── Prisma mock (shared by chatService + generateResponse via database.js) ──
const prismaStubs = vi.hoisted(() => {
    const stubs = {
        chatSession: {
            findFirst: vi.fn(),
            findUnique: vi.fn(),
            update: vi.fn(),
        },
        message: {
            count: vi.fn(),
            create: vi.fn(),
            findMany: vi.fn(),
        },
    };
    // storeResponse writes the MODEL row inside an interactive transaction
    // (OpenSpec 4.5). Default: run the callback against the same stubs. Tests
    // that need to gate the MODEL write override $transaction per-case.
    stubs.$transaction = vi.fn(async (cb) => cb(stubs));
    return stubs;
});
vi.mock('../src/config/database.js', () => ({
    __esModule: true,
    default: prismaStubs,
    prisma: prismaStubs,
    connectDatabase: vi.fn(),
    closeDatabaseConnections: vi.fn(),
}));

// ─── Discord alert mock (must never fire on a clean disconnect) ──────────────
const alertMock = vi.hoisted(() => ({ discordAlert: vi.fn(() => Promise.resolve()) }));
vi.mock('../src/utils/alert.js', () => ({
    discordAlert: alertMock.discordAlert,
    default: alertMock.discordAlert,
}));

// ─── Metrics mock: covers BOTH controller and llm.js counters ────────────────
const metricsMock = vi.hoisted(() => ({
    chatMessagesSubmittedTotal: { inc: vi.fn() },
    chatMessagesCompletedTotal: { inc: vi.fn() },
    chatE2eLatencySeconds: { startTimer: vi.fn(() => vi.fn()) },
    chatUserMessagesPersistedTotal: { inc: vi.fn() },
    chatModelMessagesPersistedTotal: { inc: vi.fn() },
}));
vi.mock('../src/middleware/metrics.js', () => metricsMock);

import { sendSessionMessage } from '../src/controllers/chatController.js';

const session = {
    id: 'abc',
    sessionId: 'sid-1',
    userId: 'u1',
    chatbotType: 'CBT',
    provider: 'GEMINI',
    isActive: true,
    updatedAt: new Date(Date.now() - 5 * 60 * 1000),
};

beforeEach(() => {
    vi.clearAllMocks();
    metricsMock.chatE2eLatencySeconds.startTimer.mockReturnValue(vi.fn());
    // chatService.sendMessage → chatSession.findFirst
    prismaStubs.chatSession.findFirst.mockResolvedValue(session);
    // generateResponse → chatSession.findUnique + history
    prismaStubs.chatSession.findUnique.mockResolvedValue(session);
    prismaStubs.message.count.mockResolvedValue(0);
    prismaStubs.message.findMany.mockResolvedValue([]);
    prismaStubs.message.create.mockResolvedValue({ id: 'm-user' });
});

afterEach(() => {
    vi.restoreAllMocks();
});

const makeReqRes = () => {
    const req = createRequest({
        method: 'POST',
        url: '/api/chat/sessions/abc/messages',
        params: { id: 'abc' },
        body: { message: 'hi' },
    });
    req.user = { userId: 'u1' };
    req.requestId = '99999999-8888-4777-8666-555555555555';
    const res = createResponse({ eventEmitter: EventEmitter });
    return { req, res };
};

describe('client disconnect — controller → real chatService → real generateResponse (task 4.4/4.5)', () => {
    test(
        'a mid-flight disconnect (< 90s budget) aborts the fetch, records one client_disconnected, no MODEL persist, no forward, no alert',
        async () => {
            const { req, res } = makeReqRes();

            // Capture the fetch signal so we can prove the disconnect actually
            // reached the outbound provider call. The provider "would still be
            // working" — the fetch stays pending until its signal aborts, at
            // which point it rejects like undici (AbortError). This is the ONLY
            // way the promise settles: if the client signal is not forwarded
            // through chatService, this fetch never aborts and the test times
            // out (regression detected).
            let fetchSignal = null;
            const fetchMock = vi.fn((_url, options) => {
                fetchSignal = options.signal;
                return new Promise((_resolve, reject) => {
                    const rejectAborted = () => {
                        const e = new Error('The operation was aborted');
                        e.name = 'AbortError';
                        reject(e);
                    };
                    if (options.signal.aborted) return rejectAborted();
                    options.signal.addEventListener('abort', rejectAborted, { once: true });
                });
            });
            vi.stubGlobal('fetch', fetchMock);

            const next = vi.fn();
            const promise = sendSessionMessage(req, res, next);

            // Let the pipeline reach the outbound fetch (USER row written,
            // request in flight), THEN drop the client connection.
            await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
            res.emit('close');

            await promise;

            // The disconnect propagated all the way to the provider fetch.
            expect(fetchSignal).toBeInstanceOf(AbortSignal);
            expect(fetchSignal.aborted).toBe(true);

            // Exactly one completion, labelled client_disconnected.
            expect(metricsMock.chatMessagesCompletedTotal.inc).toHaveBeenCalledTimes(1);
            expect(metricsMock.chatMessagesCompletedTotal.inc).toHaveBeenCalledWith({
                outcome: 'client_disconnected',
            });

            // The USER row is written but NO MODEL reply is persisted — the
            // service bails before storeResponse.
            const createdTypes = prismaStubs.message.create.mock.calls.map(
                (c) => c[0].data.messageType,
            );
            expect(createdTypes).toEqual(['USER']);
            expect(createdTypes).not.toContain('MODEL');
            expect(metricsMock.chatModelMessagesPersistedTotal.inc).not.toHaveBeenCalled();

            // No forward to the error handler → no dead-socket write, and no
            // provider/5xx Discord alert for a client that is simply gone.
            expect(next).not.toHaveBeenCalled();
            expect(alertMock.discordAlert).not.toHaveBeenCalled();
        },
        5000,
    );

    test(
        'a disconnect that lands DURING the MODEL persist rolls the write back: client_disconnected, no MODEL row committed, not delivered (persistence race, round 3)',
        async () => {
            const { req, res } = makeReqRes();

            // Provider fetch resolves normally and fast — inference "finished"
            // before the client goes away. The disconnect is timed to land while
            // the MODEL row write is in flight INSIDE the interactive
            // transaction: we pause the transaction's create, drop the
            // connection, then let it proceed. storeResponse re-reads the
            // disconnect signal before commit and throws, so Prisma rolls the
            // whole unit back — the reviewer's reproduced "delivered MODEL row"
            // window is now closed with a real DB rollback (OpenSpec 4.5).
            const fetchMock = vi.fn(() =>
                Promise.resolve({
                    ok: true,
                    status: 200,
                    json: () => Promise.resolve({ text: 'hello there', model: 'm', usage: {} }),
                }),
            );
            vi.stubGlobal('fetch', fetchMock);

            // USER write (call #1, top-level) resolves immediately. The MODEL
            // write happens inside $transaction against a tx proxy; we gate that
            // tx create on a barrier released only AFTER emitting the disconnect.
            prismaStubs.message.create.mockResolvedValue({ id: 'm-user' });
            let releaseModelWrite;
            const modelWriteReached = new Promise((resolve) => {
                prismaStubs.$transaction.mockImplementation(async (cb) => {
                    const tx = {
                        message: {
                            create: vi.fn(() => {
                                resolve();
                                return new Promise((res2) => {
                                    releaseModelWrite = () => res2({ id: 'm-model', messageType: 'MODEL' });
                                });
                            }),
                        },
                        chatSession: { update: vi.fn().mockResolvedValue({}) },
                    };
                    return cb(tx);
                });
            });
            prismaStubs.chatSession.update.mockResolvedValue({});

            const next = vi.fn();
            const promise = sendSessionMessage(req, res, next);

            // Wait until the pipeline is paused inside the MODEL persist, then
            // drop the client connection and release the write.
            await modelWriteReached;
            res.emit('close');
            releaseModelWrite();

            await promise;

            // The transaction rolled back: NO MODEL row committed at the
            // top level and the persisted counter was never incremented. The
            // outcome is client_disconnected, NOT delivered, and nothing was
            // written to the dead socket / forwarded / alerted.
            const committedTypes = prismaStubs.message.create.mock.calls.map(
                (c) => c[0].data.messageType,
            );
            expect(committedTypes).toEqual(['USER']);
            expect(committedTypes).not.toContain('MODEL');
            expect(metricsMock.chatModelMessagesPersistedTotal.inc).not.toHaveBeenCalled();

            expect(metricsMock.chatMessagesCompletedTotal.inc).toHaveBeenCalledTimes(1);
            expect(metricsMock.chatMessagesCompletedTotal.inc).toHaveBeenCalledWith({
                outcome: 'client_disconnected',
            });
            expect(next).not.toHaveBeenCalled();
            expect(alertMock.discordAlert).not.toHaveBeenCalled();
            // Nothing was written to the dead socket (no response ended).
            expect(res._isEndCalled()).toBe(false);
        },
        5000,
    );

    test(
        'a disconnect that lands in the callback→commit window commits a tx-scoped MODEL row but is unambiguously accounted client_disconnected (persisted orphan, not delivered) — round 5',
        async () => {
            const { req, res } = makeReqRes();

            // Provider fetch resolves normally: inference finished and the
            // client was still connected when the pre-commit signal check ran
            // inside the interactive-transaction callback. The disconnect then
            // lands in the NARROW window AFTER the callback returns but BEFORE
            // the transaction commits (Prisma's `_transactionWithCallback`:
            // `result = await callback(tx)` THEN `engine.transaction('commit')`).
            // The pre-commit check already passed, so the MODEL row DOES commit
            // and is durable — a post-callback disconnect cannot roll it back.
            // This test pins the UNAMBIGUOUS production guarantee for that
            // window (section 4.5 is NOT fully closed here; the row-level
            // delivered/undelivered distinction needs the section-6 state
            // column). The guarantee we DO make and assert:
            //   1. the MODEL create happens on the TRANSACTION-SCOPED client
            //      (durability inside the unit of work, not a top-level write);
            //   2. the committed row is counted as a PERSISTED orphan
            //      (chat_model_messages_persisted_total increments);
            //   3. the submission is accounted exactly once as
            //      `client_disconnected`, NEVER `delivered` — chatService's
            //      trailing post-commit re-check throws before the controller
            //      can label it delivered;
            //   4. nothing is written to the dead socket, forwarded, or alerted.
            const fetchMock = vi.fn(() =>
                Promise.resolve({
                    ok: true,
                    status: 200,
                    json: () => Promise.resolve({ text: 'hello there', model: 'm', usage: {} }),
                }),
            );
            vi.stubGlobal('fetch', fetchMock);

            prismaStubs.message.create.mockResolvedValue({ id: 'm-user' });

            // A real commit barrier: the callback runs (MODEL create on the tx
            // client) and RETURNS while the client is still connected; only
            // THEN — in the commit phase — do we drop the connection, and the
            // transaction commits the row anyway.
            const txCreate = vi.fn().mockResolvedValue({ id: 'm-model', messageType: 'MODEL' });
            prismaStubs.$transaction.mockImplementation(async (cb) => {
                const tx = {
                    message: { create: txCreate },
                    chatSession: { update: vi.fn().mockResolvedValue({}) },
                };
                // callback resolves here (pre-commit signal check passed).
                const result = await cb(tx);
                // ── COMMIT BARRIER: disconnect lands between callback and commit
                res.emit('close');
                await Promise.resolve();
                // commit succeeds: the row is durably persisted.
                return result;
            });
            prismaStubs.chatSession.update.mockResolvedValue({});

            const next = vi.fn();
            await sendSessionMessage(req, res, next);

            // (1) The MODEL row was created on the TRANSACTION-SCOPED client —
            // proving tx durability, not a bare top-level Prisma stub write.
            expect(txCreate).toHaveBeenCalledTimes(1);
            expect(txCreate.mock.calls[0][0].data.messageType).toBe('MODEL');
            // The only top-level create is the USER row.
            const topLevelTypes = prismaStubs.message.create.mock.calls.map(
                (c) => c[0].data.messageType,
            );
            expect(topLevelTypes).toEqual(['USER']);

            // (2) The committed MODEL row is counted as a persisted orphan.
            expect(metricsMock.chatModelMessagesPersistedTotal.inc).toHaveBeenCalledTimes(1);

            // (3) Exactly one completion, labelled client_disconnected — NEVER
            // delivered — even though the row committed.
            expect(metricsMock.chatMessagesCompletedTotal.inc).toHaveBeenCalledTimes(1);
            expect(metricsMock.chatMessagesCompletedTotal.inc).toHaveBeenCalledWith({
                outcome: 'client_disconnected',
            });

            // (4) Nothing written to the dead socket / forwarded / alerted.
            expect(next).not.toHaveBeenCalled();
            expect(alertMock.discordAlert).not.toHaveBeenCalled();
            expect(res._isEndCalled()).toBe(false);
        },
        5000,
    );
});
