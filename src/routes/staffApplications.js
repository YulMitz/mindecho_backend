import express from 'express';
import {
    apply,
    listOrganizations,
} from '../controllers/staffApplicationController.js';
import { fixedWindowRateLimit } from '../middleware/rateLimit.js';

const router = express.Router();

export const APPLICATION_RATE_LIMIT = 5;
export const APPLICATION_RATE_WINDOW_MS = 60 * 60 * 1000;

router.get('/organizations', listOrganizations);
router.post(
    '/applications',
    fixedWindowRateLimit({
        limit: APPLICATION_RATE_LIMIT,
        windowMs: APPLICATION_RATE_WINDOW_MS,
        message: 'Too many applications. Please try again later.',
    }),
    apply
);

export default router;
