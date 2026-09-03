import crypto from 'node:crypto';
import prisma from '../config/database.js';
import { AUDIT_ACTIONS, recordAudit } from './auditService.js';

export const BULK_ASSIGNMENT_LIMIT = 100;

export class OrganizationAssignmentError extends Error {
    constructor(message, status = 400, errors) {
        super(message);
        this.name = 'OrganizationAssignmentError';
        this.status = status;
        if (errors) this.errors = errors;
    }
}

export const generateJoinCode = () =>
    crypto.randomBytes(24).toString('base64url');

async function writeWithUniqueJoinCode(write) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
            return await write(generateJoinCode());
        } catch (error) {
            const target = String(error?.meta?.target || '');
            if (error?.code !== 'P2002' || !target.includes('join_code')) {
                throw error;
            }
        }
    }
    throw new Error('Could not allocate a unique join code');
}

export async function listOrganizations() {
    return prisma.organization.findMany({
        orderBy: { name: 'asc' },
        select: {
            id: true,
            name: true,
            type: true,
            code: true,
            joinCode: true,
            isActive: true,
            createdAt: true,
            _count: { select: { users: true, staffAccounts: true } },
        },
    });
}

export async function createOrganization({ name, type, code }) {
    const data = {
        name: name?.trim(),
        type: type?.trim(),
        code: code?.trim(),
    };
    if (Object.values(data).some((value) => !value)) {
        throw new OrganizationAssignmentError(
            'name, type, and code are required.'
        );
    }
    return writeWithUniqueJoinCode((joinCode) =>
        prisma.organization.create({ data: { ...data, joinCode } })
    );
}

async function validateOrganization(client, organizationId) {
    if (organizationId == null) return null;
    const organization = await client.organization.findUnique({
        where: { id: organizationId },
        select: { id: true, isActive: true },
    });
    if (!organization)
        throw new OrganizationAssignmentError('Organization not found.', 404);
    if (!organization.isActive) {
        throw new OrganizationAssignmentError('Organization is inactive.');
    }
    return organization;
}

export async function assignUserOrganization({
    userId,
    organizationId,
    auditContext,
}) {
    return prisma.$transaction(async (tx) => {
        const user = await tx.user.findUnique({
            where: { userId },
            select: { id: true, userId: true },
        });
        if (!user)
            throw new OrganizationAssignmentError('User not found.', 404);
        await validateOrganization(tx, organizationId);
        const updated = await tx.user.update({
            where: { id: user.id },
            data: { organizationId: organizationId || null },
            select: {
                id: true,
                userId: true,
                organizationId: true,
                updatedAt: true,
            },
        });
        await recordAudit(
            {
                auditContext,
                action: AUDIT_ACTIONS.ASSIGN_ORGANIZATION,
                resource: 'user-organization-membership',
                subjectIds: [user.userId],
                outcome: 'SERVED',
            },
            tx
        );
        return updated;
    });
}

