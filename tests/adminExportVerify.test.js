// Tester-authored verification probes for the admin-data-export change.
// These assert acceptance criteria from the verify card that the coder's suite
// does not cover. They do not modify production code.
import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import jwt from 'jsonwebtoken';
import ExcelJS from 'exceljs';
import { createRequest, createResponse } from 'node-mocks-http';

const prisma = vi.hoisted(() => ({
    auditLog: { create: vi.fn() },
    user: { findUnique: vi.fn(), findMany: vi.fn() },
    dailyQuestion: { count: vi.fn(), findMany: vi.fn() },
    scale: { findUnique: vi.fn(), findMany: vi.fn() },
    scaleSession: { findMany: vi.fn() },
    chatSession: { findMany: vi.fn() },
    mentalHealthMetric: { findFirst: vi.fn(), findMany: vi.fn() },
}));

const userService = vi.hoisted(() => ({ findById: vi.fn() }));

vi.mock('../prisma-client/index.js', () => ({
    PrismaClient: vi.fn(() => prisma),
}));
vi.mock('../src/config/database.js', () => ({ default: prisma, prisma }));
vi.mock('../src/services/userService.js', () => ({ UserService: userService }));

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
    prisma.auditLog.create.mockResolvedValue({ id: 'audit-1' });
    process.env.JWT_SECRET = 'admin-export-verify-secret';
    process.env.ADMIN_USERNAMES = adminUser.email;
    userService.findById.mockResolvedValue(adminUser);
    prisma.user.findUnique.mockImplementation(async ({ where }) =>
        where.userId === targetUser.userId ? targetUser : null
    );
    prisma.dailyQuestion.count.mockResolvedValue(1);
    prisma.dailyQuestion.findMany.mockResolvedValue([
        {
            id: 'daily-1',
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
            id: 'scale-1',
            totalScore: 13,
            createdAt: new Date('2026-08-12T08:30:00.000Z'),
            scale: { code: 'PHQ-9', name: 'PHQ-9' },
            answers: [],
        },
    ]);
});

describe('batch workbook user attribution', () => {
    test('POST /export/metrics.xlsx with ONE userId still carries a User ID column', async () => {
        const res = await executeRequest({
            method: 'POST',
            url: '/api/admin/export/metrics.xlsx',
            headers: authHeaders(),
            body: { userIds: ['target-user'] },
        });

        expect(res.statusCode).toBe(200);
        const workbook = new ExcelJS.Workbook();
        await workbook.xlsx.load(res._getBuffer());
        const daily = workbook.getWorksheet('Daily Self-Reports');
        const questionnaires = workbook.getWorksheet('Questionnaires');

        // Spec: "every row SHALL carry the identifier of the user it belongs to"
        expect(daily.getRow(1).values.slice(1)).toContain('User ID');
        expect(questionnaires.getRow(1).values.slice(1)).toContain('User ID');
        expect(daily.getCell('B2').value).toBe('target-user');
    });

    test('duplicate userIds are deduped and still attributed', async () => {
        const res = await executeRequest({
            method: 'POST',
            url: '/api/admin/export/metrics.xlsx',
            headers: authHeaders(),
            body: { userIds: ['target-user', 'target-user'] },
        });
        expect(res.statusCode).toBe(200);
        const workbook = new ExcelJS.Workbook();
        await workbook.xlsx.load(res._getBuffer());
        expect(workbook.getWorksheet('Daily Self-Reports').rowCount).toBe(2);
    });
});

describe('export queries never touch MentalHealthMetric', () => {
    test('all four routes leave mentalHealthMetric untouched', async () => {
        prisma.chatSession.findMany.mockResolvedValue([
            {
                id: 'pk-1',
                sessionId: 'session-1',
                userId: 'target-user',
                title: 't',
                chatbotType: 'CBT',
                provider: 'GEMINI',
                createdAt: new Date('2026-08-12T08:00:00.000Z'),
                messages: [],
            },
        ]);

        await executeRequest({
            method: 'GET',
            url: '/api/admin/users/target-user/metrics/export.xlsx',
            headers: authHeaders(),
        });
        await executeRequest({
            method: 'POST',
            url: '/api/admin/export/metrics.xlsx',
            headers: authHeaders(),
            body: { userIds: ['target-user'] },
        });
        await executeRequest({
            method: 'GET',
            url: '/api/admin/sessions/session-1/export.txt',
            headers: authHeaders(),
        });
        await executeRequest({
            method: 'POST',
            url: '/api/admin/export/sessions',
            headers: authHeaders(),
            body: { userId: 'target-user', sessionIds: ['session-1'] },
        });

        for (const fn of Object.values(prisma.mentalHealthMetric)) {
            expect(fn).not.toHaveBeenCalled();
        }
    });
});

describe('single-user export omits pagination', () => {
    test('GET metrics export queries dailyQuestion without skip/take', async () => {
        await executeRequest({
            method: 'GET',
            url: '/api/admin/users/target-user/metrics/export.xlsx',
            headers: authHeaders(),
        });
        const query = prisma.dailyQuestion.findMany.mock.calls[0][0];
        expect(query).not.toHaveProperty('take');
        expect(query).not.toHaveProperty('skip');
    });
});
