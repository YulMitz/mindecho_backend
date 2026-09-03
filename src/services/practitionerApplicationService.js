import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import prisma from '../config/database.js';
import { AUDIT_ACTIONS, recordAudit } from './auditService.js';

const PUBLIC_ACCEPTED = Object.freeze({
    message: 'If the application is eligible, it has been received for review.',
});

export class ApplicationDecisionError extends Error {
    constructor(message, status = 409) {
        super(message);
        this.name = 'ApplicationDecisionError';
        this.status = status;
    }
}

export async function listPublicOrganizations() {
    return prisma.organization.findMany({
        where: { isActive: true },
        orderBy: { name: 'asc' },
        select: { id: true, name: true, type: true },
    });
}

export async function submitApplication({
    applicantName,
    email,
    jobTitle,
    organizationId,
    affiliationEvidence,
}) {
    const normalized = {
        applicantName: applicantName?.trim(),
        email: email?.trim().toLowerCase(),
        jobTitle: jobTitle?.trim(),
        organizationId: organizationId?.trim(),
        affiliationEvidence: affiliationEvidence?.trim(),
    };
    if (Object.values(normalized).some((value) => !value)) {
        throw new ApplicationDecisionError(
            'All application fields are required.',
            400
        );
    }

    const organization = await prisma.organization.findFirst({
        where: { id: normalized.organizationId, isActive: true },
        select: { id: true },
    });
    if (!organization) {
        throw new ApplicationDecisionError('Organization is unavailable.', 400);
    }

    const [existingStaff, pending] = await Promise.all([
        prisma.staffAccount.findUnique({
            where: { email: normalized.email },
            select: { id: true },
        }),
        prisma.practitionerApplication.findFirst({
            where: { email: normalized.email, state: 'PENDING' },
            select: { id: true },
        }),
    ]);
    if (existingStaff || pending) return PUBLIC_ACCEPTED;

    try {
        await prisma.practitionerApplication.create({ data: normalized });
    } catch (error) {
        if (error?.code !== 'P2002') throw error;
    }
    return PUBLIC_ACCEPTED;
}

export async function listApplications({ state } = {}) {
    return prisma.practitionerApplication.findMany({
        ...(state && { where: { state } }),
        orderBy: { createdAt: 'desc' },
        include: {
            organization: { select: { id: true, name: true, isActive: true } },
            decidingDeveloper: {
                select: { id: true, userId: true, name: true },
            },
            staffAccount: { select: { id: true, isActive: true } },
        },
    });
}

export async function approveApplication({
    applicationId,
    developerId,
    auditContext,
}) {
    const initialPassword = crypto.randomBytes(24).toString('base64url');
    const passwordHash = await bcrypt.hash(initialPassword, 12);

    const staff = await prisma.$transaction(async (tx) => {
        const application = await tx.practitionerApplication.findUnique({
            where: { id: applicationId },
            include: { organization: true },
        });
        if (!application)
            throw new ApplicationDecisionError('Application not found.', 404);
        if (application.state !== 'PENDING') {
            throw new ApplicationDecisionError(
                'Application has already been decided.'
            );
        }
        if (!application.organization.isActive) {
            throw new ApplicationDecisionError('Organization is inactive.');
        }
        const existing = await tx.staffAccount.findUnique({
            where: { email: application.email },
            select: { id: true },
        });
        if (existing)
            throw new ApplicationDecisionError(
                'A staff account already exists.'
            );

        const claimed = await tx.practitionerApplication.updateMany({
            where: { id: application.id, state: 'PENDING' },
            data: {
                state: 'APPROVED',
                decidingDeveloperId: developerId,
                decidedAt: new Date(),
                rejectionReason: null,
            },
        });
        if (claimed.count !== 1) {
            throw new ApplicationDecisionError(
                'Application has already been decided.'
            );
        }
        const created = await tx.staffAccount.create({
            data: {
                email: application.email,
                password: passwordHash,
                name: application.applicantName,
                jobTitle: application.jobTitle,
                organizationId: application.organizationId,
                applicationId: application.id,
            },
            select: {
                id: true,
                email: true,
                name: true,
                jobTitle: true,
                organizationId: true,
                applicationId: true,
            },
        });
        await recordAudit(
            {
                auditContext,
                action: AUDIT_ACTIONS.APPROVE_APPLICATION,
                resource: 'practitioner-application',
                subjectIds: [application.id, created.id],
                outcome: 'SERVED',
            },
            tx
        );
        return created;
    });

    return { staff, initialPassword };
}

export async function rejectApplication({
    applicationId,
    developerId,
    reason,
    auditContext,
}) {
    const rejectionReason = reason?.trim();
    if (!rejectionReason) {
        throw new ApplicationDecisionError(
            'Rejection reason is required.',
            400
        );
    }
    return prisma.$transaction(async (tx) => {
        const claimed = await tx.practitionerApplication.updateMany({
            where: { id: applicationId, state: 'PENDING' },
            data: {
                state: 'REJECTED',
                decidingDeveloperId: developerId,
                decidedAt: new Date(),
                rejectionReason,
            },
        });
        if (claimed.count !== 1) {
            const exists = await tx.practitionerApplication.findUnique({
                where: { id: applicationId },
                select: { id: true },
            });
            throw new ApplicationDecisionError(
                exists
                    ? 'Application has already been decided.'
                    : 'Application not found.',
                exists ? 409 : 404
            );
        }
        await recordAudit(
            {
                auditContext,
                action: AUDIT_ACTIONS.REJECT_APPLICATION,
                resource: 'practitioner-application',
                subjectIds: [applicationId],
                outcome: 'SERVED',
            },
            tx
        );
        return tx.practitionerApplication.findUnique({
            where: { id: applicationId },
        });
    });
}

export async function deactivatePractitioner({ staffId, auditContext }) {
    return prisma.$transaction(async (tx) => {
        const staff = await tx.staffAccount.findUnique({
            where: { id: staffId },
            select: { id: true, applicationId: true },
        });
        if (!staff)
            throw new ApplicationDecisionError('Practitioner not found.', 404);
        await tx.staffAccount.update({
            where: { id: staffId },
            data: { isActive: false },
        });
        await tx.staffRefreshToken.updateMany({
            where: { staffAccountId: staffId, revokedAt: null },
            data: { revokedAt: new Date() },
        });
        await recordAudit(
            {
                auditContext,
                action: AUDIT_ACTIONS.DEACTIVATE_PRACTITIONER,
                resource: 'staff-account',
                subjectIds: [staffId],
                outcome: 'SERVED',
            },
            tx
        );
        return {
            id: staffId,
            isActive: false,
            applicationId: staff.applicationId,
        };
    });
}
