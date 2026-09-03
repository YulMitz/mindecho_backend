import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import jwt from 'jsonwebtoken';
import { createRequest, createResponse } from 'node-mocks-http';

const prisma = vi.hoisted(() => ({
    auditLog: { create: vi.fn() },
    user: {
        findUnique: vi.fn(),
        findMany: vi.fn(),
        count: vi.fn(),
    },
    dailyQuestion: {
        count: vi.fn(),
        findMany: vi.fn(),
    },
    scale: {
        findUnique: vi.fn(),
        findMany: vi.fn(),
    },
    scaleSession: {
        findMany: vi.fn(),
    },
    mentalHealthMetric: {
        findFirst: vi.fn(),
        findMany: vi.fn(),
    },
}));

const userService = vi.hoisted(() => ({
    findById: vi.fn(),
}));

vi.mock('../prisma-client/index.js', () => ({
    PrismaClient: vi.fn(() => prisma),
}));

vi.mock('../src/config/database.js', () => ({
    default: prisma,
    prisma,
}));

vi.mock('../src/services/userService.js', () => ({
    UserService: userService,
}));

import app from '../src/app.js';

const adminUser = {
    id: 'admin-pk',
    userId: 'admin-user',
    email: 'admin@example.com',
    isActive: true,
    role: 'DEV',
};
const targetUser = {
    id: 'target-pk',
    userId: 'target-user',
    name: 'Target User',
    email: 'target@example.com',
};

const executeRequest = async (options) => {
    const req = createRequest(options);
    const res = createResponse({ eventEmitter: EventEmitter });

    return new Promise((resolve, reject) => {
        res.on('end', () => resolve(res));
        res.on('error', reject);
        app.handle(req, res, (error) => {
            if (error) return reject(error);
            res.statusCode = 404;
            res.end();
        });
    });
};

const authHeaders = () => ({
    Authorization: `Bearer ${jwt.sign(
        { id: adminUser.id, accountClass: 'user', tokenType: 'access' },
        process.env.JWT_SECRET
    )}`,
});

beforeEach(() => {
    vi.clearAllMocks();
    process.env.JWT_SECRET = 'admin-metrics-test-secret';
    process.env.ADMIN_USERNAMES = adminUser.email;
    userService.findById.mockResolvedValue(adminUser);
    prisma.user.count.mockResolvedValue(1);
    prisma.auditLog.create.mockResolvedValue({ id: 'audit-1' });
});

