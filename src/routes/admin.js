import express from 'express';
import { cohortAggregate } from '../controllers/adminAggregateController.js';
import { authenticateBackofficeCaller } from '../middleware/authenticateBackofficeCaller.js';
import {
    listUsers,
    llmStats,
    getUserChats,
    getUserDailyQuestions,
    getUserScaleSessions,
    exportUserMetrics,
    exportMetricsBatch,
    exportSessionTranscript,
    exportSessionsBatch,
    listScales,
    getUserDiaries,
} from '../controllers/adminController.js';
import {
    approve,
    assignOrganization,
    bulkAssignOrganizations,
    deactivate,
    getApplications,
    getAuditLog,
    getOrganizations,
    postOrganization,
    reject,
    rotateOrganizationJoinCode,
} from '../controllers/adminManagementController.js';
import {
    AUDIT_ACTIONS,
    auditContextFromRequest,
    recordAudit,
} from '../services/auditService.js';

const router = express.Router();

const DEV_ONLY = 'devOnly';
const DEV_AND_STAFF = 'devAndStaff';

export const backofficeRouteDefinitions = [
    {
        method: 'get',
        path: '/cohort-aggregate',
        access: DEV_AND_STAFF,
        auditRequired: true,
        handler: cohortAggregate,
    },
    {
        method: 'get',
        path: '/users/:userId/diaries',
        access: DEV_AND_STAFF,
        auditRequired: true,
        handler: getUserDiaries,
    },
    {
        method: 'get',
        path: '/users',
        access: DEV_AND_STAFF,
        auditRequired: true,
        handler: listUsers,
    },
    {
        method: 'get',
        path: '/llm-stats',
        access: DEV_ONLY,
        auditRequired: true,
        handler: llmStats,
    },
    {
        method: 'get',
        path: '/users/:userId/chats',
        access: DEV_ONLY,
        auditRequired: true,
        handler: getUserChats,
    },
    {
        method: 'get',
        path: '/users/:userId/daily-questions',
        access: DEV_AND_STAFF,
        auditRequired: true,
        handler: getUserDailyQuestions,
    },
    {
        method: 'get',
        path: '/users/:userId/scale-sessions',
        access: DEV_AND_STAFF,
        auditRequired: true,
        handler: getUserScaleSessions,
    },
    {
        method: 'get',
        path: '/users/:userId/metrics/export.xlsx',
        access: DEV_AND_STAFF,
        auditRequired: true,
        handler: exportUserMetrics,
    },
    {
        method: 'post',
        path: '/export/metrics.xlsx',
        access: DEV_AND_STAFF,
        auditRequired: true,
        handler: exportMetricsBatch,
    },
    {
        method: 'get',
        path: '/sessions/:sessionId/export.txt',
        access: DEV_ONLY,
        auditRequired: true,
        handler: exportSessionTranscript,
    },
    {
        method: 'post',
        path: '/export/sessions',
        access: DEV_ONLY,
        auditRequired: true,
        handler: exportSessionsBatch,
    },
    {
        method: 'get',
        path: '/scales',
        access: DEV_AND_STAFF,
        auditRequired: false,
        handler: listScales,
    },
    {
        method: 'get',
        path: '/applications',
        access: DEV_ONLY,
        auditRequired: true,
        handler: getApplications,
    },
    {
        method: 'post',
        path: '/applications/:applicationId/approve',
        access: DEV_ONLY,
        auditRequired: true,
        handler: approve,
    },
    {
        method: 'post',
        path: '/applications/:applicationId/reject',
        access: DEV_ONLY,
        auditRequired: true,
        handler: reject,
    },
    {
        method: 'patch',
        path: '/staff/:staffId/deactivate',
        access: DEV_ONLY,
        auditRequired: true,
        handler: deactivate,
    },
    {
        method: 'get',
        path: '/organizations',
        access: DEV_ONLY,
        auditRequired: true,
        handler: getOrganizations,
    },
    {
        method: 'post',
        path: '/organizations',
        access: DEV_ONLY,
        auditRequired: true,
        handler: postOrganization,
    },
    {
        method: 'post',
        path: '/organizations/:organizationId/rotate-join-code',
        access: DEV_ONLY,
        auditRequired: true,
        handler: rotateOrganizationJoinCode,
    },
    {
        method: 'patch',
        path: '/users/:userId/organization',
        access: DEV_ONLY,
        auditRequired: true,
        handler: assignOrganization,
    },
    {
        method: 'post',
        path: '/users/organization-assignments',
        access: DEV_ONLY,
        auditRequired: true,
        handler: bulkAssignOrganizations,
    },
    {
        method: 'get',
        path: '/audit-log',
        access: DEV_ONLY,
        auditRequired: true,
        handler: getAuditLog,
    },
];

const refusedSubjectIds = (req) => {
    const scalarIds = [
        req.params?.userId,
        req.params?.sessionId,
        req.params?.applicationId,
        req.params?.staffId,
        req.params?.organizationId,
        req.body?.userId,
    ];
    const listIds = [
        ...(Array.isArray(req.body?.userIds) ? req.body.userIds : []),
        ...(Array.isArray(req.body?.sessionIds) ? req.body.sessionIds : []),
        ...(Array.isArray(req.body?.assignments)
            ? req.body.assignments.map((assignment) => assignment?.userId)
            : []),
    ];
    return [...scalarIds, ...listIds];
};

const enforceRouteAccess = (definition) => async (req, res, next) => {
    if (
        definition.access !== DEV_ONLY ||
        req.callerScope?.kind === 'developer'
    ) {
        return next();
    }

    try {
        if (definition.auditRequired) {
            await recordAudit({
                auditContext: auditContextFromRequest(req),
                action: AUDIT_ACTIONS.REFUSED_ROUTE_ACCESS,
                resource: `${definition.method.toUpperCase()} ${definition.path}`,
                subjectIds: refusedSubjectIds(req),
                outcome: 'REFUSED',
            });
        }
        return res.status(403).json({ message: 'Forbidden — developer only' });
    } catch (error) {
        return next(error);
    }
};

for (const definition of backofficeRouteDefinitions) {
    const { method, path, access, handler } = definition;
    router[method](
        path,
        authenticateBackofficeCaller,
        enforceRouteAccess(definition),
        handler
    );
}

export default router;
