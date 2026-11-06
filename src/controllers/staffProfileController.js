import prisma from '../config/database.js';
import {
    AUDIT_ACTIONS,
    auditContextFromRequest,
    recordAudit,
} from '../services/auditService.js';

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
