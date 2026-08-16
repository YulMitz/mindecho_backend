import express from 'express';
import { authenticate } from '../middleware/auth.js';
import { requireAdmin } from '../middleware/requireAdmin.js';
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

router.use(authenticate, requireAdmin);

router.get('/users', listUsers);
router.get('/llm-stats', llmStats);
router.get('/users/:userId/chats', getUserChats);
router.get('/users/:userId/daily-questions', getUserDailyQuestions);
router.get('/users/:userId/scale-sessions', getUserScaleSessions);
router.get('/users/:userId/metrics/export.xlsx', exportUserMetrics);
router.post('/export/metrics.xlsx', exportMetricsBatch);
router.get('/sessions/:sessionId/export.txt', exportSessionTranscript);
router.post('/export/sessions', exportSessionsBatch);
router.get('/scales', listScales);

export default router;
