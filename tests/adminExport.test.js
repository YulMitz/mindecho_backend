import { EventEmitter } from 'node:events';
import { inflateRawSync } from 'node:zlib';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import jwt from 'jsonwebtoken';
import ExcelJS from 'exceljs';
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
    chatSession: {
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
import {
    MAX_SESSIONS_PER_ARCHIVE,
    MAX_USERS_PER_WORKBOOK,
} from '../src/services/adminExportService.js';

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

const dailyRecord = {
    id: 'daily-1',
    entryDate: new Date('2026-08-12T00:00:00.000Z'),
    physical: 1,
    mental: 2,
    emotion: 3,
    sleep: 4,
    diet: 5,
};
const scaleRecord = {
    id: 'scale-session-1',
    totalScore: 13,
    createdAt: new Date('2026-08-12T08:30:00.000Z'),
    scale: { code: 'PHQ-9', name: 'PHQ-9' },
    answers: [
        {
            value: 2,
            question: {
                order: 1,
                text: 'Question one',
                isReverse: false,
            },
        },
    ],
};

function mockMetricsFor(users = [targetUser]) {
    prisma.user.findUnique.mockImplementation(
        async ({ where }) =>
            users.find((user) => user.userId === where.userId) || null
    );
    prisma.dailyQuestion.count.mockResolvedValue(1);
    prisma.dailyQuestion.findMany.mockResolvedValue([dailyRecord]);
    prisma.scaleSession.findMany.mockResolvedValue([scaleRecord]);
}

function unzipEntries(buffer) {
    let end = buffer.length - 22;
    while (end >= 0 && buffer.readUInt32LE(end) !== 0x06054b50) end -= 1;
    if (end < 0)
        throw new Error('ZIP end-of-central-directory record not found');

    const entryCount = buffer.readUInt16LE(end + 10);
    let centralOffset = buffer.readUInt32LE(end + 16);
    const entries = new Map();

    for (let index = 0; index < entryCount; index += 1) {
        expect(buffer.readUInt32LE(centralOffset)).toBe(0x02014b50);
        const compression = buffer.readUInt16LE(centralOffset + 10);
        const compressedSize = buffer.readUInt32LE(centralOffset + 20);
        const filenameLength = buffer.readUInt16LE(centralOffset + 28);
        const extraLength = buffer.readUInt16LE(centralOffset + 30);
        const commentLength = buffer.readUInt16LE(centralOffset + 32);
        const localOffset = buffer.readUInt32LE(centralOffset + 42);
        const filename = buffer
            .subarray(centralOffset + 46, centralOffset + 46 + filenameLength)
            .toString('utf8');

        expect(buffer.readUInt32LE(localOffset)).toBe(0x04034b50);
        const localFilenameLength = buffer.readUInt16LE(localOffset + 26);
        const localExtraLength = buffer.readUInt16LE(localOffset + 28);
        const dataOffset =
            localOffset + 30 + localFilenameLength + localExtraLength;
        const compressed = buffer.subarray(
            dataOffset,
            dataOffset + compressedSize
        );
        const content =
            compression === 8 ? inflateRawSync(compressed) : compressed;
        entries.set(filename, content.toString('utf8'));

        centralOffset += 46 + filenameLength + extraLength + commentLength;
    }

    return entries;
}

beforeEach(() => {
    vi.clearAllMocks();
    process.env.JWT_SECRET = 'admin-export-test-secret';
    process.env.ADMIN_USERNAMES = adminUser.email;
    userService.findById.mockResolvedValue(adminUser);
    prisma.user.count.mockResolvedValue(1);
    prisma.auditLog.create.mockResolvedValue({ id: 'audit-1' });
});

describe('admin metric exports', () => {
    test('single-user endpoint returns a parsed workbook with separate real-date worksheets', async () => {
        mockMetricsFor();

        const res = await executeRequest({
            method: 'GET',
            url: '/api/admin/users/target-user/metrics/export.xlsx',
            headers: authHeaders(),
        });

        expect(res.statusCode).toBe(200);
        expect(res.getHeader('content-type')).toContain(
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
        );
        expect(res.getHeader('content-disposition')).toMatch(
            /attachment; filename="metrics_target-user_\d{4}-\d{2}-\d{2}\.xlsx"/
        );

        const workbook = new ExcelJS.Workbook();
        await workbook.xlsx.load(res._getBuffer());
        expect(workbook.worksheets.map((sheet) => sheet.name)).toEqual([
            'Daily Self-Reports',
            'Questionnaires',
        ]);

        const daily = workbook.getWorksheet('Daily Self-Reports');
        expect(daily.getRow(1).values.slice(1)).toEqual([
            'Timestamp (Asia/Taipei)',
            'Physical',
            'Mental',
            'Emotion',
            'Sleep',
            'Diet',
        ]);
        expect(daily.rowCount).toBe(2);
        expect(daily.getCell('A2').value).toEqual(
            new Date('2026-08-12T08:00:00.000Z')
        );
        expect(daily.getCell('A2').numFmt).toBe('yyyy-mm-dd hh:mm:ss');

        const questionnaires = workbook.getWorksheet('Questionnaires');
        expect(questionnaires.getRow(1).values.slice(1)).toEqual([
            'Timestamp (Asia/Taipei)',
            'Instrument Code',
            'Instrument Name',
            'Total Score',
            'Answers',
        ]);
        expect(questionnaires.rowCount).toBe(2);
        expect(questionnaires.getCell('A2').value).toEqual(
            new Date('2026-08-12T16:30:00.000Z')
        );
        expect(prisma.mentalHealthMetric.findFirst).not.toHaveBeenCalled();
        expect(prisma.mentalHealthMetric.findMany).not.toHaveBeenCalled();
    });

    test('an empty date range still returns both worksheets with header rows', async () => {
        mockMetricsFor();
        prisma.dailyQuestion.count.mockResolvedValue(0);
        prisma.dailyQuestion.findMany.mockResolvedValue([]);
        prisma.scaleSession.findMany.mockResolvedValue([]);

        const res = await executeRequest({
            method: 'GET',
            url: '/api/admin/users/target-user/metrics/export.xlsx?from=2026-01-01&to=2026-01-02',
            headers: authHeaders(),
        });

        expect(res.statusCode).toBe(200);
        const workbook = new ExcelJS.Workbook();
        await workbook.xlsx.load(res._getBuffer());
        expect(workbook.getWorksheet('Daily Self-Reports').rowCount).toBe(1);
        expect(workbook.getWorksheet('Questionnaires').rowCount).toBe(1);
    });

    test('batch endpoint tags each row with its user and applies the date range', async () => {
        const secondUser = {
            id: 'second-pk',
            userId: 'second-user',
            name: 'Second User',
            email: 'second@example.com',
        };
        mockMetricsFor([targetUser, secondUser]);

        const res = await executeRequest({
            method: 'POST',
            url: '/api/admin/export/metrics.xlsx',
            headers: authHeaders(),
            body: {
                userIds: ['target-user', 'second-user'],
                from: '2026-08-01',
                to: '2026-08-12',
            },
        });

        expect(res.statusCode).toBe(200);
        const workbook = new ExcelJS.Workbook();
        await workbook.xlsx.load(res._getBuffer());
        const daily = workbook.getWorksheet('Daily Self-Reports');
        expect(daily.getRow(1).values.slice(1, 3)).toEqual([
            'Timestamp (Asia/Taipei)',
            'User ID',
        ]);
        expect(daily.getColumn(2).values.slice(2)).toEqual([
            'target-user',
            'second-user',
        ]);
        expect(prisma.dailyQuestion.findMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({
                    entryDate: {
                        gte: new Date('2026-08-01T00:00:00.000Z'),
                        lte: new Date('2026-08-12T23:59:59.999Z'),
                    },
                }),
            })
        );
    });

    test.each([
        [{ userIds: [] }, 'userIds must not be empty'],
        [
            {
                userIds: Array.from(
                    { length: MAX_USERS_PER_WORKBOOK + 1 },
                    (_, i) => `u-${i}`
                ),
            },
            `userIds cannot exceed ${MAX_USERS_PER_WORKBOOK}`,
        ],
    ])(
        'invalid batch request returns JSON 400 without workbook bytes',
        async (body, message) => {
            const res = await executeRequest({
                method: 'POST',
                url: '/api/admin/export/metrics.xlsx',
                headers: authHeaders(),
                body,
            });

            expect(res.statusCode).toBe(400);
            expect(res.getHeader('content-type')).toContain('application/json');
            expect(res._getJSONData()).toEqual({ message });
            expect(res.getHeader('content-disposition')).toBeUndefined();
        }
    );

    test('unknown users reject the whole batch and name every missing id', async () => {
        mockMetricsFor();

        const res = await executeRequest({
            method: 'POST',
            url: '/api/admin/export/metrics.xlsx',
            headers: authHeaders(),
            body: { userIds: ['target-user', 'missing-a', 'missing-b'] },
        });

        expect(res.statusCode).toBe(400);
        expect(res.getHeader('content-type')).toContain('application/json');
        expect(res._getJSONData()).toEqual({
            message: 'Unknown userIds: missing-a, missing-b',
        });
        expect(res.getHeader('content-disposition')).toBeUndefined();
    });

    test('unknown user and invalid date range fail before workbook headers are sent', async () => {
        mockMetricsFor();

        const unknown = await executeRequest({
            method: 'GET',
            url: '/api/admin/users/missing-user/metrics/export.xlsx',
            headers: authHeaders(),
        });
        const invalidDate = await executeRequest({
            method: 'POST',
            url: '/api/admin/export/metrics.xlsx',
            headers: authHeaders(),
            body: {
                userIds: ['target-user'],
                from: '2026-08-13',
                to: '2026-08-12',
            },
        });

        expect(unknown.statusCode).toBe(404);
        expect(unknown._getJSONData()).toEqual({ message: 'User not found' });
        expect(invalidDate.statusCode).toBe(400);
        expect(invalidDate._getJSONData()).toEqual({
            message: 'Invalid ISO-8601 date range',
        });
        expect(unknown.getHeader('content-disposition')).toBeUndefined();
        expect(invalidDate.getHeader('content-disposition')).toBeUndefined();
    });
});

