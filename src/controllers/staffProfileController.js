import prisma from '../config/database.js';
import {
    AUDIT_ACTIONS,
    auditContextFromRequest,
    recordAudit,
} from '../services/auditService.js';
import {
    AccountDeletionError,
    deleteStaffAccount,
} from '../services/accountDeletionService.js';

const profile = (staff) => ({
    name: staff.name,
    jobTitle: staff.jobTitle,
    email: staff.email,
    organizationName: staff.organization.name,
    role: staff.role,
});

export const getProfile = (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ profile: profile(req.staff) });
};

export const updateProfile = async (req, res, next) => {
    const body = req.body;
    if (
        !body ||
        Array.isArray(body) ||
        Object.keys(body).some((key) => !['name', 'jobTitle'].includes(key)) ||
        !Object.keys(body).length ||
        Object.values(body).some(
            (value) =>
                typeof value !== 'string' ||
                !value.trim() ||
                value.trim().length > 100
        )
    ) {
        return res
            .status(400)
            .json({
                message: '姓名與職稱須為 1–100 個字，僅可更新這兩個欄位。',
            });
    }
    try {
        const updated = await prisma.$transaction(async (tx) => {
            const staff = await tx.staffAccount.update({
                where: { id: req.staff.id },
                data: Object.fromEntries(
                    Object.entries(body).map(([key, value]) => [
                        key,
                        value.trim(),
                    ])
                ),
                include: { organization: true },
            });
            await recordAudit(
                {
                    auditContext: auditContextFromRequest(req),
                    action: AUDIT_ACTIONS.UPDATE_OWN_PROFILE,
                    resource: 'staff-profile',
                    outcome: 'SERVED',
                },
                tx
            );
            return staff;
        });
        res.setHeader('Cache-Control', 'no-store');
        res.json({ profile: profile(updated) });
    } catch (error) {
        next(error);
    }
};

const STAFF_DELETE_MESSAGES = {
    400: '請輸入密碼以確認刪除。',
    403: '密碼不正確。',
};

export const deleteOwnAccount = async (req, res, next) => {
    try {
        await deleteStaffAccount({
            staff: req.staff,
            password: req.body?.password,
            auditContext: auditContextFromRequest(req),
        });
        return res.status(204).end();
    } catch (error) {
        if (error instanceof AccountDeletionError) {
            return res.status(error.status).json({
                message: STAFF_DELETE_MESSAGES[error.status] || error.message,
            });
        }
        return next(error);
    }
};
