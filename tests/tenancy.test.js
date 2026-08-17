import { beforeEach, describe, expect, test, vi } from 'vitest';

const prisma = vi.hoisted(() => ({
    user: {
        findUnique: vi.fn(),
        findFirst: vi.fn(),
        findMany: vi.fn(),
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
}));

vi.mock('../src/config/database.js', () => ({ default: prisma, prisma }));

import {
    listDailyQuestions,
    listScaleSessions,
} from '../src/services/adminMetricsService.js';

const developerScope = { kind: 'developer' };
const practitionerScope = {
    kind: 'practitioner',
    organizationId: 'org-a',
};
const identifyingUser = {
    id: 'user-pk-a',
    userId: 'public-user-a',
    name: 'Identifying Name',
    email: 'identifying@example.com',
    nickname: 'Nickname',
    avatar: 'https://example.com/avatar.png',
    dateOfBirth: new Date('2000-01-01T00:00:00.000Z'),
    organizationId: 'org-a',
};

beforeEach(() => {
    vi.clearAllMocks();
    process.env.STAFF_PSEUDONYM_SECRET = 'test-pseudonym-secret';
    prisma.dailyQuestion.count.mockResolvedValue(0);
    prisma.dailyQuestion.findMany.mockResolvedValue([]);
    prisma.scaleSession.findMany.mockResolvedValue([]);
});

describe('organization tenancy in shared metrics services', () => {
    test('throws before querying when caller scope is missing', async () => {
        await expect(
            listDailyQuestions({ userId: identifyingUser.userId })
        ).rejects.toThrow('callerScope is required');
        expect(prisma.user.findUnique).not.toHaveBeenCalled();
        expect(prisma.user.findFirst).not.toHaveBeenCalled();

        await expect(
            listScaleSessions({ userId: identifyingUser.userId })
        ).rejects.toThrow('callerScope is required');
    });

    test('practitioner lookup scopes by organization and returns only a stable pseudonym', async () => {
        prisma.user.findFirst.mockResolvedValue(identifyingUser);

        const first = await listDailyQuestions({
            callerScope: practitionerScope,
            userId: identifyingUser.userId,
            page: 1,
            pageSize: 50,
        });
        const second = await listDailyQuestions({
            callerScope: practitionerScope,
            userId: identifyingUser.userId,
            page: 1,
            pageSize: 50,
        });

        expect(prisma.user.findFirst).toHaveBeenCalledWith({
            where: {
                userId: identifyingUser.userId,
                organizationId: 'org-a',
            },
            select: expect.any(Object),
        });
        expect(first.user).toEqual({
            organizationId: 'org-a',
            pseudonym: expect.stringMatching(/^subject-[a-f0-9]{16}$/),
        });
        expect(second.user.pseudonym).toBe(first.user.pseudonym);
        for (const field of [
            'id',
            'userId',
            'name',
            'email',
            'nickname',
            'avatar',
            'dateOfBirth',
        ]) {
            expect(first.user).not.toHaveProperty(field);
        }
    });

    test('out-of-organization and unknown subjects both return the same null result', async () => {
        prisma.user.findFirst.mockResolvedValue(null);

        const outOfOrganization = await listDailyQuestions({
            callerScope: practitionerScope,
            userId: 'known-in-org-b',
        });
        const unknown = await listDailyQuestions({
            callerScope: practitionerScope,
            userId: 'does-not-exist',
        });

        expect(outOfOrganization).toBeNull();
        expect(unknown).toBeNull();
        expect(prisma.dailyQuestion.findMany).not.toHaveBeenCalled();
    });

    test('developer lookup remains unrestricted and preserves the existing response shape', async () => {
        prisma.user.findUnique.mockResolvedValue(identifyingUser);

        const result = await listDailyQuestions({
            callerScope: developerScope,
            userId: identifyingUser.userId,
        });

        expect(prisma.user.findUnique).toHaveBeenCalledWith({
            where: { userId: identifyingUser.userId },
            select: expect.any(Object),
        });
        expect(result.user).toStrictEqual(identifyingUser);
    });
});
