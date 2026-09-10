import { describe, test, expect, vi, beforeEach } from 'vitest';

// OpenSpec change `improve-inference-availability-reliability`, section 1.
// Reviewer finding 6: direct 4xx error bodies from the chat/auth path omitted
// the request correlation id even though the X-Request-Id header carried it.
//
// This file has TWO layers of coverage:
//   1. Unit tests calling the middleware/controller directly with req/res
//      doubles (fast, exercise each short-circuit branch).
//   2. REAL route-level tests (bottom of file): a genuine Express app with the
//      real requestId middleware mounted before a real chat router, driven over
//      HTTP via http.request. These prove requestId-middleware ORDERING and the
//      `X-Request-Id` response header — not just body serialization.

// JWT secret must be set before importing anything that reads it at call time.
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-4xx-routes';

import { authenticate } from '../src/middleware/auth.js';

// Minimal Express-style res double.
function makeRes() {
    const res = {
        statusCode: null,
        body: null,
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(payload) {
            this.body = payload;
            return this;
        },
    };
    return res;
}

const RID = 'req-1234-abcd-5678';

describe('auth middleware 4xx bodies carry requestId', () => {
    test('401 no-token body includes requestId', async () => {
        const req = { requestId: RID, header: () => undefined };
        const res = makeRes();
        await authenticate(req, res, () => {});
        expect(res.statusCode).toBe(401);
        expect(res.body.message).toBe('Access denied. No token provided.');
        expect(res.body.requestId).toBe(RID);
    });

    test('401 invalid-token body includes requestId', async () => {
        // A malformed bearer token makes jwt.verify throw → catch branch.
        const req = { requestId: RID, header: () => 'Bearer not-a-jwt' };
        const res = makeRes();
        await authenticate(req, res, () => {});
        expect(res.statusCode).toBe(401);
        expect(res.body.requestId).toBe(RID);
    });

    test('omits requestId gracefully when none is set', async () => {
        const req = { header: () => undefined };
        const res = makeRes();
        await authenticate(req, res, () => {});
        expect(res.statusCode).toBe(401);
        expect(res.body.requestId).toBeUndefined();
    });
});

// chatController direct 4xx/404 serializers. Import after any mocks.
import {
    sendSessionMessage,
    createChatSession,
    getSessionMessages,
} from '../src/controllers/chatController.js';

// Stub the chatService so the controller's own short-circuit branches (missing
// userId / missing message / not found) are what we exercise, not the pipeline.
vi.mock('../src/services/chatService.js', () => ({
    createSession: vi.fn(),
    listSessions: vi.fn(),
    deleteSession: vi.fn(),
    getMessages: vi.fn(async () => null), // → 404
    sendMessage: vi.fn(async () => null), // → 404 session not found
    normalizeProvider: (p) => (p ? p.toUpperCase() : 'GEMINI'),
    isValidChatbotType: () => false, // → 400 invalid chatbotType
}));

describe('chatController direct 4xx/404 bodies carry requestId', () => {
    beforeEach(() => vi.clearAllMocks());

    test('sendSessionMessage 400 (missing message) includes requestId', async () => {
        const req = { requestId: RID, body: {}, user: { userId: 'u1' }, params: { id: 's1' } };
        const res = makeRes();
        await sendSessionMessage(req, res, () => {});
        expect(res.statusCode).toBe(400);
        expect(res.body.message).toBe('Missing message.');
        expect(res.body.requestId).toBe(RID);
    });

    test('sendSessionMessage 404 (session not found) includes requestId', async () => {
        const req = {
            requestId: RID,
            body: { message: 'hi' },
            user: { userId: 'u1' },
            params: { id: 's1' },
        };
        const res = makeRes();
        await sendSessionMessage(req, res, () => {});
        expect(res.statusCode).toBe(404);
        expect(res.body.message).toBe('Session not found.');
        expect(res.body.requestId).toBe(RID);
    });

    test('createChatSession 400 (invalid chatbotType) includes requestId', async () => {
        const req = { requestId: RID, body: { chatbotType: 'BAD' }, user: { userId: 'u1' } };
        const res = makeRes();
        await createChatSession(req, res);
        expect(res.statusCode).toBe(400);
        expect(res.body.requestId).toBe(RID);
    });

    test('getSessionMessages 404 includes requestId', async () => {
        const req = { requestId: RID, user: { userId: 'u1' }, params: { id: 's1' }, query: {} };
        const res = makeRes();
        await getSessionMessages(req, res);
        expect(res.statusCode).toBe(404);
        expect(res.body.requestId).toBe(RID);
    });
});

