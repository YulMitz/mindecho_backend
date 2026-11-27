import prisma from '../config/database.js';

export const AUDIT_ACTIONS = Object.freeze({
    LIST_USERS: 'LIST_USERS',
    READ_DAILY_QUESTIONS: 'READ_DAILY_QUESTIONS',
    READ_SCALE_SESSIONS: 'READ_SCALE_SESSIONS',
    READ_DIARIES: 'READ_DIARIES',
    READ_COHORT_AGGREGATE: 'READ_COHORT_AGGREGATE',
    UPDATE_OWN_PROFILE: 'UPDATE_OWN_PROFILE',
    DELETE_OWN_ACCOUNT: 'DELETE_OWN_ACCOUNT',
    READ_CHATS: 'READ_CHATS',
    READ_LLM_STATS: 'READ_LLM_STATS',
    READ_APPLICATIONS: 'READ_APPLICATIONS',
    READ_AUDIT_LOG: 'READ_AUDIT_LOG',
    READ_ORGANIZATIONS: 'READ_ORGANIZATIONS',
    REFUSED_ROUTE_ACCESS: 'REFUSED_ROUTE_ACCESS',
    CREATE_ORGANIZATION: 'CREATE_ORGANIZATION',
    EXPORT_METRICS: 'EXPORT_METRICS',
    EXPORT_SESSION: 'EXPORT_SESSION',
    EXPORT_SESSIONS: 'EXPORT_SESSIONS',
    APPROVE_APPLICATION: 'APPROVE_APPLICATION',
    REJECT_APPLICATION: 'REJECT_APPLICATION',
    DEACTIVATE_PRACTITIONER: 'DEACTIVATE_PRACTITIONER',
    ASSIGN_ORGANIZATION: 'ASSIGN_ORGANIZATION',
    BULK_ASSIGN_ORGANIZATION: 'BULK_ASSIGN_ORGANIZATION',
    ROTATE_JOIN_CODE: 'ROTATE_JOIN_CODE',
});

export function auditContextFromRequest(req) {
    const actor = req.staff || req.dev;
    if (!actor) throw new Error('Authenticated audit actor is required');
    return {
        actorId: actor.id,
        actorClass: req.staff ? 'STAFF' : 'DEV',
        actorOrganizationId: req.staff?.organizationId || null,
        ipAddress: req.ip || req.socket?.remoteAddress || 'unknown',
    };
}

export async function recordAudit(
    {
        auditContext,
        action,
        resource,
        subjectIds = [],
        exportFormat = null,
        outcome,
    },
    client = prisma
) {
    if (!auditContext) throw new Error('auditContext is required');
    const normalizedSubjectIds = [
        ...new Set(
            subjectIds.filter((value) => typeof value === 'string' && value)
        ),
    ];
    return client.auditLog.create({
        data: {
            ...auditContext,
            action,
            resource,
            subjectIds: normalizedSubjectIds,
            exportFormat,
            subjectCount: normalizedSubjectIds.length,
            outcome,
        },
    });
}

export async function listAuditLogs({
    actorId,
    subjectId,
    organizationId,
    from,
    to,
    page = 1,
    pageSize = 50,
}) {
    const where = {
        ...(actorId && { actorId }),
        ...(subjectId && { subjectIds: { has: subjectId } }),
        ...(organizationId && { actorOrganizationId: organizationId }),
        ...((from || to) && {
            createdAt: {
                ...(from && { gte: from }),
                ...(to && { lte: to }),
            },
        }),
    };
    const [total, logs] = await Promise.all([
        prisma.auditLog.count({ where }),
        prisma.auditLog.findMany({
            where,
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            skip: (page - 1) * pageSize,
            take: pageSize,
        }),
    ]);
    return { logs, total, page, pageSize };
}
