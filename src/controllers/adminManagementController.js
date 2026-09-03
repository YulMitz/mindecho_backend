import {
    AUDIT_ACTIONS,
    auditContextFromRequest,
    listAuditLogs,
    recordAudit,
} from '../services/auditService.js';
import {
    ApplicationDecisionError,
    approveApplication,
    deactivatePractitioner,
    listApplications,
    rejectApplication,
} from '../services/practitionerApplicationService.js';
import {
    OrganizationAssignmentError,
    assignUserOrganization,
    bulkAssignUserOrganizations,
    createOrganization,
    listOrganizations,
    rotateJoinCode,
} from '../services/organizationAssignmentService.js';

const handleKnownError = (error, res, next) => {
    if (
        error instanceof ApplicationDecisionError ||
        error instanceof OrganizationAssignmentError
    ) {
        return res.status(error.status).json({
            message: error.message,
            ...(error.errors && { errors: error.errors }),
        });
    }
    return next(error);
};

export const getApplications = async (req, res, next) => {
    try {
        const state = req.query.state?.toUpperCase();
        if (state && !['PENDING', 'APPROVED', 'REJECTED'].includes(state)) {
            return res
                .status(400)
                .json({ message: 'Invalid application state.' });
        }
        const applications = await listApplications({ state });
        await recordAudit({
            auditContext: auditContextFromRequest(req),
            action: AUDIT_ACTIONS.READ_APPLICATIONS,
            resource: 'practitioner-applications',
            subjectIds: applications.map((application) => application.id),
            outcome: 'SERVED',
        });
        return res.json({ applications });
    } catch (error) {
        return next(error);
    }
};

export const approve = async (req, res, next) => {
    try {
        return res.status(201).json(
            await approveApplication({
                applicationId: req.params.applicationId,
                developerId: req.dev.id,
                auditContext: auditContextFromRequest(req),
            })
        );
    } catch (error) {
        return handleKnownError(error, res, next);
    }
};

export const reject = async (req, res, next) => {
    try {
        return res.json({
            application: await rejectApplication({
                applicationId: req.params.applicationId,
                developerId: req.dev.id,
                reason: req.body?.reason,
                auditContext: auditContextFromRequest(req),
            }),
        });
    } catch (error) {
        return handleKnownError(error, res, next);
    }
};

export const deactivate = async (req, res, next) => {
    try {
        return res.json({
            staff: await deactivatePractitioner({
                staffId: req.params.staffId,
                auditContext: auditContextFromRequest(req),
            }),
        });
    } catch (error) {
        return handleKnownError(error, res, next);
    }
};

export const getOrganizations = async (req, res, next) => {
    try {
        const organizations = await listOrganizations();
        await recordAudit({
            auditContext: auditContextFromRequest(req),
            action: AUDIT_ACTIONS.READ_ORGANIZATIONS,
            resource: 'organizations',
            subjectIds: organizations.map((organization) => organization.id),
            outcome: 'SERVED',
        });
        return res.json({ organizations });
    } catch (error) {
        return next(error);
    }
};

export const postOrganization = async (req, res, next) => {
    try {
        const organization = await createOrganization(req.body || {});
        await recordAudit({
            auditContext: auditContextFromRequest(req),
            action: AUDIT_ACTIONS.CREATE_ORGANIZATION,
            resource: 'organization',
            subjectIds: [organization.id],
            outcome: 'SERVED',
        });
        return res.status(201).json({ organization });
    } catch (error) {
        return handleKnownError(error, res, next);
    }
};

export const assignOrganization = async (req, res, next) => {
    try {
        return res.json({
            user: await assignUserOrganization({
                userId: req.params.userId,
                organizationId: req.body?.organizationId ?? null,
                auditContext: auditContextFromRequest(req),
            }),
        });
    } catch (error) {
        return handleKnownError(error, res, next);
    }
};

export const bulkAssignOrganizations = async (req, res, next) => {
    try {
        return res.json({
            users: await bulkAssignUserOrganizations({
                assignments: req.body?.assignments,
                auditContext: auditContextFromRequest(req),
            }),
        });
    } catch (error) {
        return handleKnownError(error, res, next);
    }
};

export const rotateOrganizationJoinCode = async (req, res, next) => {
    try {
        return res.json({
            organization: await rotateJoinCode({
                organizationId: req.params.organizationId,
                auditContext: auditContextFromRequest(req),
            }),
        });
    } catch (error) {
        return handleKnownError(error, res, next);
    }
};

const parseDate = (value, endOfDay = false) => {
    if (!value) return null;
    const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value);
    const date = new Date(
        dateOnly
            ? `${value}T${endOfDay ? '23:59:59.999' : '00:00:00.000'}Z`
            : value
    );
    return Number.isNaN(date.getTime()) ? undefined : date;
};

export const getAuditLog = async (req, res, next) => {
    try {
        const from = parseDate(req.query.from);
        const to = parseDate(req.query.to, true);
        if (
            from === undefined ||
            to === undefined ||
            (from && to && from > to)
        ) {
            return res.status(400).json({ message: 'Invalid date range.' });
        }
        const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
        const pageSize = Math.min(
            200,
            Math.max(1, Number.parseInt(req.query.pageSize, 10) || 50)
        );
        const result = await listAuditLogs({
            actorId: req.query.actorId,
            subjectId: req.query.subjectId,
            organizationId: req.query.organizationId,
            from,
            to,
            page,
            pageSize,
        });
        await recordAudit({
            auditContext: auditContextFromRequest(req),
            action: AUDIT_ACTIONS.READ_AUDIT_LOG,
            resource: 'audit-log',
            subjectIds: result.logs.map((log) => log.actorId),
            outcome: 'SERVED',
        });
        return res.json(result);
    } catch (error) {
        return next(error);
    }
};
