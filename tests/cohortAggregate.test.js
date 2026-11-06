import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import jwt from 'jsonwebtoken';
import { createRequest, createResponse } from 'node-mocks-http';

const prisma = vi.hoisted(() => ({
    $transaction: vi.fn(),
    staffAccount: { findUnique: vi.fn() },
    user: { findMany: vi.fn() },
    dailyQuestion: { findMany: vi.fn() },
    scaleSession: { findMany: vi.fn() },
    scale: { findMany: vi.fn() },
    auditLog: { create: vi.fn() },
}));
vi.mock('../src/config/database.js', () => ({ default: prisma, prisma }));
import {
    aggregateWindow,
    summarizeCohort,
    getCohortAggregate,
} from '../src/services/adminAggregateService.js';
import { apiError } from '../admin-frontend/src/utils/apiError.js';
import app from '../src/app.js';

const now = new Date('2026-01-14T16:00:00Z'); // Jan 15 in Taipei
const window = aggregateWindow({ days: '7', to: '2026-01-14' }, now);
const scales = [
    { id: 'scale-a', code: 'A', name: '量表 A', description: '測試說明' },
    { id: 'scale-b', code: 'B', name: '量表 B', description: null },
    { id: 'scale-c', code: 'C', name: '量表 C', description: null },
];
const daily = [
    { userId: 'a', entryDate: '2026-01-08T01:00:00Z', mental: 2 },
    { userId: 'a', entryDate: '2026-01-08T03:00:00Z', mental: 4 },
    { userId: 'b', entryDate: '2026-01-08T04:00:00Z', mental: 5, sleep: 0 },
    { userId: 'a', entryDate: '2026-01-01T00:00:00Z', mental: 1 },
    { userId: 'c', entryDate: '2026-01-01T00:00:00Z', mental: 0 },
    {
        userId: 'c',
        entryDate: '2026-01-08T00:00:00Z',
        mental: null,
        sleep: '4',
    },
];
const sessions = [
    {
        userId: 'a',
        scaleId: 'scale-a',
        totalScore: null,
        createdAt: '2026-01-13T00:00:00Z',
    },
    {
        userId: 'a',
        scaleId: 'scale-a',
        totalScore: 8,
        createdAt: '2026-01-12T00:00:00Z',
    },
    {
        userId: 'a',
        scaleId: 'scale-a',
        totalScore: 84,
        createdAt: '2026-01-11T00:00:00Z',
    },
    {
        userId: 'b',
        scaleId: 'scale-a',
        totalScore: 2,
        createdAt: '2026-01-10T00:00:00Z',
    },
    {
        userId: 'c',
        scaleId: 'scale-b',
        totalScore: 0,
        createdAt: '2026-01-10T00:00:00Z',
    },
    {
        userId: 'a',
        scaleId: 'scale-a',
        totalScore: 6,
        createdAt: '2026-01-02T00:00:00Z',
    },
];

