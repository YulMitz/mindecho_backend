import { EventEmitter } from 'node:events';
import { beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { createRequest, createResponse } from 'node-mocks-http';

const prisma = vi.hoisted(() => {
    const model = (...methods) =>
        Object.fromEntries(methods.map((method) => [method, vi.fn()]));
    const client = {
        user: model('findUnique', 'delete'),
        message: model('deleteMany'),
        chatSession: model('deleteMany'),
        diaryEntry: model('deleteMany'),
        diary: model('deleteMany'),
        mentalHealthMetric: model('deleteMany'),
        staffAccount: model('findUnique', 'delete'),
        practitionerApplication: model('delete'),
        auditLog: model('create'),
    };
    client.$transaction = vi.fn((arg) =>
        typeof arg === 'function' ? arg(client) : Promise.all(arg)
    );
    return client;
});

const findUserById = vi.hoisted(() => vi.fn());

vi.mock('../src/config/database.js', () => ({ default: prisma, prisma }));
vi.mock('../src/services/userService.js', async (importOriginal) => {
    const original = await importOriginal();
    original.UserService.findById = findUserById;
    return original;
});

import app from '../src/app.js';
import { resetRateLimitsForTests } from '../src/middleware/rateLimit.js';
import { ACCOUNT_DELETE_RATE_LIMIT } from '../src/routes/users.js';

const PASSWORD = 'correct horse battery staple';
let passwordHash;

const executeRequest = (options) => {
    const req = createRequest(options);
    const res = createResponse({ eventEmitter: EventEmitter });
    return new Promise((resolve, reject) => {
        res.on('end', () => resolve(res));
        res.on('error', reject);
        app.handle(req, res, (error) => {
            if (error) return reject(error);
            res.statusCode = 404;
            res.end();
        });
    });
};

const accessToken = (id, accountClass) =>
    jwt.sign(
        { id, accountClass, tokenType: 'access' },
        process.env.JWT_SECRET,
        {
            expiresIn: '1h',
        }
    );

const deleteRequest = (url, token, body) =>
    executeRequest({
        method: 'DELETE',
        url,
        headers: { Authorization: `Bearer ${token}` },
        body,
    });

beforeAll(async () => {
    passwordHash = await bcrypt.hash(PASSWORD, 4);
});

beforeEach(() => {
    vi.clearAllMocks();
    resetRateLimitsForTests();
    process.env.JWT_SECRET = 'account-deletion-test-secret';
});

describe('DELETE /api/user/account', () => {
    const userRow = (overrides = {}) => ({
        id: 'user-cuid-1',
        userId: 'public-user-1',
        role: 'USER',
        password: passwordHash,
        ...overrides,
    });
    const token = () => accessToken('user-cuid-1', 'user');

    beforeEach(() => {
        findUserById.mockResolvedValue({
            id: 'user-cuid-1',
            userId: 'public-user-1',
            role: 'USER',
            isActive: true,
        });
        prisma.user.findUnique.mockResolvedValue(userRow());
    });

    test('rejects requests without a token', async () => {
        const res = await executeRequest({
            method: 'DELETE',
            url: '/api/user/account',
            body: { password: PASSWORD },
        });
        expect(res.statusCode).toBe(401);
        expect(prisma.user.delete).not.toHaveBeenCalled();
    });

    test('rejects staff tokens', async () => {
        const res = await deleteRequest(
            '/api/user/account',
            accessToken('staff-1', 'staff'),
            { password: PASSWORD }
        );
        expect(res.statusCode).toBe(401);
        expect(prisma.user.delete).not.toHaveBeenCalled();
    });

    test('returns 400 when the password is missing', async () => {
        const res = await deleteRequest('/api/user/account', token(), {});
        expect(res.statusCode).toBe(400);
        expect(prisma.user.delete).not.toHaveBeenCalled();
    });

    test('returns 403 (not 401) for a wrong password', async () => {
        const res = await deleteRequest('/api/user/account', token(), {
            password: 'wrong password',
        });
        expect(res.statusCode).toBe(403);
        expect(prisma.$transaction).not.toHaveBeenCalled();
        expect(prisma.user.delete).not.toHaveBeenCalled();
    });

    test('refuses to self-delete DEV accounts', async () => {
        prisma.user.findUnique.mockResolvedValue(userRow({ role: 'DEV' }));
        const res = await deleteRequest('/api/user/account', token(), {
            password: PASSWORD,
        });
        expect(res.statusCode).toBe(403);
        expect(prisma.user.delete).not.toHaveBeenCalled();
    });

    test('deletes the user and the rows without a FK under both ids', async () => {
        const res = await deleteRequest('/api/user/account', token(), {
            password: PASSWORD,
        });

        expect(res.statusCode).toBe(204);
        const ownedBy = { userId: { in: ['user-cuid-1', 'public-user-1'] } };
        for (const table of [
            'message',
            'chatSession',
            'diaryEntry',
            'diary',
            'mentalHealthMetric',
        ]) {
            expect(prisma[table].deleteMany).toHaveBeenCalledWith({
                where: ownedBy,
            });
        }
        expect(prisma.user.delete).toHaveBeenCalledWith({
            where: { id: 'user-cuid-1' },
        });
        expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    });

    test('a deleted user token no longer authenticates', async () => {
        findUserById.mockResolvedValue(null);
        const res = await executeRequest({
            method: 'GET',
            url: '/api/user/profile',
            headers: { Authorization: `Bearer ${token()}` },
        });
        expect(res.statusCode).toBe(401);
    });

    test('rate-limits repeated password attempts', async () => {
        for (let i = 0; i < ACCOUNT_DELETE_RATE_LIMIT; i += 1) {
            await deleteRequest('/api/user/account', token(), {
                password: 'wrong password',
            });
        }
        const res = await deleteRequest('/api/user/account', token(), {
            password: PASSWORD,
        });
        expect(res.statusCode).toBe(429);
        expect(prisma.user.delete).not.toHaveBeenCalled();
    });
});

describe('DELETE /api/staff-auth/account', () => {
    const staffRow = (overrides = {}) => ({
        id: 'staff-1',
        email: 'practitioner@example.com',
        password: passwordHash,
        name: 'Practitioner One',
        jobTitle: 'Counsellor',
        role: 'PRACTITIONER',
        isActive: true,
        organizationId: 'org-a',
        applicationId: 'application-1',
        organization: { id: 'org-a', name: 'Org A', isActive: true },
        ...overrides,
    });
    const token = () => accessToken('staff-1', 'staff');

    beforeEach(() => {
        prisma.staffAccount.findUnique.mockResolvedValue(staffRow());
    });

    test('rejects App user tokens', async () => {
        const res = await deleteRequest(
            '/api/staff-auth/account',
            accessToken('user-cuid-1', 'user'),
            { password: PASSWORD }
        );
        expect(res.statusCode).toBe(401);
        expect(prisma.staffAccount.delete).not.toHaveBeenCalled();
    });

    test('returns 400 with a Chinese message when the password is missing', async () => {
        const res = await deleteRequest('/api/staff-auth/account', token(), {});
        expect(res.statusCode).toBe(400);
        expect(res._getJSONData().message).toBe('請輸入密碼以確認刪除。');
        expect(prisma.staffAccount.delete).not.toHaveBeenCalled();
    });

    test('returns 403 (not 401) for a wrong password so the UI keeps the session', async () => {
        const res = await deleteRequest('/api/staff-auth/account', token(), {
            password: 'wrong password',
        });
        expect(res.statusCode).toBe(403);
        expect(res._getJSONData().message).toBe('密碼不正確。');
        expect(prisma.staffAccount.delete).not.toHaveBeenCalled();
        expect(prisma.auditLog.create).not.toHaveBeenCalled();
    });

    test('audits, then deletes the staff account before its application', async () => {
        const res = await deleteRequest('/api/staff-auth/account', token(), {
            password: PASSWORD,
        });

        expect(res.statusCode).toBe(204);
        expect(prisma.auditLog.create).toHaveBeenCalledWith({
            data: expect.objectContaining({
                actorId: 'staff-1',
                actorClass: 'STAFF',
                actorOrganizationId: 'org-a',
                action: 'DELETE_OWN_ACCOUNT',
                resource: 'staff-account',
                outcome: 'SERVED',
            }),
        });
        expect(prisma.staffAccount.delete).toHaveBeenCalledWith({
            where: { id: 'staff-1' },
        });
        expect(prisma.practitionerApplication.delete).toHaveBeenCalledWith({
            where: { id: 'application-1' },
        });
        const order = (fn) => fn.mock.invocationCallOrder[0];
        expect(order(prisma.auditLog.create)).toBeLessThan(
            order(prisma.staffAccount.delete)
        );
        expect(order(prisma.staffAccount.delete)).toBeLessThan(
            order(prisma.practitionerApplication.delete)
        );
    });

    test('skips the application delete for seeded staff without one', async () => {
        prisma.staffAccount.findUnique.mockResolvedValue(
            staffRow({ applicationId: null })
        );
        const res = await deleteRequest('/api/staff-auth/account', token(), {
            password: PASSWORD,
        });
        expect(res.statusCode).toBe(204);
        expect(prisma.staffAccount.delete).toHaveBeenCalled();
        expect(prisma.practitionerApplication.delete).not.toHaveBeenCalled();
    });

    test('a deleted staff token no longer authenticates', async () => {
        prisma.staffAccount.findUnique.mockResolvedValue(null);
        const res = await executeRequest({
            method: 'GET',
            url: '/api/staff-auth/profile',
            headers: { Authorization: `Bearer ${token()}` },
        });
        expect(res.statusCode).toBe(401);
    });
});
