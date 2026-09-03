import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import ExcelJS from 'exceljs';
import jwt from 'jsonwebtoken';
import { createRequest, createResponse } from 'node-mocks-http';

const prisma = vi.hoisted(() => ({
    auditLog: { create: vi.fn() },
    user: {
        findUnique: vi.fn(),
        findFirst: vi.fn(),
        findMany: vi.fn(),
    },
    staffAccount: { findUnique: vi.fn() },
    dailyQuestion: {
        count: vi.fn(),
        findMany: vi.fn(),
    },
    scale: {
        findUnique: vi.fn(),
    },
    scaleSession: {
        findMany: vi.fn(),
    },
    chatSession: {
        findMany: vi.fn(),
    },
}));

vi.mock('../src/config/database.js', () => ({ default: prisma, prisma }));

import {
    buildSessionsArchive,
    buildMetricsWorkbook,
    loadSessionForExport,
    UnknownUserIdsError,
} from '../src/services/adminExportService.js';
import app from '../src/app.js';

const practitionerScope = {
    kind: 'practitioner',
    organizationId: 'org-a',
};
const user = {
    id: 'user-pk-a',
    userId: 'raw-user-id-a',
    name: 'Identifying Name',
    email: 'identifying@example.com',
    nickname: 'Nickname',
    avatar: 'https://example.com/avatar.png',
    dateOfBirth: new Date('2000-01-01T00:00:00.000Z'),
    organizationId: 'org-a',
};
const userInOtherOrganization = {
    ...user,
    id: 'user-pk-b',
    userId: 'known-in-org-b',
    organizationId: 'org-b',
};
const userWithoutOrganization = {
    ...user,
    id: 'user-pk-without-org',
    userId: 'known-without-org',
    organizationId: null,
};
const users = [user, userInOtherOrganization, userWithoutOrganization];

const workbookValues = (workbook) =>
    workbook.worksheets.flatMap((sheet) => {
        const values = [];
        sheet.eachRow((row) => values.push(...row.values.slice(1)));
        return values;
    });