export async function bulkAssignUserOrganizations({
    assignments,
    auditContext,
}) {
    if (!Array.isArray(assignments) || assignments.length === 0) {
        throw new OrganizationAssignmentError('assignments must not be empty.');
    }
    if (assignments.length > BULK_ASSIGNMENT_LIMIT) {
        throw new OrganizationAssignmentError(
            `assignments cannot exceed ${BULK_ASSIGNMENT_LIMIT}.`
        );
    }

    const userIds = assignments.map((item) => item?.userId);
    const organizationIds = [
        ...new Set(
            assignments
                .map((item) => item?.organizationId)
                .filter((value) => value != null)
        ),
    ];
    const [users, organizations] = await Promise.all([
        prisma.user.findMany({
            where: {
                userId: {
                    in: userIds.filter((value) => typeof value === 'string'),
                },
            },
            select: { id: true, userId: true },
        }),
        prisma.organization.findMany({
            where: { id: { in: organizationIds } },
            select: { id: true, isActive: true },
        }),
    ]);
    const usersById = new Map(users.map((user) => [user.userId, user]));
    const organizationsById = new Map(
        organizations.map((organization) => [organization.id, organization])
    );
    const errors = [];
    assignments.forEach((item, index) => {
        if (!item || typeof item.userId !== 'string' || !item.userId.trim()) {
            errors.push({
                index,
                userId: item?.userId ?? null,
                reason: 'invalid userId',
            });
            return;
        }
        if (!usersById.has(item.userId)) {
            errors.push({
                index,
                userId: item.userId,
                reason: 'user not found',
            });
        }
        if (item.organizationId != null) {
            const organization = organizationsById.get(item.organizationId);
            if (!organization) {
                errors.push({
                    index,
                    userId: item.userId,
                    reason: 'organization not found',
                });
            } else if (!organization.isActive) {
                errors.push({
                    index,
                    userId: item.userId,
                    reason: 'organization inactive',
                });
            }
        }
    });
    if (errors.length) {
        throw new OrganizationAssignmentError(
            'No assignments were changed because one or more entries are invalid.',
            400,
            errors
        );
    }

    return prisma.$transaction(async (tx) => {
        const updated = [];
        for (const item of assignments) {
            const user = usersById.get(item.userId);
            updated.push(
                await tx.user.update({
                    where: { id: user.id },
                    data: { organizationId: item.organizationId || null },
                    select: {
                        userId: true,
                        organizationId: true,
                        updatedAt: true,
                    },
                })
            );
        }
        await recordAudit(
            {
                auditContext,
                action: AUDIT_ACTIONS.BULK_ASSIGN_ORGANIZATION,
                resource: 'user-organization-membership',
                subjectIds: assignments.map((item) => item.userId),
                outcome: 'SERVED',
            },
            tx
        );
        return updated;
    });
}

export async function rotateJoinCode({ organizationId, auditContext }) {
    return prisma.$transaction(async (tx) => {
        const organization = await tx.organization.findUnique({
            where: { id: organizationId },
            select: { id: true },
        });
        if (!organization)
            throw new OrganizationAssignmentError(
                'Organization not found.',
                404
            );

        let updated;
        for (let attempt = 0; attempt < 3; attempt += 1) {
            try {
                updated = await tx.organization.update({
                    where: { id: organizationId },
                    data: { joinCode: generateJoinCode() },
                    select: { id: true, joinCode: true, updatedAt: true },
                });
                break;
            } catch (error) {
                if (error?.code !== 'P2002' || attempt === 2) throw error;
            }
        }
        await recordAudit(
            {
                auditContext,
                action: AUDIT_ACTIONS.ROTATE_JOIN_CODE,
                resource: 'organization-join-code',
                subjectIds: [organizationId],
                outcome: 'SERVED',
            },
            tx
        );
        return updated;
    });
}

export async function joinOrganization({ user, joinCode }) {
    const code = joinCode?.trim();
    if (!code) throw new OrganizationAssignmentError('Join code is invalid.');
    return prisma.$transaction(async (tx) => {
        const currentUser = await tx.user.findUnique({
            where: { id: user.id },
            select: { id: true, organizationId: true },
        });
        if (currentUser?.organizationId) {
            throw new OrganizationAssignmentError(
                'You already belong to an organization. Contact a developer to change it.',
                409
            );
        }
        const organization = await tx.organization.findFirst({
            where: { joinCode: code, isActive: true },
            select: { id: true },
        });
        if (!organization)
            throw new OrganizationAssignmentError('Join code is invalid.');
        const claimed = await tx.user.updateMany({
            where: { id: user.id, organizationId: null },
            data: { organizationId: organization.id },
        });
        if (claimed.count !== 1) {
            throw new OrganizationAssignmentError(
                'You already belong to an organization. Contact a developer to change it.',
                409
            );
        }
        return tx.user.findUnique({
            where: { id: user.id },
            select: { userId: true, organizationId: true, updatedAt: true },
        });
    });
}