describe('admin metrics visibility', () => {
    test('admin lists daily reports for a user in reverse chronological order', async () => {
        prisma.user.findUnique.mockResolvedValue(targetUser);
        prisma.dailyQuestion.count.mockResolvedValue(2);
        prisma.dailyQuestion.findMany.mockResolvedValue([
            {
                id: 'daily-2',
                entryDate: new Date('2026-08-12T00:00:00.000Z'),
                physical: 5,
                mental: 4,
                emotion: 3,
                sleep: 2,
                diet: 1,
            },
            {
                id: 'daily-1',
                entryDate: new Date('2026-08-11T00:00:00.000Z'),
                physical: 1,
                mental: 2,
                emotion: 3,
                sleep: 4,
                diet: 5,
            },
        ]);

        const res = await executeRequest({
            method: 'GET',
            url: '/api/admin/users/target-user/daily-questions',
            headers: authHeaders(),
        });

        expect(res.statusCode).toBe(200);
        expect(res._getJSONData()).toEqual({
            user: targetUser,
            records: [
                {
                    id: 'daily-2',
                    entryDate: '2026-08-12T00:00:00.000Z',
                    physical: 5,
                    mental: 4,
                    emotion: 3,
                    sleep: 2,
                    diet: 1,
                },
                {
                    id: 'daily-1',
                    entryDate: '2026-08-11T00:00:00.000Z',
                    physical: 1,
                    mental: 2,
                    emotion: 3,
                    sleep: 4,
                    diet: 5,
                },
            ],
            pagination: { page: 1, pageSize: 50, total: 2 },
        });
        expect(prisma.dailyQuestion.findMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: { userId: targetUser.id },
                orderBy: { entryDate: 'desc' },
                skip: 0,
                take: 50,
            })
        );
    });

    test('admin filters daily reports by an inclusive ISO-8601 date range', async () => {
        prisma.user.findUnique.mockResolvedValue(targetUser);
        prisma.dailyQuestion.count.mockResolvedValue(0);
        prisma.dailyQuestion.findMany.mockResolvedValue([]);

        const res = await executeRequest({
            method: 'GET',
            url: '/api/admin/users/target-user/daily-questions?from=2026-08-01&to=2026-08-12',
            headers: authHeaders(),
        });

        expect(res.statusCode).toBe(200);
        expect(prisma.dailyQuestion.findMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: {
                    userId: targetUser.id,
                    entryDate: {
                        gte: new Date('2026-08-01T00:00:00.000Z'),
                        lte: new Date('2026-08-12T23:59:59.999Z'),
                    },
                },
            })
        );
    });

    test('admin lists questionnaire sessions for a user in reverse chronological order', async () => {
        prisma.user.findUnique.mockResolvedValue(targetUser);
        prisma.scaleSession.findMany.mockResolvedValue([
            {
                id: 'session-1',
                totalScore: 13,
                createdAt: new Date('2026-08-12T08:30:00.000Z'),
                scale: { code: 'PHQ-9', name: 'PHQ-9' },
            },
        ]);

        const res = await executeRequest({
            method: 'GET',
            url: '/api/admin/users/target-user/scale-sessions',
            headers: authHeaders(),
        });

        expect(res.statusCode).toBe(200);
        expect(res._getJSONData()).toEqual({
            user: targetUser,
            records: [
                {
                    id: 'session-1',
                    scaleCode: 'PHQ-9',
                    scaleName: 'PHQ-9',
                    totalScore: 13,
                    createdAt: '2026-08-12T08:30:00.000Z',
                },
            ],
        });
        expect(prisma.scaleSession.findMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: { userId: targetUser.id },
                orderBy: { createdAt: 'desc' },
            })
        );
    });

    test('admin filters questionnaire sessions by a known instrument', async () => {
        prisma.user.findUnique.mockResolvedValue(targetUser);
        prisma.scale.findUnique.mockResolvedValue({ id: 'scale-phq9' });
        prisma.scaleSession.findMany.mockResolvedValue([]);

        const res = await executeRequest({
            method: 'GET',
            url: '/api/admin/users/target-user/scale-sessions?scaleCode=PHQ-9',
            headers: authHeaders(),
        });

        expect(res.statusCode).toBe(200);
        expect(prisma.scale.findUnique).toHaveBeenCalledWith({
            where: { code: 'PHQ-9' },
            select: { id: true },
        });
        expect(prisma.scaleSession.findMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: { userId: targetUser.id, scaleId: 'scale-phq9' },
            })
        );
    });

    test('admin requests per-question answers with question meaning', async () => {
        prisma.user.findUnique.mockResolvedValue(targetUser);
        prisma.scaleSession.findMany.mockResolvedValue([
            {
                id: 'session-answers',
                totalScore: 2,
                createdAt: new Date('2026-08-12T08:30:00.000Z'),
                scale: { code: 'RFQ-8', name: 'RFQ-8' },
                answers: [
                    {
                        value: 2,
                        question: {
                            order: 1,
                            text: '我很難理解別人的想法。',
                            isReverse: true,
                        },
                    },
                ],
            },
        ]);

        const res = await executeRequest({
            method: 'GET',
            url: '/api/admin/users/target-user/scale-sessions?includeAnswers=true',
            headers: authHeaders(),
        });

        expect(res.statusCode).toBe(200);
        expect(res._getJSONData().records[0].answers).toEqual([
            {
                order: 1,
                text: '我很難理解別人的想法。',
                isReverse: true,
                value: 2,
            },
        ]);
        expect(prisma.scaleSession.findMany).toHaveBeenCalledWith(
            expect.objectContaining({
                select: expect.objectContaining({
                    answers: expect.objectContaining({
                        orderBy: { question: { order: 'asc' } },
                    }),
                }),
            })
        );
    });

    test('admin filters questionnaire sessions by the shared date range', async () => {
        prisma.user.findUnique.mockResolvedValue(targetUser);
        prisma.scaleSession.findMany.mockResolvedValue([]);

        const res = await executeRequest({
            method: 'GET',
            url: '/api/admin/users/target-user/scale-sessions?from=2026-08-01&to=2026-08-12',
            headers: authHeaders(),
        });

        expect(res.statusCode).toBe(200);
        expect(prisma.scaleSession.findMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: {
                    userId: targetUser.id,
                    createdAt: {
                        gte: new Date('2026-08-01T00:00:00.000Z'),
                        lte: new Date('2026-08-12T23:59:59.999Z'),
                    },
                },
            })
        );
    });

    test('admin lists the scale catalogue with question counts', async () => {
        prisma.scale.findMany.mockResolvedValue([
            {
                code: 'GAD-7',
                name: 'GAD-7',
                description: '焦慮量表',
                isActive: true,
                _count: { questions: 7 },
            },
        ]);

        const res = await executeRequest({
            method: 'GET',
            url: '/api/admin/scales',
            headers: authHeaders(),
        });

        expect(res.statusCode).toBe(200);
        expect(res._getJSONData()).toEqual({
            scales: [
                {
                    code: 'GAD-7',
                    name: 'GAD-7',
                    description: '焦慮量表',
                    isActive: true,
                    questionCount: 7,
                },
            ],
        });
    });

    test('authenticated client fetches ordered questions for a scale', async () => {
        prisma.scale.findUnique.mockResolvedValue({
            id: 'scale-phq9',
            code: 'PHQ-9',
            name: 'PHQ-9',
            description: '憂鬱量表',
            questions: [
                {
                    id: 'q1',
                    order: 1,
                    text: '做事缺乏興趣。',
                    isReverse: false,
                },
                { id: 'q2', order: 2, text: '感到低落。', isReverse: false },
            ],
        });

        const res = await executeRequest({
            method: 'GET',
            url: '/api/main/scales/PHQ-9/questions',
            headers: authHeaders(),
        });

        expect(res.statusCode).toBe(200);
        expect(res._getJSONData().scale.questions).toEqual([
            { id: 'q1', order: 1, text: '做事缺乏興趣。', isReverse: false },
            { id: 'q2', order: 2, text: '感到低落。', isReverse: false },
        ]);
        expect(prisma.scale.findUnique).toHaveBeenCalledWith(
            expect.objectContaining({
                where: { code: 'PHQ-9' },
                include: expect.objectContaining({
                    questions: expect.objectContaining({
                        orderBy: { order: 'asc' },
                    }),
                }),
            })
        );
    });

    test('requested user does not exist', async () => {
        prisma.user.findUnique.mockResolvedValue(null);

        const res = await executeRequest({
            method: 'GET',
            url: '/api/admin/users/missing-user/daily-questions',
            headers: authHeaders(),
        });

        expect(res.statusCode).toBe(404);
        expect(res._getJSONData()).toEqual({ message: 'User not found' });
        expect(prisma.dailyQuestion.findMany).not.toHaveBeenCalled();
    });

    test('user exists but has no daily reports', async () => {
        prisma.user.findUnique.mockResolvedValue(targetUser);
        prisma.dailyQuestion.count.mockResolvedValue(0);
        prisma.dailyQuestion.findMany.mockResolvedValue([]);

        const res = await executeRequest({
            method: 'GET',
            url: '/api/admin/users/target-user/daily-questions',
            headers: authHeaders(),
        });

        expect(res.statusCode).toBe(200);
        expect(res._getJSONData()).toMatchObject({
            records: [],
            pagination: { page: 1, pageSize: 50, total: 0 },
        });
    });

    test('daily report pagination is clamped to admin limits', async () => {
        prisma.user.findUnique.mockResolvedValue(targetUser);
        prisma.dailyQuestion.count.mockResolvedValue(0);
        prisma.dailyQuestion.findMany.mockResolvedValue([]);

        const res = await executeRequest({
            method: 'GET',
            url: '/api/admin/users/target-user/daily-questions?page=0&pageSize=9999',
            headers: authHeaders(),
        });

        expect(res.statusCode).toBe(200);
        expect(res._getJSONData().pagination).toEqual({
            page: 1,
            pageSize: 200,
            total: 0,
        });
    });

    test.each([
        '/api/admin/users/target-user/daily-questions?from=not-a-date',
        '/api/admin/users/target-user/scale-sessions?to=2026-02-30',
    ])('invalid ISO-8601 date returns 400 for %s', async (url) => {
        const res = await executeRequest({
            method: 'GET',
            url,
            headers: authHeaders(),
        });

        expect(res.statusCode).toBe(400);
    });

    test('unknown scaleCode returns 400', async () => {
        prisma.user.findUnique.mockResolvedValue(targetUser);
        prisma.scale.findUnique.mockResolvedValue(null);

        const res = await executeRequest({
            method: 'GET',
            url: '/api/admin/users/target-user/scale-sessions?scaleCode=UNKNOWN',
            headers: authHeaders(),
        });

        expect(res.statusCode).toBe(400);
        expect(res._getJSONData()).toEqual({ message: 'Unknown scaleCode' });
        expect(prisma.scaleSession.findMany).not.toHaveBeenCalled();
    });

    test('daily reports are not conflated with questionnaires', async () => {
        prisma.user.findUnique.mockResolvedValue(targetUser);
        prisma.dailyQuestion.count.mockResolvedValue(1);
        prisma.dailyQuestion.findMany.mockResolvedValue([
            {
                id: 'daily-only',
                entryDate: new Date('2026-08-12T00:00:00.000Z'),
                physical: 1,
                mental: 2,
                emotion: 3,
                sleep: 4,
                diet: 5,
            },
        ]);
        prisma.scaleSession.findMany.mockResolvedValue([
            {
                id: 'scale-only',
                totalScore: 10,
                createdAt: new Date('2026-08-12T08:00:00.000Z'),
                scale: { code: 'GAD-7', name: 'GAD-7' },
            },
        ]);

        const dailyRes = await executeRequest({
            method: 'GET',
            url: '/api/admin/users/target-user/daily-questions',
            headers: authHeaders(),
        });
        const scaleRes = await executeRequest({
            method: 'GET',
            url: '/api/admin/users/target-user/scale-sessions',
            headers: authHeaders(),
        });

        expect(dailyRes._getJSONData().records[0]).not.toHaveProperty(
            'scaleCode'
        );
        expect(scaleRes._getJSONData().records[0]).not.toHaveProperty(
            'physical'
        );
    });

    test('unknown scale code returns 404 for question retrieval', async () => {
        prisma.scale.findUnique.mockResolvedValue(null);

        const res = await executeRequest({
            method: 'GET',
            url: '/api/main/scales/UNKNOWN/questions',
            headers: authHeaders(),
        });

        expect(res.statusCode).toBe(404);
    });

    test.each([
        '/api/admin/users/target-user/daily-questions',
        '/api/admin/users/target-user/scale-sessions',
        '/api/admin/scales',
    ])('unauthenticated attempt returns 401 for %s', async (url) => {
        const res = await executeRequest({ method: 'GET', url });
        expect(res.statusCode).toBe(401);
    });

    test.each([
        '/api/admin/users/target-user/daily-questions',
        '/api/admin/users/target-user/scale-sessions',
        '/api/admin/scales',
    ])('non-admin attempt returns 403 for %s', async (url) => {
        userService.findById.mockResolvedValue({
            ...adminUser,
            email: 'member@example.com',
            role: 'USER',
        });

        const res = await executeRequest({
            method: 'GET',
            url,
            headers: authHeaders(),
        });

        expect(res.statusCode).toBe(403);
    });

    test('deprecated mentalHealthMetric model is never queried', async () => {
        prisma.user.findUnique.mockResolvedValue(targetUser);
        prisma.dailyQuestion.count.mockResolvedValue(0);
        prisma.dailyQuestion.findMany.mockResolvedValue([]);
        prisma.scaleSession.findMany.mockResolvedValue([]);
        prisma.scale.findMany.mockResolvedValue([]);

        for (const url of [
            '/api/admin/users/target-user/daily-questions',
            '/api/admin/users/target-user/scale-sessions',
            '/api/admin/scales',
        ]) {
            const res = await executeRequest({
                method: 'GET',
                url,
                headers: authHeaders(),
            });
            expect(res.statusCode).toBe(200);
        }

        expect(prisma.mentalHealthMetric.findFirst).not.toHaveBeenCalled();
        expect(prisma.mentalHealthMetric.findMany).not.toHaveBeenCalled();
    });

    test('UI keeps daily and questionnaire series separate and displays Asia/Taipei time', async () => {
        const source = await readFile(
            new URL(
                '../dev-frontend/src/views/AdminUserMetricsView.vue',
                import.meta.url
            ),
            'utf8'
        );

        expect(source).toContain('每日自評');
        expect(source).toContain('心理量表');
        expect(source).toContain("timeZone: 'Asia/Taipei'");
        expect(source).toContain('dailyRecords');
        expect(source).toContain('scaleRecords');
        expect(source).toContain('v-if="loading"');
        expect(source).toContain('v-else-if="!dailyRecords.length"');
        expect(source).toContain('v-else-if="!scaleRecords.length"');
    });
});