describe('cohort statistics', () => {
    test('uses complete Taipei days and an adjacent equal-length previous period', () => {
        expect(aggregateWindow({}, now)).toMatchObject({
            days: 30,
            until: now,
        });
        expect(window).toEqual({
            days: 7,
            from: new Date('2026-01-07T16:00:00Z'),
            until: now,
            previousFrom: new Date('2025-12-31T16:00:00Z'),
        });
    });
    test.each([
        { days: '365' },
        { days: '7x' },
        { days: ['7'] },
        { to: '2026-02-30' },
        { to: '2026-01-15' },
        { to: '' },
        { to: ['2026-01-14'] },
    ])('rejects invalid or incomplete windows %j', (query) => {
        expect(aggregateWindow(query, now)).toBeNull();
    });
    test('balances student means, reports median/range, and compares only matched students', () => {
        const result = summarizeCohort({
            daily,
            sessions,
            scales,
            totalStudents: 4,
            window,
        });
        expect(
            result.daily.dimensions.find((item) => item.key === 'mental')
        ).toEqual({
            key: 'mental',
            participants: 2,
            records: 3,
            mean: 4,
            median: 4,
            min: 3,
            max: 5,
            comparison: {
                participants: 1,
                previousMean: 1,
                currentMean: 3,
                change: 2,
            },
        });
        expect(result.participation).toEqual({ daily: 2, scales: 3, any: 3 });
        expect(result.totalStudents).toBe(4);
        expect(result.daily.byDay[0].dimensions[0]).toMatchObject({
            mean: 4,
            participants: 2,
        });
        expect(result.daily.byDay).toHaveLength(7);
        expect(result.daily.byDay[1].dimensions[0]).toMatchObject({
            mean: null,
            participants: 0,
        });
    });
    test('retains zero, excludes missing and non-numeric values, and leaves missing comparisons null', () => {
        const result = summarizeCohort({
            daily,
            sessions: [],
            scales,
            totalStudents: 4,
            window,
        });
        expect(
            result.daily.dimensions.find((item) => item.key === 'sleep')
        ).toMatchObject({
            participants: 1,
            mean: 0,
            min: 0,
            max: 0,
            comparison: { change: null, participants: 0 },
        });
        expect(
            result.daily.dimensions.find((item) => item.key === 'diet')
        ).toMatchObject({ participants: 0, mean: null });
    });
    test('uses the latest valid scale score per student and never pools different scales', () => {
        const result = summarizeCohort({
            daily: [],
            sessions,
            scales,
            totalStudents: 4,
            window,
        });
        expect(result.scales[0]).toMatchObject({
            code: 'A',
            participants: 2,
            records: 3,
            mean: 5,
            median: 5,
            min: 2,
            max: 8,
            comparison: { participants: 1, change: 2 },
        });
        expect(result.scales[1]).toMatchObject({
            code: 'B',
            participants: 1,
            mean: 0,
        });
        expect(result.scales[2]).toMatchObject({
            code: 'C',
            participants: 0,
            mean: null,
        });
        expect(JSON.stringify(result)).not.toContain('userId');
        expect(JSON.stringify(result)).not.toContain('scale-a');
    });
    test('respects Taipei boundaries, excludes today and records older than the comparison period', () => {
        const rows = [
            { userId: 'a', entryDate: window.from, mental: 2 },
            { userId: 'a', entryDate: new Date(+window.until - 1), mental: 4 },
            { userId: 'a', entryDate: window.until, mental: 100 },
            {
                userId: 'a',
                entryDate: new Date(+window.previousFrom - 1),
                mental: 100,
            },
        ];
        const result = summarizeCohort({
            daily: rows,
            sessions: [],
            scales: [],
            totalStudents: 1,
            window,
        });
        expect(result.daily.dimensions[0]).toMatchObject({
            mean: 3,
            comparison: { change: null },
        });
        expect(result.daily.byDay[0].dimensions[0].mean).toBe(2);
        expect(result.daily.byDay.at(-1).dimensions[0].mean).toBe(4);
    });
});

const staff = {
    id: 'staff-a',
    role: 'PRACTITIONER',
    isActive: true,
    organizationId: 'org-a',
    organization: { isActive: true },
};
const users = [
    { id: 'a', userId: 'private-a', organizationId: 'org-a', isActive: true },
    { id: 'b', userId: 'private-b', organizationId: 'org-a', isActive: false },
    { id: 'foreign', userId: 'foreign-student', organizationId: 'org-b' },
];
const token = (claims = {}) => ({
    Authorization: `Bearer ${jwt.sign({ id: staff.id, accountClass: 'staff', tokenType: 'access', ...claims }, process.env.JWT_SECRET)}`,
});
function request(
    url = '/api/admin/cohort-aggregate?days=7&to=2026-01-14',
    headers = token()
) {
    const req = createRequest({ method: 'GET', url, headers });
    const res = createResponse({ eventEmitter: EventEmitter });
    return new Promise((resolve, reject) => {
        res.on('end', () => resolve(res));
        res.on('error', reject);
        app.handle(req, res, (error) =>
            error ? reject(error) : res.status(404).end()
        );
    });
}
beforeEach(() => {
    vi.resetAllMocks();
    process.env.JWT_SECRET = 'aggregate-route-test';
    prisma.$transaction.mockImplementation(async (fn) => fn(prisma));
    prisma.staffAccount.findUnique.mockResolvedValue(staff);
    prisma.user.findMany.mockImplementation(async ({ where }) =>
        users.filter(
            (user) =>
                !where.organizationId ||
                user.organizationId === where.organizationId
        )
    );
    prisma.dailyQuestion.findMany.mockResolvedValue(
        daily.filter((row) => row.userId !== 'c')
    );
    prisma.scaleSession.findMany.mockResolvedValue(
        sessions.filter((row) => row.userId !== 'c')
    );
    prisma.scale.findMany.mockResolvedValue(scales);
    prisma.auditLog.create.mockResolvedValue({ id: 'audit' });
});

