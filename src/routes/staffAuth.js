import express from 'express';
import { login, logout, refresh } from '../controllers/staffAuthController.js';
import { authenticateStaff } from '../middleware/authenticateStaff.js';
import {
    deleteOwnAccount,
    getProfile,
    updateProfile,
} from '../controllers/staffProfileController.js';
import { fixedWindowRateLimit } from '../middleware/rateLimit.js';

const router = express.Router();

export const ACCOUNT_DELETE_RATE_LIMIT = 5;
export const ACCOUNT_DELETE_RATE_WINDOW_MS = 15 * 60 * 1000;

router.post('/login', login);
router.post('/refresh', refresh);
router.post('/logout', logout);
router.get('/profile', authenticateStaff, getProfile);
router.patch('/profile', authenticateStaff, updateProfile);
router.delete(
    '/account',
    authenticateStaff,
    fixedWindowRateLimit({
        limit: ACCOUNT_DELETE_RATE_LIMIT,
        windowMs: ACCOUNT_DELETE_RATE_WINDOW_MS,
        message: '嘗試次數過多，請稍後再試。',
    }),
    deleteOwnAccount
);

export default router;
