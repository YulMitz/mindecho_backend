import bcrypt from 'bcryptjs';
import prisma from '../config/database.js';
import { AUDIT_ACTIONS, recordAudit } from './auditService.js';

// Self-service account deletion (App Store Review Guideline 5.1.1(v)).
//
// Wrong passwords answer 403, never 401: both frontends treat 401 as an expired
// session and force a logout, which would hide the "wrong password" message.

export class AccountDeletionError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

const SELF_DELETABLE_USER_ROLES = new Set(['USER']);

const requirePassword = (password) => {
    if (typeof password !== 'string' || !password) {
        throw new AccountDeletionError(400, 'Password is required.');
    }
};

const verifyPassword = async (password, hash) => {
    if (!hash || !(await bcrypt.compare(password, hash))) {
        throw new AccountDeletionError(403, 'Incorrect password.');
    }
};

/**
 * Permanently delete an App user and every row that belongs to them.
 *
 * ChatSession / Message / MentalHealthMetric store the public `userId`, while
 * Diary / DiaryEntry store the internal `id`, and none of them has a FK to
 * User, so they are removed explicitly. Every other user-owned table cascades.
 *
 * @param {{ userRecordId: string, password: unknown }} input
 */
export async function deleteUserAccount({ userRecordId, password }) {
    requirePassword(password);
    const user = await prisma.user.findUnique({
        where: { id: userRecordId },
        select: { id: true, userId: true, role: true, password: true },
    });
    if (!user) throw new AccountDeletionError(404, 'User not found.');
    // DEV accounts may be referenced by PractitionerApplication (onDelete: Restrict).
    if (!SELF_DELETABLE_USER_ROLES.has(user.role)) {
        throw new AccountDeletionError(
            403,
            'This account cannot be self-deleted. Please contact an administrator.'
        );
    }
    await verifyPassword(password, user.password);

    const ownedBy = { in: [user.id, user.userId] };
    await prisma.$transaction([
        prisma.message.deleteMany({ where: { userId: ownedBy } }),
        prisma.chatSession.deleteMany({ where: { userId: ownedBy } }),
        prisma.diaryEntry.deleteMany({ where: { userId: ownedBy } }),
        prisma.diary.deleteMany({ where: { userId: ownedBy } }),
        prisma.mentalHealthMetric.deleteMany({ where: { userId: ownedBy } }),
        prisma.user.delete({ where: { id: user.id } }),
    ]);
}

/**
 * Permanently delete a practitioner (staff) account, its refresh tokens
 * (cascade) and its onboarding application (contains personal data).
 * The deletion itself is written to the audit log, which keeps only the id.
 *
 * @param {{ staff: { id: string, password: string, applicationId?: string|null },
 *           password: unknown, auditContext: object }} input
 */
export async function deleteStaffAccount({ staff, password, auditContext }) {
    requirePassword(password);
    await verifyPassword(password, staff.password);

    await prisma.$transaction(async (tx) => {
        await recordAudit(
            {
                auditContext,
                action: AUDIT_ACTIONS.DELETE_OWN_ACCOUNT,
                resource: 'staff-account',
                outcome: 'SERVED',
            },
            tx
        );
        // Staff must go before its application: staff → application is Restrict.
        await tx.staffAccount.delete({ where: { id: staff.id } });
        if (staff.applicationId) {
            await tx.practitionerApplication.delete({
                where: { id: staff.applicationId },
            });
        }
    });
}
