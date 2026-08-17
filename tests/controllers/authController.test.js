import { beforeEach, describe, expect, test, vi } from 'vitest';
import jwt from 'jsonwebtoken';
import { createRequest, createResponse } from 'node-mocks-http';

const userService = vi.hoisted(() => ({
    findByEmail: vi.fn(),
    comparePassword: vi.fn(),
    updateLastLogin: vi.fn(),
}));

vi.mock('../../src/services/userService.js', () => ({
    UserService: userService,
}));
vi.mock('../../src/config/database.js', () => ({
    default: { reason: { create: vi.fn() } },
}));

import { login } from '../../src/controllers/authController.js';

describe('ordinary user login token', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        process.env.JWT_SECRET = 'ordinary-login-secret';
        process.env.JWT_EXPIRE = '30d';
    });

    test('keeps the configured lifetime and adds user/access class claims', async () => {
        userService.findByEmail.mockResolvedValue({
            id: 'user-1',
            userId: 'public-user-1',
            email: 'user@example.com',
            password: 'hashed-password',
            name: 'User One',
            nickname: null,
            dateOfBirth: new Date('2000-01-01T00:00:00.000Z'),
            gender: 'unknown',
            educationLevel: 0,
        });
        userService.comparePassword.mockResolvedValue(true);
        userService.updateLastLogin.mockResolvedValue({});
        const req = createRequest({
            body: { email: 'user@example.com', password: 'password' },
        });
        const res = createResponse();

        await login(req, res);

        expect(res.statusCode).toBe(200);
        const claims = jwt.verify(
            res._getJSONData().token,
            process.env.JWT_SECRET
        );
        expect(claims).toMatchObject({
            id: 'user-1',
            accountClass: 'user',
            tokenType: 'access',
        });
        expect(claims.exp - claims.iat).toBe(30 * 24 * 60 * 60);
    });
});