describe('aggregate endpoint boundary', () => {
    test('scopes roster and both queries, includes inactive visible students and serves only aggregates after audit', async () => {
        const res = await request(
            '/api/admin/cohort-aggregate?days=7&to=2026-01-14&organizationId=org-b'
        );
        expect(res.statusCode).toBe(200);
        expect(res.getHeader('cache-control')).toBe('no-store');
        expect(res._getJSONData().totalStudents).toBe(2);
        expect(prisma.user.findMany).toHaveBeenCalledWith({
            where: { organizationId: 'org-a' },
            select: { id: true, userId: true },
        });
        for (const query of [
            prisma.dailyQuestion.findMany,
            prisma.scaleSession.findMany,
        ]) {
            expect(query).toHaveBeenCalledOnce();
            expect(query).toHaveBeenCalledWith(
                expect.objectContaining({
                    where: expect.objectContaining({
                        userId: { in: ['a', 'b'] },
                        user: { organizationId: 'org-a' },
                    }),
                })
            );
        }
        expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), {
            isolationLevel: 'RepeatableRead',
        });
        expect(prisma.auditLog.create).toHaveBeenCalledWith({
            data: expect.objectContaining({
                action: 'READ_COHORT_AGGREGATE',
                subjectIds: ['private-a', 'private-b'],
                outcome: 'SERVED',
            }),
        });
        const response = res._getData();
        for (const secret of [
            'private-a',
            'private-b',
            'foreign-student',
            'org-a',
            'userId',
            'scaleId',
        ])
            expect(response).not.toContain(secret);
    });
    test('returns empty statistics with HTTP 200 when no students are visible', async () => {
        prisma.user.findMany.mockResolvedValue([]);
        const res = await request();
        expect(res.statusCode).toBe(200);
        expect(res._getJSONData()).toMatchObject({
            totalStudents: 0,
            participation: { daily: 0, scales: 0, any: 0 },
        });
        expect(prisma.dailyQuestion.findMany).not.toHaveBeenCalled();
        expect(prisma.scaleSession.findMany).not.toHaveBeenCalled();
        expect(res._getJSONData().scales[0].mean).toBeNull();
    });
    test('does not serve scores when required auditing fails', async () => {
        prisma.auditLog.create.mockRejectedValue(
            new Error('audit unavailable')
        );
        const res = await request();
        expect(res.statusCode).toBe(500);
        expect(res._getData()).not.toContain('participants');
    });
    test('rejects invalid ranges before data access', async () => {
        const res = await request('/api/admin/cohort-aggregate?days=365');
        expect(res.statusCode).toBe(400);
        expect(prisma.$transaction).not.toHaveBeenCalled();
    });
    test.each([{}, { kind: 'practitioner' }])(
        'requires an explicit valid caller scope %j',
        async (callerScope) => {
            await expect(
                getCohortAggregate({ callerScope, window })
            ).rejects.toThrow('callerScope');
            expect(prisma.$transaction).not.toHaveBeenCalled();
        }
    );
    test('rejects anonymous and refresh-token requests before data access', async () => {
        for (const headers of [{}, token({ tokenType: 'refresh' })])
            expect((await request(undefined, headers)).statusCode).toBe(401);
        expect(prisma.$transaction).not.toHaveBeenCalled();
    });
    test('rejects a deactivated staff account', async () => {
        prisma.staffAccount.findUnique.mockResolvedValue({
            ...staff,
            isActive: false,
        });
        expect((await request()).statusCode).toBe(401);
        expect(prisma.$transaction).not.toHaveBeenCalled();
    });
});

describe('API error messages', () => {
    test('distinguishes an absent server route from an inaccessible student and other errors', () => {
        expect(apiError(404, {}, 'text/html')).toMatchObject({
            status: 404,
            code: 'API_ROUTE_UNAVAILABLE',
            message: expect.stringContaining('後端版本'),
        });
        expect(
            apiError(404, { message: 'User not found' }, 'application/json')
        ).toMatchObject({
            code: 'API_REQUEST_FAILED',
            message: expect.stringContaining('無法存取'),
        });
        expect(
            apiError(500, { message: 'Unavailable' }, 'application/json')
                .message
        ).toBe('Unavailable');
    });
});
