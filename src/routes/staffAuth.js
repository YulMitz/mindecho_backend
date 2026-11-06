import express from 'express';
import { login, logout, refresh } from '../controllers/staffAuthController.js';
import { authenticateStaff } from '../middleware/authenticateStaff.js';
import {
    getProfile,
    updateProfile,
} from '../controllers/staffProfileController.js';

const router = express.Router();

router.post('/login', login);
router.post('/refresh', refresh);
router.post('/logout', logout);
router.get('/profile', authenticateStaff, getProfile);
router.patch('/profile', authenticateStaff, updateProfile);

export default router;