describe('admin chat exports', () => {
    const sessions = [
        {
            id: 'session-pk-1',
            sessionId: 'session-1',
            userId: 'target-user',
            title: 'Therapy Session',
            chatbotType: 'CBT',
            provider: 'GEMINI',
            createdAt: new Date('2026-08-12T08:00:00.000Z'),
            messages: [
                {
                    id: 'message-model',
                    messageType: 'MODEL',
                    content: 'Model answer',
                    timestamp: new Date('2026-08-12T08:02:00.000Z'),
                },
                {
                    id: 'message-user',
                    messageType: 'USER',
                    content: 'User question',
                    timestamp: new Date('2026-08-12T08:01:00.000Z'),
                },
            ],
        },
        {
            id: 'session-pk-2',
            sessionId: 'session-2',
            userId: 'target-user',
            title: null,
            chatbotType: 'MBT',
            provider: 'ANTHROPIC',
            createdAt: new Date('2026-08-12T09:00:00.000Z'),
            messages: [],
        },
    ];

    beforeEach(() => {
        prisma.chatSession.findMany.mockImplementation(async ({ where }) =>
            sessions.filter((session) =>
                where.sessionId.in.includes(session.sessionId)
            )
        );
    });

    test('single transcript has the header and every message in chronological order', async () => {
        const res = await executeRequest({
            method: 'GET',
            url: '/api/admin/sessions/session-1/export.txt',
            headers: authHeaders(),
        });

        expect(res.statusCode).toBe(200);
        expect(res.getHeader('content-type')).toContain(
            'text/plain; charset=utf-8'
        );
        expect(res.getHeader('content-disposition')).toBe(
            'attachment; filename="2026-08-12_session-1.txt"'
        );
        const transcript = res._getData();
        expect(transcript).toContain('Session ID: session-1');
        expect(transcript).toContain('Title: Therapy Session');
        expect(transcript).toContain('User ID: target-user');
        expect(transcript).toContain('Chatbot Type: CBT');
        expect(transcript).toContain('Provider: GEMINI');
        expect(transcript).toContain(
            'Created At (Asia/Taipei): 2026-08-12 16:00:00'
        );
        expect(transcript).toContain('Message Count: 2');
        expect(transcript.indexOf('USER\nUser question')).toBeLessThan(
            transcript.indexOf('MODEL\nModel answer')
        );
        expect(prisma.chatSession.findMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: { sessionId: { in: ['session-1'] } },
                select: expect.objectContaining({
                    messages: expect.objectContaining({
                        orderBy: [{ timestamp: 'asc' }, { id: 'asc' }],
                    }),
                }),
            })
        );
        const query = prisma.chatSession.findMany.mock.calls[0][0];
        expect(query.select.messages).not.toHaveProperty('take');
    });

    test('transcript export does not apply the 500-message paginated-view limit', async () => {
        const allMessages = Array.from({ length: 501 }, (_, index) => ({
            id: `message-${String(index).padStart(3, '0')}`,
            messageType: index % 2 ? 'MODEL' : 'USER',
            content: `message-content-${index}`,
            timestamp: new Date(Date.UTC(2026, 7, 12, 0, 0, index)),
        }));
        prisma.chatSession.findMany.mockResolvedValue([
            { ...sessions[0], messages: allMessages },
        ]);

        const res = await executeRequest({
            method: 'GET',
            url: '/api/admin/sessions/session-1/export.txt',
            headers: authHeaders(),
        });

        expect(res.statusCode).toBe(200);
        expect(res._getData()).toContain('Message Count: 501');
        expect(res._getData()).toContain('message-content-500');
        expect(res._getData().match(/\] (?:USER|MODEL)\n/g)).toHaveLength(501);
    });

    test('batch session export returns a ZIP with unique reusable transcripts', async () => {
        const res = await executeRequest({
            method: 'POST',
            url: '/api/admin/export/sessions',
            headers: authHeaders(),
            body: {
                userId: 'target-user',
                sessionIds: ['session-1', 'session-2'],
            },
        });

        expect(res.statusCode).toBe(200);
        expect(res.getHeader('content-type')).toContain('application/zip');
        const entries = unzipEntries(res._getBuffer());
        expect([...entries.keys()]).toEqual([
            '2026-08-12_session-1.txt',
            '2026-08-12_session-2.txt',
        ]);
        expect(entries.get('2026-08-12_session-1.txt')).toContain(
            'Session ID: session-1'
        );
        expect(entries.get('2026-08-12_session-2.txt')).toContain(
            'Session ID: session-2'
        );
    });

    test('unknown single session returns 404 without transcript headers', async () => {
        const res = await executeRequest({
            method: 'GET',
            url: '/api/admin/sessions/missing-session/export.txt',
            headers: authHeaders(),
        });

        expect(res.statusCode).toBe(404);
        expect(res._getJSONData()).toEqual({ message: 'Session not found' });
        expect(res.getHeader('content-disposition')).toBeUndefined();
    });

    test.each([
        [
            { userId: 'target-user', sessionIds: [] },
            'sessionIds must not be empty',
        ],
        [
            {
                userId: 'target-user',
                sessionIds: Array.from(
                    { length: MAX_SESSIONS_PER_ARCHIVE + 1 },
                    (_, index) => `session-${index}`
                ),
            },
            `sessionIds cannot exceed ${MAX_SESSIONS_PER_ARCHIVE}`,
        ],
    ])(
        'invalid archive batch returns JSON 400 without ZIP bytes',
        async (body, message) => {
            const res = await executeRequest({
                method: 'POST',
                url: '/api/admin/export/sessions',
                headers: authHeaders(),
                body,
            });

            expect(res.statusCode).toBe(400);
            expect(res.getHeader('content-type')).toContain('application/json');
            expect(res._getJSONData()).toEqual({ message });
            expect(res.getHeader('content-disposition')).toBeUndefined();
        }
    );

    test('cross-user or missing session rejects the whole archive', async () => {
        prisma.chatSession.findMany.mockResolvedValue([
            sessions[0],
            { ...sessions[1], userId: 'other-user' },
        ]);

        const res = await executeRequest({
            method: 'POST',
            url: '/api/admin/export/sessions',
            headers: authHeaders(),
            body: {
                userId: 'target-user',
                sessionIds: ['session-1', 'session-2', 'missing-session'],
            },
        });

        expect(res.statusCode).toBe(400);
        expect(res._getJSONData()).toEqual({
            message:
                'sessionIds not owned by target-user: session-2, missing-session',
        });
        expect(res.getHeader('content-disposition')).toBeUndefined();
    });
});

