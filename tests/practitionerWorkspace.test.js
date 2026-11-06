import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import jwt from 'jsonwebtoken';
import { createRequest, createResponse } from 'node-mocks-http';
const prisma = vi.hoisted(() => ({
    staffAccount: { findUnique: vi.fn(), update: vi.fn() },
    user: { findFirst: vi.fn(), findMany: vi.fn() },
    diaryEntry: { count: vi.fn(), findMany: vi.fn() },
    auditLog: { create: vi.fn() },
    $transaction: vi.fn(),
}));
vi.mock('../src/config/database.js', () => ({ default: prisma, prisma }));
import app from '../src/app.js';
import { subjectPseudonym } from '../src/services/deidentify.js';
const staff = {
    id: 'teacher-1',
    name: '王老師',
    jobTitle: '輔導教師',
    email: 'teacher@example.test',
    password: 'private-hash',
    role: 'PRACTITIONER',
    isActive: true,
    organizationId: 'org-a',
    organization: { id: 'org-a', name: '測試學校', isActive: true },
};
const user = {
    id: 'student-db-id',
    userId: 'student-id',
    name: 'private-name',
    email: 'private@example.test',
    organizationId: 'org-a',
};
const headers = (claims = {}) => ({
    Authorization: `Bearer ${jwt.sign({ id: staff.id, accountClass: 'staff', tokenType: 'access', ...claims }, process.env.JWT_SECRET)}`,
});
function request(method, url, body, auth = headers()) {
    const req = createRequest({ method, url, body, headers: auth });
    const res = createResponse({ eventEmitter: EventEmitter });
    return new Promise((resolve, reject) => {
        res.on('end', () => resolve(res));
        res.on('error', reject);
        app.handle(req, res, (error) => {
            if (error) reject(error);
            else {
                res.statusCode = 404;
                res.end();
            }
        });
    });
}
beforeEach(() => {
    vi.resetAllMocks();
    process.env.JWT_SECRET = 'workspace-test';
    process.env.STAFF_PSEUDONYM_SECRET = 'workspace-pseudonym-test';
    prisma.staffAccount.findUnique.mockResolvedValue(staff);
    prisma.user.findFirst.mockImplementation(async ({ where }) =>
        where.userId === user.userId &&
        where.organizationId === user.organizationId
            ? user
            : null
    );
    prisma.user.findMany.mockResolvedValue([user]);
    prisma.diaryEntry.count.mockResolvedValue(1);
    prisma.diaryEntry.findMany.mockResolvedValue([
        {
            id: 'entry-1',
            content: '今天在學校散步。\n<script>alert(1)</script>',
            mood: 'GOOD',
            entryDate: new Date('2026-10-15T04:00:00Z'),
        },
    ]);
    prisma.auditLog.create.mockResolvedValue({ id: 'audit' });
    prisma.staffAccount.update.mockImplementation(async ({ data }) => ({
        ...staff,
        ...data,
    }));
    prisma.$transaction.mockImplementation(async (fn) => fn(prisma));
});
describe('practitioner diary reading', () => {
    test('resolves same-organization pseudonyms, returns raw text with explicit redaction status and audits without content', async () => {
        const res = await request(
            'GET',
            `/api/admin/users/${subjectPseudonym(user.id)}/diaries?from=2026-10-01&to=2026-10-15&page=2&pageSize=10`
        );
        expect(res.statusCode).toBe(200);
        const data = res._getJSONData();
        expect(data.user).toEqual({
            pseudonym: subjectPseudonym(user.id),
            organizationId: 'org-a',
        });
        expect(data.contentRedaction).toBe('none');
        expect(data.records[0].content).toContain('<script>');
        expect(res.getHeader('cache-control')).toBe('no-store');
        expect(prisma.diaryEntry.findMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: {
                    userId: user.id,
                    entryDate: {
                        gte: new Date('2026-10-01T00:00:00Z'),
                        lte: new Date('2026-10-15T23:59:59.999Z'),
                    },
                },
                skip: 10,
                take: 10,
                select: {
                    id: true,
                    content: true,
                    mood: true,
                    entryDate: true,
                },
            })
        );
        expect(prisma.auditLog.create).toHaveBeenCalledWith({
            data: expect.objectContaining({
                action: 'READ_DIARIES',
                outcome: 'SERVED',
                subjectIds: [user.userId],
            }),
        });
        expect(JSON.stringify(prisma.auditLog.create.mock.calls)).not.toContain(
            '今天'
        );
    });
    test.each(['other-org-student', 'missing-student', 'subject-nonexistent'])(
        'refuses inaccessible %s before reading diaries',
        async (id) => {
            const res = await request('GET', `/api/admin/users/${id}/diaries`);
            expect(res.statusCode).toBe(404);
            expect(res._getJSONData()).toEqual({ message: 'User not found' });
            expect(prisma.diaryEntry.findMany).not.toHaveBeenCalled();
            expect(prisma.auditLog.create).toHaveBeenCalledWith({
                data: expect.objectContaining({
                    action: 'READ_DIARIES',
                    outcome: 'REFUSED',
                }),
            });
        }
    );
    test('never resolves a pseudonym in a different organization', async () => {
        prisma.user.findMany.mockImplementation(async ({ where }) =>
            where.organizationId === 'org-a' ? [user] : []
        );
        const res = await request(
            'GET',
            `/api/admin/users/${subjectPseudonym('other-org-db-id')}/diaries`
        );
        expect(res.statusCode).toBe(404);
        expect(prisma.diaryEntry.findMany).not.toHaveBeenCalled();
    });
    test.each(['from=2026-02-30', 'from=2026-10-15&to=2026-10-01', 'from=bad'])(
        'rejects invalid dates: %s',
        async (query) => {
            const res = await request(
                'GET',
                `/api/admin/users/${user.userId}/diaries?${query}`
            );
            expect(res.statusCode).toBe(400);
            expect(prisma.diaryEntry.findMany).not.toHaveBeenCalled();
        }
    );
    test('caps page size and returns an honest empty collection', async () => {
        prisma.diaryEntry.findMany.mockResolvedValue([]);
        prisma.diaryEntry.count.mockResolvedValue(0);
        const res = await request(
            'GET',
            `/api/admin/users/${user.userId}/diaries?pageSize=999`
        );
        expect(res.statusCode).toBe(200);
        expect(res._getJSONData().pagination).toEqual({
            page: 1,
            pageSize: 50,
            total: 0,
        });
        expect(res._getJSONData().records).toEqual([]);
    });
    test('does not serve diary data if required audit fails', async () => {
        prisma.auditLog.create.mockRejectedValue(
            new Error('audit unavailable')
        );
        const res = await request(
            'GET',
            `/api/admin/users/${user.userId}/diaries`
        );
        expect(res.statusCode).toBe(500);
        expect(res._getData()).not.toContain('今天');
    });
});
describe('teacher own profile', () => {
    test('only exposes profile fields', async () => {
        const res = await request('GET', '/api/staff-auth/profile');
        expect(res._getJSONData()).toEqual({
            profile: {
                name: staff.name,
                jobTitle: staff.jobTitle,
                email: staff.email,
                organizationName: staff.organization.name,
                role: staff.role,
            },
        });
        expect(res.getHeader('cache-control')).toBe('no-store');
    });
    test('persists trimmed editable fields on the authenticated staff account and audits in the transaction', async () => {
        const res = await request('PATCH', '/api/staff-auth/profile', {
            name: ' 林老師 ',
            jobTitle: ' 輔導主任 ',
        });
        expect(res.statusCode).toBe(200);
        expect(res._getJSONData().profile.name).toBe('林老師');
        expect(prisma.staffAccount.update).toHaveBeenCalledWith({
            where: { id: staff.id },
            data: { name: '林老師', jobTitle: '輔導主任' },
            include: { organization: true },
        });
        expect(prisma.$transaction).toHaveBeenCalledTimes(1);
        expect(prisma.auditLog.create).toHaveBeenCalledWith({
            data: expect.objectContaining({
                action: 'UPDATE_OWN_PROFILE',
                actorId: staff.id,
            }),
        });
    });
    test.each([
        { name: '  ' },
        { name: 'x'.repeat(101) },
        { jobTitle: null },
        { name: [] },
        {},
        [],
        { name: 'name', organizationId: 'org-b' },
        { id: 'other-staff' },
        { email: 'new@test.example' },
        { role: 'DEV' },
    ])('rejects invalid or protected fields %j', async (body) => {
        const res = await request('PATCH', '/api/staff-auth/profile', body);
        expect(res.statusCode).toBe(400);
        expect(prisma.staffAccount.update).not.toHaveBeenCalled();
    });
    test.each([
        '/api/staff-auth/profile',
        `/api/admin/users/student-id/diaries`,
    ])('rejects unauthenticated access to %s', async (url) => {
        expect((await request('GET', url, undefined, {})).statusCode).toBe(401);
        expect(
            (
                await request(
                    'GET',
                    url,
                    undefined,
                    headers({ tokenType: 'refresh' })
                )
            ).statusCode
        ).toBe(401);
        prisma.staffAccount.findUnique.mockResolvedValue({
            ...staff,
            isActive: false,
        });
        expect((await request('GET', url)).statusCode).toBe(401);
    });
});
