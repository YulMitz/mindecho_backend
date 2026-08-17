import express from 'express';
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
} from '../controllers/adminController.js';

const router = express.Router();

const DEV_ONLY = 'devOnly';
const DEV_AND_STAFF = 'devAndStaff';

export const backofficeRouteDefinitions = [
    {
        method: 'get',
        path: '/users',
        access: DEV_AND_STAFF,
        handler: listUsers,
    },
    { method: 'get', path: '/llm-stats', access: DEV_ONLY, handler: llmStats },
    {
        method: 'get',
        path: '/users/:userId/chats',
        access: DEV_ONLY,
        handler: getUserChats,
    },
    {
        method: 'get',
        path: '/users/:userId/daily-questions',
        access: DEV_AND_STAFF,
        handler: getUserDailyQuestions,
    },
    {
        method: 'get',
        path: '/users/:userId/scale-sessions',
        access: DEV_AND_STAFF,
        handler: getUserScaleSessions,
    },
    {
        method: 'get',
        path: '/users/:userId/metrics/export.xlsx',
        access: DEV_AND_STAFF,
        handler: exportUserMetrics,
    },
    {
        method: 'post',
        path: '/export/metrics.xlsx',
        access: DEV_AND_STAFF,
        handler: exportMetricsBatch,
    },
    {
        method: 'get',
        path: '/sessions/:sessionId/export.txt',
        access: DEV_ONLY,
        handler: exportSessionTranscript,
    },
    {
        method: 'post',
        path: '/export/sessions',
        access: DEV_ONLY,
        handler: exportSessionsBatch,
    },
    {
        method: 'get',
        path: '/scales',
        access: DEV_AND_STAFF,
        handler: listScales,
    },
];

const enforceRouteAccess =
    (access = DEV_ONLY) =>
    (req, res, next) => {
        if (access === DEV_ONLY && req.callerScope?.kind !== 'developer') {
            return res
                .status(403)
                .json({ message: 'Forbidden — developer only' });
        }
        return next();
    };

for (const definition of backofficeRouteDefinitions) {
    const { method, path, access, handler } = definition;
    router[method](
        path,
        authenticateBackofficeCaller,
        enforceRouteAccess(access),
        handler
    );
}

export default router;
