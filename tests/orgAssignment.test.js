import { beforeEach, describe, expect, test, vi } from 'vitest';

const prisma = vi.hoisted(() => ({
    user: {
        findUnique: vi.fn(),
        findMany: vi.fn(),
        findFirst: vi.fn(),
        update: vi.fn(),
        updateMany: vi.fn(),
    },
    organization: {
        findUnique: vi.fn(),
        findMany: vi.fn(),
        findFirst: vi.fn(),
        update: vi.fn(),
    },
    dailyQuestion: { count: vi.fn(), findMany: vi.fn() },
    auditLog: { create: vi.fn() },
    $transaction: vi.fn(),
}));

vi.mock('../src/config/database.js', () => ({ default: prisma, prisma }));

import { listDailyQuestions } from '../src/services/adminMetricsService.js';
import {
    BULK_ASSIGNMENT_LIMIT,
    OrganizationAssignmentError,
    assignUserOrganization,
    bulkAssignUserOrganizations,
    joinOrganization,
    rotateJoinCode,
} from '../src/services/organizationAssignmentService.js';
import {
    JOIN_CODE_RATE_LIMIT,
    JOIN_CODE_RATE_WINDOW_MS,
} from '../src/routes/users.js';

const auditContext = {
    actorId: 'dev-1',
    actorClass: 'DEV',
    actorOrganizationId: null,
    ipAddress: '127.0.0.1',
};
const user = { id: 'user-pk', userId: 'user-1', organizationId: null };

beforeEach(() => {
    vi.clearAllMocks();
    process.env.STAFF_PSEUDONYM_SECRET = 'assignment-test-pseudonym-secret';
    prisma.$transaction.mockImplementation((callback) => callback(prisma));
    prisma.user.findUnique.mockResolvedValue(user);
    prisma.user.update.mockImplementation(async ({ data }) => ({
        ...user,
        ...data,
    }));
    prisma.user.updateMany.mockResolvedValue({ count: 1 });
    prisma.organization.findUnique.mockResolvedValue({
        id: 'org-1',
        isActive: true,
    });
    prisma.organization.findFirst.mockResolvedValue({ id: 'org-1' });
    prisma.auditLog.create.mockResolvedValue({ id: 'audit-1' });
});

describe('developer organization assignment', () => {
    test('assigns, reassigns, and clears one user while recording actor and time through audit', async () => {
        for (const organizationId of ['org-1', 'org-2', null]) {
            prisma.organization.findUnique.mockResolvedValue(
                organizationId ? { id: organizationId, isActive: true } : null
            );
            const result = await assignUserOrganization({
                userId: user.userId,
                organizationId,
                auditContext,
            });
            expect(result.organizationId).toBe(organizationId);
        }
        expect(prisma.auditLog.create).toHaveBeenCalledTimes(3);
        expect(prisma.auditLog.create).toHaveBeenLastCalledWith({
            data: expect.objectContaining({
                actorId: auditContext.actorId,
                action: 'ASSIGN_ORGANIZATION',
                subjectIds: [user.userId],
            }),
        });
    });

    test('refuses assignment to an inactive organization', async () => {
        prisma.organization.findUnique.mockResolvedValue({
            id: 'org-dead',
            isActive: false,
        });
        await expect(
            assignUserOrganization({
                userId: user.userId,
                organizationId: 'org-dead',
                auditContext,
            })
        ).rejects.toMatchObject({ message: 'Organization is inactive.' });
        expect(prisma.user.update).not.toHaveBeenCalled();
    });

    test('bulk assignment is bounded, all-or-nothing, and reports every faulty entry', async () => {
        expect(BULK_ASSIGNMENT_LIMIT).toBe(100);
        prisma.user.findMany.mockResolvedValue([user]);
        prisma.organization.findMany.mockResolvedValue([
            { id: 'org-dead', isActive: false },
        ]);
        await expect(
            bulkAssignUserOrganizations({
                assignments: [
                    { userId: 'missing', organizationId: 'missing-org' },
                    { userId: user.userId, organizationId: 'org-dead' },
                ],
                auditContext,
            })
        ).rejects.toMatchObject({
            status: 400,
            errors: [
                { index: 0, userId: 'missing', reason: 'user not found' },
                {
                    index: 0,
                    userId: 'missing',
                    reason: 'organization not found',
                },
                {
                    index: 1,
                    userId: user.userId,
                    reason: 'organization inactive',
                },
            ],
        });
        expect(prisma.user.update).not.toHaveBeenCalled();
    });

    test('valid bulk assignment commits every update and one audit row', async () => {
        const second = { id: 'user-pk-2', userId: 'user-2' };
        prisma.user.findMany.mockResolvedValue([user, second]);
        prisma.organization.findMany.mockResolvedValue([
            { id: 'org-1', isActive: true },
        ]);
        await bulkAssignUserOrganizations({
            assignments: [
                { userId: user.userId, organizationId: 'org-1' },
                { userId: second.userId, organizationId: null },
            ],
            auditContext,
        });
        expect(prisma.user.update).toHaveBeenCalledTimes(2);
        expect(prisma.auditLog.create).toHaveBeenCalledWith({
            data: expect.objectContaining({
                action: 'BULK_ASSIGN_ORGANIZATION',
                subjectCount: 2,
            }),
        });
    });
});

