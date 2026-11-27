import express from 'express';
import { authenticate } from '../middleware/auth.js';
import { UserService } from '../services/userService.js';
import { fixedWindowRateLimit } from '../middleware/rateLimit.js';
import {
    joinOrganization,
    OrganizationAssignmentError,
} from '../services/organizationAssignmentService.js';
import {
    AccountDeletionError,
    deleteUserAccount,
} from '../services/accountDeletionService.js';

const router = express.Router();

export const JOIN_CODE_RATE_LIMIT = 10;
export const JOIN_CODE_RATE_WINDOW_MS = 15 * 60 * 1000;
export const ACCOUNT_DELETE_RATE_LIMIT = 5;
export const ACCOUNT_DELETE_RATE_WINDOW_MS = 15 * 60 * 1000;

// Self-service account deletion (required for App Store review).
router.delete(
    '/account',
    authenticate,
    fixedWindowRateLimit({
        limit: ACCOUNT_DELETE_RATE_LIMIT,
        windowMs: ACCOUNT_DELETE_RATE_WINDOW_MS,
        message: 'Too many attempts. Please try again later.',
    }),
    async (req, res, next) => {
        try {
            await deleteUserAccount({
                userRecordId: req.user.id,
                password: req.body?.password,
            });
            return res.status(204).end();
        } catch (error) {
            if (error instanceof AccountDeletionError) {
                return res
                    .status(error.status)
                    .json({ message: error.message });
            }
            return next(error);
        }
    }
);

router.post(
    '/join-organization',
    authenticate,
    fixedWindowRateLimit({
        limit: JOIN_CODE_RATE_LIMIT,
        windowMs: JOIN_CODE_RATE_WINDOW_MS,
        message: 'Too many join-code attempts. Please try again later.',
    }),
    async (req, res, next) => {
        try {
            return res.json({
                membership: await joinOrganization({
                    user: req.user,
                    joinCode: req.body?.joinCode,
                }),
            });
        } catch (error) {
            if (error instanceof OrganizationAssignmentError) {
                return res
                    .status(error.status)
                    .json({ message: error.message });
            }
            return next(error);
        }
    }
);

router.get('/profile', authenticate, async (req, res) => {
    try {
        const continuousLoginDays = UserService.calculateContinuousLoginDays(req.user.lastLoginAt);

        res.json({
            user: {
                ...req.user,
                continuousLoginDays,
            },
        });
    } catch (error) {
        res.status(400).json({ message: error.message });
    }
});

router.patch('/profile', authenticate, async (req, res) => {
    try {
        const {
            email,
            name,
            nickname,
            avatar,
            dateOfBirth,
            gender,
            educationLevel,
        } = req.body;

        // Build update data object only with provided fields
        const updateData = {};
        if (email !== undefined) updateData.email = email;
        if (name !== undefined) updateData.name = name;
        if (nickname !== undefined) updateData.nickname = nickname;
        if (avatar !== undefined) updateData.avatar = avatar;
        if (dateOfBirth !== undefined) updateData.dateOfBirth = new Date(dateOfBirth);
        if (gender !== undefined) updateData.gender = gender;
        if (educationLevel !== undefined) updateData.educationLevel = educationLevel;

        if (Object.keys(updateData).length === 0) {
            return res.status(400).json({
                message: 'Nothing to update. Provide at least one field to update.',
            });
        }

        const updatedUser = await UserService.updateUser(req.user.id, updateData);

        res.status(200).json({
            message: 'Profile updated successfully',
            user: updatedUser,
        });
    } catch (error) {
        res.status(400).json({ message: error.message });
    }
});

export default router;
