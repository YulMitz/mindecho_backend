import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { PrismaClient } from '../../prisma-client/index.js';

const prisma = new PrismaClient();
const suffix = `${Date.now()}`;
let organization;
let developer;
let audit;

beforeAll(async () => {
    organization = await prisma.organization.create({
        data: {
            name: `Audit Org ${suffix}`,
            type: 'test',
            code: `audit-org-${suffix}`,
            joinCode: `audit-join-${suffix}`,
        },
    });
    developer = await prisma.user.create({
        data: {
            userId: `audit-dev-${suffix}`,
            email: `audit-dev-${suffix}@example.com`,
            password: 'not-used',
            name: 'Audit Developer',
            dateOfBirth: new Date('2000-01-01T00:00:00Z'),
            role: 'DEV',
        },
    });
    audit = await prisma.auditLog.create({
        data: {
            actorId: developer.id,
            actorClass: 'DEV',
            actorOrganizationId: organization.id,
            action: 'INTEGRATION_TEST',
            resource: 'test-resource',
            subjectIds: ['subject-1'],
            subjectCount: 1,
            outcome: 'SERVED',
            ipAddress: '127.0.0.1',
        },
    });
});

afterAll(async () => {
    await prisma.$disconnect();
});

describe('database-enforced onboarding invariants', () => {
    test('audit rows reject update and delete through the application Prisma client', async () => {
        await expect(
            prisma.auditLog.update({
                where: { id: audit.id },
                data: { action: 'TAMPERED' },
            })
        ).rejects.toThrow(/audit_logs rows are immutable/);
        await expect(
            prisma.auditLog.delete({ where: { id: audit.id } })
        ).rejects.toThrow(/audit_logs rows are immutable/);
        await expect(
            prisma.auditLog.findUnique({ where: { id: audit.id } })
        ).resolves.toMatchObject({
            action: 'INTEGRATION_TEST',
        });
    });

    test('partial case-insensitive index permits only one pending application per address', async () => {
        const email = `Pending-${suffix}@Example.com`;
        await prisma.practitionerApplication.create({
            data: {
                applicantName: 'Pending One',
                email,
                jobTitle: 'Counsellor',
                organizationId: organization.id,
                affiliationEvidence: 'Evidence',
            },
        });
        await expect(
            prisma.practitionerApplication.create({
                data: {
                    applicantName: 'Pending Two',
                    email: email.toLowerCase(),
                    jobTitle: 'Counsellor',
                    organizationId: organization.id,
                    affiliationEvidence: 'Other evidence',
                },
            })
        ).rejects.toMatchObject({ code: 'P2002' });
    });
});
