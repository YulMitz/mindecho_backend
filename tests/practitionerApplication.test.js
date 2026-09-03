import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { beforeEach, describe, expect, test, vi } from 'vitest';

const prisma = vi.hoisted(() => ({
    organization: { findFirst: vi.fn() },
    staffAccount: {
        findUnique: vi.fn(),
        create: vi.fn(),
        update: vi.fn(),
    },
    staffRefreshToken: { updateMany: vi.fn() },
    practitionerApplication: {
        findFirst: vi.fn(),
        findUnique: vi.fn(),
        findMany: vi.fn(),
        create: vi.fn(),
        updateMany: vi.fn(),
    },
    auditLog: { create: vi.fn() },
    $transaction: vi.fn(),
}));

vi.mock('../src/config/database.js', () => ({ default: prisma, prisma }));

import {
    ApplicationDecisionError,
    approveApplication,
    deactivatePractitioner,
    rejectApplication,
    submitApplication,
} from '../src/services/practitionerApplicationService.js';

const application = {
    id: 'application-1',
    applicantName: 'Dr Example',
    email: 'doctor@example.com',
    jobTitle: 'Counsellor',
    organizationId: 'org-1',
    state: 'PENDING',
    organization: { id: 'org-1', isActive: true },
};
const auditContext = {
    actorId: 'dev-1',
    actorClass: 'DEV',
    actorOrganizationId: null,
    ipAddress: '127.0.0.1',
};

beforeEach(() => {
    vi.clearAllMocks();
    prisma.$transaction.mockImplementation((callback) => callback(prisma));
    prisma.organization.findFirst.mockResolvedValue({ id: 'org-1' });
    prisma.staffAccount.findUnique.mockResolvedValue(null);
    prisma.practitionerApplication.findFirst.mockResolvedValue(null);
    prisma.practitionerApplication.create.mockResolvedValue({
        id: 'application-1',
    });
    prisma.practitionerApplication.findUnique.mockResolvedValue(application);
    prisma.practitionerApplication.updateMany.mockResolvedValue({ count: 1 });
    prisma.staffAccount.create.mockResolvedValue({
        id: 'staff-1',
        email: application.email,
        name: application.applicantName,
        jobTitle: application.jobTitle,
        organizationId: application.organizationId,
        applicationId: application.id,
    });
    prisma.auditLog.create.mockResolvedValue({ id: 'audit-1' });
});

describe('public practitioner application', () => {
    const payload = {
        applicantName: ' Dr Example ',
        email: ' Doctor@Example.com ',
        jobTitle: ' Counsellor ',
        organizationId: 'org-1',
        affiliationEvidence: ' Staff directory entry ',
    };

    test('accepts a normalized application only for an active organization', async () => {
        const result = await submitApplication(payload);
        expect(result.message).toMatch(/received for review/);
        expect(prisma.practitionerApplication.create).toHaveBeenCalledWith({
            data: {
                applicantName: 'Dr Example',
                email: 'doctor@example.com',
                jobTitle: 'Counsellor',
                organizationId: 'org-1',
                affiliationEvidence: 'Staff directory entry',
            },
        });
    });

    test.each(['existing account', 'pending application'])(
        'does not reveal an %s and does not create a duplicate',
        async (kind) => {
            if (kind === 'existing account') {
                prisma.staffAccount.findUnique.mockResolvedValue({
                    id: 'staff-1',
                });
            } else {
                prisma.practitionerApplication.findFirst.mockResolvedValue({
                    id: 'pending-1',
                });
            }
            const result = await submitApplication(payload);
            expect(result.message).toMatch(/received for review/);
            expect(
                prisma.practitionerApplication.create
            ).not.toHaveBeenCalled();
        }
    );

    test('refuses an unknown or inactive organization', async () => {
        prisma.organization.findFirst.mockResolvedValue(null);
        await expect(submitApplication(payload)).rejects.toMatchObject({
            status: 400,
            message: 'Organization is unavailable.',
        });
    });
});

describe('developer application decisions', () => {
    test('approval is atomic, linked to the application, audited, and returns a one-time password', async () => {
        const result = await approveApplication({
            applicationId: application.id,
            developerId: 'dev-1',
            auditContext,
        });
        expect(result.initialPassword).toHaveLength(32);
        expect(prisma.staffAccount.create).toHaveBeenCalledWith(
            expect.objectContaining({
                data: expect.objectContaining({
                    applicationId: application.id,
                }),
            })
        );
        expect(prisma.practitionerApplication.updateMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: { id: application.id, state: 'PENDING' },
            })
        );
        expect(prisma.auditLog.create).toHaveBeenCalledWith(
            expect.objectContaining({
                data: expect.objectContaining({
                    action: 'APPROVE_APPLICATION',
                }),
            })
        );
    });

    test('approval refuses a decided application or inactive organization', async () => {
        prisma.practitionerApplication.findUnique.mockResolvedValue({
            ...application,
            state: 'REJECTED',
        });
        await expect(
            approveApplication({
                applicationId: application.id,
                developerId: 'dev-1',
                auditContext,
            })
        ).rejects.toBeInstanceOf(ApplicationDecisionError);
        expect(prisma.staffAccount.create).not.toHaveBeenCalled();
    });

    test('rejection requires a reason and cannot decide an application twice', async () => {
        await expect(
            rejectApplication({
                applicationId: application.id,
                developerId: 'dev-1',
                reason: ' ',
                auditContext,
            })
        ).rejects.toMatchObject({ status: 400 });
        prisma.practitionerApplication.updateMany.mockResolvedValue({
            count: 0,
        });
        prisma.practitionerApplication.findUnique.mockResolvedValue({
            id: application.id,
        });
        await expect(
            rejectApplication({
                applicationId: application.id,
                developerId: 'dev-1',
                reason: 'Insufficient evidence',
                auditContext,
            })
        ).rejects.toMatchObject({ status: 409 });
    });

    test('deactivation revokes refresh tokens without deleting application history', async () => {
        prisma.staffAccount.findUnique.mockResolvedValue({
            id: 'staff-1',
            applicationId: application.id,
        });
        const result = await deactivatePractitioner({
            staffId: 'staff-1',
            auditContext,
        });
        expect(result).toMatchObject({
            isActive: false,
            applicationId: application.id,
        });
        expect(prisma.staffRefreshToken.updateMany).toHaveBeenCalledWith({
            where: { staffAccountId: 'staff-1', revokedAt: null },
            data: { revokedAt: expect.any(Date) },
        });
        expect(
            prisma.practitionerApplication.updateMany
        ).not.toHaveBeenCalled();
    });
});

test('application approval is the only production StaffAccount creation path', async () => {
    const root = new URL('../', import.meta.url).pathname;
    const files = [];
    for (const directory of ['src', 'scripts', 'prisma']) {
        async function walk(current) {
            for (const entry of await readdir(current, {
                withFileTypes: true,
            })) {
                const target = path.join(current, entry.name);
                if (entry.isDirectory()) await walk(target);
                else if (/\.(js|sql)$/.test(entry.name)) files.push(target);
            }
        }
        await walk(path.join(root, directory));
    }
    const creationSites = [];
    for (const file of files) {
        const source = await readFile(file, 'utf8');
        if (/staffAccount\.create\s*\(/.test(source)) {
            creationSites.push(path.relative(root, file));
        }
    }
    expect(creationSites).toEqual([
        'src/services/practitionerApplicationService.js',
    ]);
});
