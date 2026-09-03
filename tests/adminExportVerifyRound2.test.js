// Round-2 tester probe: User ID column presence/population on single-user
// BATCH export vs single-user GET export. Parses the real workbook buffers.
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

const headers = (worksheet) => worksheet.getRow(1).values.slice(1);

const columnValues = (worksheet, header) => {
    const index = headers(worksheet).indexOf(header) + 1;
    const values = [];
    worksheet.eachRow((row, rowNumber) => {
        if (rowNumber === 1) return;
        values.push(row.getCell(index).value);
    });
    return values;
};

beforeEach(() => {
    vi.clearAllMocks();
    prisma.auditLog.create.mockResolvedValue({ id: 'audit-1' });
    process.env.JWT_SECRET = 'admin-export-round2-secret';
    process.env.ADMIN_USERNAMES = adminUser.email;
    userService.findById.mockResolvedValue(adminUser);
    prisma.user.findUnique.mockImplementation(async ({ where }) =>
        where.userId === targetUser.userId ? targetUser : null
    );
    prisma.dailyQuestion.count.mockResolvedValue(2);
    prisma.dailyQuestion.findMany.mockResolvedValue([
        {
            id: 'daily-1',
            entryDate: new Date('2026-08-11T00:00:00.000Z'),
            physical: 1,
            mental: 2,
            emotion: 3,
            sleep: 4,
            diet: 5,
        },
        {
            id: 'daily-2',
            entryDate: new Date('2026-08-12T00:00:00.000Z'),
            physical: 5,
            mental: 4,
            emotion: 3,
            sleep: 2,
            diet: 1,
        },
    ]);
    prisma.scaleSession.findMany.mockResolvedValue([
        {
            id: 'scale-1',
            totalScore: 13,
            createdAt: new Date('2026-08-11T08:30:00.000Z'),
            scale: { code: 'PHQ-9', name: 'PHQ-9' },
            answers: [],
        },
        {
            id: 'scale-2',
            totalScore: 7,
            createdAt: new Date('2026-08-12T08:30:00.000Z'),
            scale: { code: 'GAD-7', name: 'GAD-7' },
            answers: [],
        },
    ]);
});

describe('round 2: single-user batch attribution', () => {
    test('BATCH with one userId: User ID present and populated on EVERY row of BOTH sheets', async () => {
        const res = await executeRequest({
            method: 'POST',
            url: '/api/admin/export/metrics.xlsx',
            headers: authHeaders(),
            body: { userIds: ['target-user'] },
        });
        expect(res.statusCode).toBe(200);

        const workbook = new ExcelJS.Workbook();
        await workbook.xlsx.load(res._getBuffer());

        for (const name of ['Daily Self-Reports', 'Questionnaires']) {
            const sheet = workbook.getWorksheet(name);
            expect(headers(sheet)).toContain('User ID');
            const values = columnValues(sheet, 'User ID');
            expect(values.length).toBe(2);
            expect(values.every((v) => v === 'target-user')).toBe(true);
        }
    });

    test('GET single-user export: User ID column ABSENT on both sheets', async () => {
        const res = await executeRequest({
            method: 'GET',
            url: '/api/admin/users/target-user/metrics/export.xlsx',
            headers: authHeaders(),
        });
        expect(res.statusCode).toBe(200);

        const workbook = new ExcelJS.Workbook();
        await workbook.xlsx.load(res._getBuffer());

        for (const name of ['Daily Self-Reports', 'Questionnaires']) {
            expect(headers(workbook.getWorksheet(name))).not.toContain(
                'User ID'
            );
        }
    });
});