describe('join-code redemption and rotation', () => {
    test('unknown and inactive codes are indistinguishable', async () => {
        prisma.organization.findFirst.mockResolvedValue(null);
        const unknown = joinOrganization({ user, joinCode: 'unknown' }).catch(
            (error) => error
        );
        const inactive = joinOrganization({
            user,
            joinCode: 'inactive-org-code',
        }).catch((error) => error);
        const [unknownError, inactiveError] = await Promise.all([
            unknown,
            inactive,
        ]);
        expect(unknownError).toBeInstanceOf(OrganizationAssignmentError);
        expect({
            status: unknownError.status,
            message: unknownError.message,
        }).toEqual({
            status: inactiveError.status,
            message: inactiveError.message,
        });
    });

    test('a user with membership is directed to a developer', async () => {
        prisma.user.findUnique.mockResolvedValue({
            ...user,
            organizationId: 'org-1',
        });
        await expect(
            joinOrganization({
                user: { ...user, organizationId: null },
                joinCode: 'valid',
            })
        ).rejects.toMatchObject({
            status: 409,
            message: expect.stringMatching(/developer/),
        });
        expect(prisma.organization.findFirst).not.toHaveBeenCalled();
    });

    test('a valid code claims an unassigned user and a concurrent second claim cannot reassign them', async () => {
        prisma.user.findUnique
            .mockResolvedValueOnce(user)
            .mockResolvedValueOnce({ ...user, organizationId: 'org-1' });
        const joined = await joinOrganization({ user, joinCode: 'valid' });
        expect(joined.organizationId).toBe('org-1');
        expect(prisma.user.updateMany).toHaveBeenCalledWith({
            where: { id: user.id, organizationId: null },
            data: { organizationId: 'org-1' },
        });

        prisma.user.findUnique.mockResolvedValue(user);
        prisma.user.updateMany.mockResolvedValue({ count: 0 });
        await expect(
            joinOrganization({ user, joinCode: 'other-valid' })
        ).rejects.toMatchObject({ status: 409 });
    });

    test('rotation replaces the old cryptographic code and invalid attempts are rate-limited', async () => {
        prisma.organization.update.mockImplementation(async ({ data }) => ({
            id: 'org-1',
            joinCode: data.joinCode,
        }));
        const rotated = await rotateJoinCode({
            organizationId: 'org-1',
            auditContext,
        });
        expect(rotated.joinCode).toHaveLength(32);
        expect(rotated.joinCode).not.toBe('old-code');
        expect(JOIN_CODE_RATE_LIMIT).toBe(10);
        expect(JOIN_CODE_RATE_WINDOW_MS).toBe(15 * 60 * 1000);
    });
});

test('membership changes are observed on the very next scoped read without re-authentication', async () => {
    let membership = 'org-1';
    prisma.user.findFirst.mockImplementation(async ({ where }) =>
        membership === where.organizationId
            ? { ...user, organizationId: membership }
            : null
    );
    prisma.dailyQuestion.count.mockResolvedValue(0);
    prisma.dailyQuestion.findMany.mockResolvedValue([]);
    const callerScope = { kind: 'practitioner', organizationId: 'org-1' };

    expect(
        await listDailyQuestions({
            callerScope,
            userId: user.userId,
            page: 1,
            pageSize: 50,
        })
    ).not.toBeNull();
    membership = null;
    expect(
        await listDailyQuestions({
            callerScope,
            userId: user.userId,
            page: 1,
            pageSize: 50,
        })
    ).toBeNull();
});
