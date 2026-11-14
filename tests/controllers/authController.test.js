import { beforeEach, describe, expect, test, vi } from 'vitest';
import jwt from 'jsonwebtoken';
import { createRequest, createResponse } from 'node-mocks-http';

const userService = vi.hoisted(() => ({
    findByEmail: vi.fn(),
    comparePassword: vi.fn(),
    updateLastLogin: vi.fn(),
    createUser: vi.fn(),
}));

vi.mock('../../src/services/userService.js', () => ({
    UserService: userService,
}));
vi.mock('../../src/config/database.js', () => ({
    default: { reason: { create: vi.fn() } },
}));

import { login, register } from '../../src/controllers/authController.js';

const prismaValidationError = (message) => {
    const error = new Error(message);
    error.name = 'PrismaClientValidationError';
    return error;
};

const LEAKY_DETAIL =
    'Invalid `prisma.user.findUnique()` invocation: password, role';

describe('login error handling', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.spyOn(console, 'error').mockImplementation(() => {});
        process.env.JWT_SECRET = 'ordinary-login-secret';
        process.env.JWT_EXPIRE = '30d';
    });

    test.each([
        ['empty body', {}],
        ['missing email', { password: 'pw' }],
        ['missing password', { email: 'user@example.com' }],
        ['non-string email', { email: { $ne: null }, password: 'pw' }],
    ])('returns 400 without touching the database for %s', async (_, body) => {
        const res = createResponse();

        await login(createRequest({ body }), res);

        expect(res.statusCode).toBe(400);
        expect(res._getJSONData().message).toBe(
            'Email and password are required.'
        );
        expect(userService.findByEmail).not.toHaveBeenCalled();
    });

    test('returns 400 when the request has no body at all', async () => {
        const req = createRequest();
        req.body = undefined;
        const res = createResponse();

        await login(req, res);

        expect(res.statusCode).toBe(400);
    });

    test('unknown user and wrong password get the same 401 message', async () => {
        const body = { email: 'user@example.com', password: 'pw' };

        userService.findByEmail.mockResolvedValue(null);
        const unknownRes = createResponse();
        await login(createRequest({ body }), unknownRes);

        userService.findByEmail.mockResolvedValue({
            id: 'user-1',
            password: 'hashed',
        });
        userService.comparePassword.mockResolvedValue(false);
        const wrongPwRes = createResponse();
        await login(createRequest({ body }), wrongPwRes);

        expect(unknownRes.statusCode).toBe(401);
        expect(wrongPwRes.statusCode).toBe(401);
        expect(unknownRes._getJSONData()).toEqual(wrongPwRes._getJSONData());
        expect(unknownRes._getJSONData().message).toBe('Invalid credentials.');
    });

    test('unexpected errors return a generic 500 without internal details', async () => {
        userService.findByEmail.mockRejectedValue(new Error(LEAKY_DETAIL));
        const res = createResponse();

        await login(
            createRequest({
                body: { email: 'user@example.com', password: 'pw' },
            }),
            res
        );

        expect(res.statusCode).toBe(500);
        expect(JSON.stringify(res._getJSONData())).not.toContain('prisma');
        expect(console.error).toHaveBeenCalled();
    });
});

describe('register error handling', () => {
    const validBody = {
        email: 'new@example.com',
        password: 'SecurePassword123!',
        name: 'New User',
        dateOfBirth: '2000-01-01',
    };

    beforeEach(() => {
        vi.clearAllMocks();
        vi.spyOn(console, 'error').mockImplementation(() => {});
        userService.findByEmail.mockResolvedValue(null);
    });

    test.each(['email', 'password', 'name', 'dateOfBirth'])(
        'returns 400 without touching the database when %s is missing',
        async (field) => {
            const { [field]: _omitted, ...body } = validBody;
            const res = createResponse();

            await register(createRequest({ body }), res);

            expect(res.statusCode).toBe(400);
            expect(userService.findByEmail).not.toHaveBeenCalled();
            expect(userService.createUser).not.toHaveBeenCalled();
        }
    );

    test('Prisma validation errors return a generic 400', async () => {
        userService.createUser.mockRejectedValue(
            prismaValidationError(LEAKY_DETAIL)
        );
        const res = createResponse();

        await register(createRequest({ body: validBody }), res);

        expect(res.statusCode).toBe(400);
        expect(JSON.stringify(res._getJSONData())).not.toContain('prisma');
    });

    test('unexpected errors return a generic 500 without internal details', async () => {
        userService.createUser.mockRejectedValue(new Error(LEAKY_DETAIL));
        const res = createResponse();

        await register(createRequest({ body: validBody }), res);

        expect(res.statusCode).toBe(500);
        expect(JSON.stringify(res._getJSONData())).not.toContain('prisma');
        expect(console.error).toHaveBeenCalled();
    });
});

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
