import express from 'express';
import { authenticate } from '../middleware/auth.js';
import {
    updateMentalHealthMetric,
    getMentalHealthMetric,
    submitDailyQuestions,
    getDailyQuestions,
    // getScaleQuestions,
    submitScaleAnswers,
    getUserScaleSessions,
    getTrends,
} from '../controllers/metricController.js';

const router = express.Router();

/*
Responsible for setting up routes for api services on the main page
*/

// WAITING TO BE DEPRECATED — MentalHealthMetric overlaps with DailyQuestion, which is
// the active path (proper FK, unique per day, read by GET /trends). See metricController.js.
router.post('/updateMetrics', authenticate, updateMentalHealthMetric);

// WAITING TO BE DEPRECATED — see above.
router.post('/getMetrics', authenticate, getMentalHealthMetric);
// WAITING TO BE DEPRECATED — see above.
router.get('/getMetrics', authenticate, getMentalHealthMetric);
router.post('/dailyQuestions', authenticate, submitDailyQuestions);
router.get('/dailyQuestions', authenticate, getDailyQuestions);
router.get('/trends', authenticate, getTrends);
// Psychological test (scales) routes are temporarily disabled.
// router.get('/scales/:code/questions', authenticate, getScaleQuestions);
router.post('/scales/:code/answers', authenticate, submitScaleAnswers);
router.get('/scales/sessions', authenticate, getUserScaleSessions);

export default router;