// ─── REAL route-level HTTP tests ─────────────────────────────────────────────
// A genuine Express app: real requestId middleware mounted before the real chat
// router (which wires the real authenticate middleware + controllers). Driven
// over a live loopback socket via node:http so we exercise middleware ORDERING
// and the X-Request-Id response header, not hand-rolled req/res doubles.
import express from 'express';
import http from 'node:http';
import jwt from 'jsonwebtoken';
import realRequestId from '../src/middleware/requestId.js';
import chatRouter from '../src/routes/chat.js';

// The chat router imports userService (for auth) and chatService (mocked above).
// Mock userService so a valid JWT resolves to an active user, letting us reach
// the controller's own 400/404 branches over HTTP.
vi.mock('../src/services/userService.js', () => ({
    UserService: {
        findById: vi.fn(async (id) => ({ id, userId: id, isActive: true })),
    },
}));

function buildApp() {
    const app = express();
    // requestId MUST be mounted before routes so req.requestId is set and the
    // X-Request-Id response header is written for every route beneath it.
    app.use(realRequestId);
    app.use(express.json());
    app.use('/api/chat', chatRouter);
    return app;
}

function request(server, { method, path, headers = {}, body }) {
    const { port } = server.address();
    return new Promise((resolve, reject) => {
        const payload = body ? JSON.stringify(body) : null;
        const req = http.request(
            {
                host: '127.0.0.1',
                port,
                method,
                path,
                headers: {
                    'Content-Type': 'application/json',
                    ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
                    ...headers,
                },
            },
            (res) => {
                let data = '';
                res.on('data', (c) => (data += c));
                res.on('end', () =>
                    resolve({
                        status: res.statusCode,
                        headers: res.headers,
                        body: data ? JSON.parse(data) : null,
                    }),
                );
            },
        );
        req.on('error', reject);
        if (payload) req.write(payload);
        req.end();
    });
}

describe('chat routes — real route-level 4xx over HTTP', () => {
    let server;
    beforeEach(() => vi.clearAllMocks());

    const listen = () =>
        new Promise((resolve) => {
            server = buildApp().listen(0, '127.0.0.1', () => resolve());
        });
    const close = () => new Promise((resolve) => (server ? server.close(resolve) : resolve()));

    test('401 (no token) body has requestId AND response carries X-Request-Id header', async () => {
        await listen();
        try {
            const inbound = '11111111-2222-4333-8444-555555555555';
            const res = await request(server, {
                method: 'POST',
                path: '/api/chat/sessions/s1/messages',
                headers: { 'X-Request-Id': inbound },
                body: { message: 'hi' },
            });
            expect(res.status).toBe(401);
            // requestId middleware ran before auth: inbound id adopted.
            expect(res.headers['x-request-id']).toBe(inbound);
            expect(res.body.requestId).toBe(inbound);
            expect(res.body.message).toBe('Access denied. No token provided.');
        } finally {
            await close();
        }
    });

    test('400 (missing message) over HTTP with a valid token includes requestId', async () => {
        await listen();
        try {
            const token = jwt.sign({ id: 'u1' }, process.env.JWT_SECRET);
            const res = await request(server, {
                method: 'POST',
                path: '/api/chat/sessions/s1/messages',
                headers: { Authorization: `Bearer ${token}` },
                body: {}, // no message → controller 400
            });
            expect(res.status).toBe(400);
            expect(res.body.message).toBe('Missing message.');
            // A fresh uuid was generated at the edge and echoed both ways.
            expect(res.headers['x-request-id']).toBeTruthy();
            expect(res.body.requestId).toBe(res.headers['x-request-id']);
        } finally {
            await close();
        }
    });

    test('404 (session not found) over HTTP includes requestId', async () => {
        await listen();
        try {
            const token = jwt.sign({ id: 'u1' }, process.env.JWT_SECRET);
            const res = await request(server, {
                method: 'GET',
                path: '/api/chat/sessions/s1/messages',
                headers: { Authorization: `Bearer ${token}` },
            });
            expect(res.status).toBe(404);
            expect(res.headers['x-request-id']).toBeTruthy();
            expect(res.body.requestId).toBe(res.headers['x-request-id']);
        } finally {
            await close();
        }
    });

    test('401 invalid token over HTTP still returns X-Request-Id + requestId body', async () => {
        await listen();
        try {
            const res = await request(server, {
                method: 'GET',
                path: '/api/chat/sessions/s1/messages',
                headers: { Authorization: 'Bearer not-a-real-jwt' },
            });
            expect(res.status).toBe(401);
            expect(res.headers['x-request-id']).toBeTruthy();
            expect(res.body.requestId).toBe(res.headers['x-request-id']);
        } finally {
            await close();
        }
    });
});