describe('admin export authorization', () => {
    const routes = [
        {
            method: 'GET',
            url: '/api/admin/users/target-user/metrics/export.xlsx',
        },
        {
            method: 'POST',
            url: '/api/admin/export/metrics.xlsx',
            body: { userIds: ['target-user'] },
        },
        {
            method: 'GET',
            url: '/api/admin/sessions/session-1/export.txt',
        },
        {
            method: 'POST',
            url: '/api/admin/export/sessions',
            body: { userId: 'target-user', sessionIds: ['session-1'] },
        },
    ];

    test.each(routes)(
        'unauthenticated $method $url returns 401 without file bytes',
        async (route) => {
            const res = await executeRequest(route);

            expect(res.statusCode).toBe(401);
            expect(res.getHeader('content-type')).toContain('application/json');
            expect(res.getHeader('content-disposition')).toBeUndefined();
            expect(res._getBuffer().subarray(0, 2).toString()).not.toBe('PK');
        }
    );

    test.each(routes)(
        'non-admin $method $url returns 403 without file bytes',
        async (route) => {
            userService.findById.mockResolvedValue({
                ...adminUser,
                email: 'member@example.com',
                role: 'USER',
            });

            const res = await executeRequest({
                ...route,
                headers: authHeaders(),
            });

            expect(res.statusCode).toBe(403);
            expect(res.getHeader('content-type')).toContain('application/json');
            expect(res.getHeader('content-disposition')).toBeUndefined();
            expect(res._getBuffer().subarray(0, 2).toString()).not.toBe('PK');
        }
    );
});