const staff = {
    id: 'staff-1',
    email: 'practitioner@example.com',
    role: 'PRACTITIONER',
    isActive: true,
    organizationId: 'org-a',
    organization: { id: 'org-a', isActive: true },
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

const staffHeaders = () => ({
    Authorization: `Bearer ${jwt.sign(
        { id: staff.id, accountClass: 'staff', tokenType: 'access' },
        process.env.JWT_SECRET
    )}`,
});

beforeEach(() => {
    vi.clearAllMocks();
    process.env.STAFF_PSEUDONYM_SECRET = 'workbook-pseudonym-secret';
    process.env.JWT_SECRET = 'practitioner-boundary-secret';
    prisma.staffAccount.findUnique.mockResolvedValue(staff);
    prisma.auditLog.create.mockResolvedValue({ id: 'audit-1' });
    prisma.user.findFirst.mockImplementation(async ({ where }) =>
        users.find(
            (candidate) =>
                candidate.userId === where.userId &&
                candidate.organizationId === where.organizationId
        )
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
    prisma.scaleSession.findMany.mockResolvedValue([]);
});

describe('practitioner export boundary', () => {
    test('export service rejects a missing caller scope before querying data', async () => {
        await expect(
            buildMetricsWorkbook({
                userIds: [user.userId],
                includeUserId: true,
            })
        ).rejects.toThrow('callerScope is required');
        expect(prisma.user.findUnique).not.toHaveBeenCalled();
        expect(prisma.user.findFirst).not.toHaveBeenCalled();
    });

    test('chat transcript services reject practitioner scope before querying data', async () => {
        await expect(
            loadSessionForExport({
                callerScope: practitionerScope,
                sessionId: 'session-1',
            })
        ).rejects.toThrow('developer caller scope is required');
        await expect(
            buildSessionsArchive({
                callerScope: practitionerScope,
                userId: user.userId,
                sessionIds: ['session-1'],
            })
        ).rejects.toThrow('developer caller scope is required');
        expect(prisma.chatSession.findMany).not.toHaveBeenCalled();
    });

    test('xlsx uses the shared pseudonym and contains no identifying values or columns', async () => {
        const first = await buildMetricsWorkbook({
            callerScope: practitionerScope,
            userIds: [user.userId],
            includeUserId: true,
        });
        const second = await buildMetricsWorkbook({
            callerScope: practitionerScope,
            userIds: [user.userId],
            includeUserId: true,
        });

        const firstValues = workbookValues(first);
        const secondValues = workbookValues(second);
        const pseudonym = firstValues.find(
            (value) => typeof value === 'string' && value.startsWith('subject-')
        );
        expect(pseudonym).toMatch(/^subject-[a-f0-9]{16}$/);
        expect(secondValues).toContain(pseudonym);
        expect(firstValues).toContain('Pseudonym');
        expect(firstValues).not.toContain('User ID');
        for (const identifyingValue of [
            user.id,
            user.userId,
            user.name,
            user.email,
            user.nickname,
            user.avatar,
            user.dateOfBirth.toISOString(),
        ]) {
            expect(firstValues).not.toContain(identifyingValue);
        }

        const serialized = await first.xlsx.writeBuffer();
        const reopened = new ExcelJS.Workbook();
        await reopened.xlsx.load(serialized);
        expect(workbookValues(reopened)).toContain(pseudonym);
    });

    test('a batch containing any out-of-scope or unknown subject rejects whole with the same generic error', async () => {
        const run = (secondUserId) =>
            buildMetricsWorkbook({
                callerScope: practitionerScope,
                userIds: [user.userId, secondUserId],
                includeUserId: true,
            });

        await expect(run('known-user-in-org-b')).rejects.toMatchObject({
            name: UnknownUserIdsError.name,
            message: 'One or more users were not found',
        });
        await expect(run('does-not-exist')).rejects.toMatchObject({
            name: UnknownUserIdsError.name,
            message: 'One or more users were not found',
        });
    });

    test('same-organization metrics request succeeds with pseudonymized identity', async () => {
        const res = await executeRequest({
            method: 'GET',
            url: `/api/admin/users/${user.userId}/daily-questions`,
            headers: staffHeaders(),
        });

        expect(res.statusCode).toBe(200);
        expect(res._getJSONData().user).toEqual({
            organizationId: 'org-a',
            pseudonym: expect.stringMatching(/^subject-[a-f0-9]{16}$/),
        });
    });

    test('cross-organization, organization-less, and nonexistent subjects are byte-identical', async () => {
        const responses = await Promise.all(
            [
                userInOtherOrganization.userId,
                userWithoutOrganization.userId,
                'does-not-exist',
            ].map((userId) =>
                executeRequest({
                    method: 'GET',
                    url: `/api/admin/users/${userId}/daily-questions`,
                    headers: staffHeaders(),
                })
            )
        );

        expect(responses.map((res) => res.statusCode)).toEqual([404, 404, 404]);
        expect(responses[0]._getData()).toBe(responses[1]._getData());
        expect(responses[1]._getData()).toBe(responses[2]._getData());
    });

    test('practitioner user list is scoped and has no identity or chat-derived fields', async () => {
        prisma.user.findMany.mockResolvedValue([user]);

        const res = await executeRequest({
            method: 'GET',
            url: '/api/admin/users',
            headers: staffHeaders(),
        });

        expect(res.statusCode).toBe(200);
        expect(prisma.user.findMany).toHaveBeenCalledWith(
            expect.objectContaining({ where: { organizationId: 'org-a' } })
        );
        const listed = res._getJSONData().users[0];
        expect(listed.pseudonym).toMatch(/^subject-[a-f0-9]{16}$/);
        for (const field of [
            'id',
            'userId',
            'name',
            'email',
            'nickname',
            'avatar',
            'dateOfBirth',
            'messageCount',
            'sessionCount',
            'lastMessageAt',
            'title',
            'summary',
            'excerpt',
        ]) {
            expect(listed).not.toHaveProperty(field);
        }
    });
});
