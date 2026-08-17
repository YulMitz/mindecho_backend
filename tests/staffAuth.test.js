import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { createRequest, createResponse } from 'node-mocks-http';

const prisma = vi.hoisted(() => ({
    staffAccount: {
        findUnique: vi.fn(),
    },
    staffRefreshToken: {
        create: vi.fn(),
        findUnique: vi.fn(),
        update: vi.fn(),
    },
}));

vi.mock('../src/config/database.js', () => ({ default: prisma, prisma }));

import app from '../src/app.js';

const executeRequest = async (options) => {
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

const activeStaff = async () => ({
    id: 'staff-1',
    email: 'practitioner@example.com',
    password: await bcrypt.hash('correct horse battery staple', 4),
    name: 'Practitioner One',
    jobTitle: 'Counsellor',
    role: 'PRACTITIONER',
    isActive: true,
    organizationId: 'org-a',
    organization: { id: 'org-a', isActive: true },
});

const makeRefreshToken = (overrides = {}, expiresIn = '30d') =>
    jwt.sign(
        {
            id: 'staff-1',
            accountClass: 'staff',
            tokenType: 'refresh',
            ...overrides,
        },
        process.env.JWT_SECRET,
        { expiresIn }
    );

const refreshRow = async (refreshToken, staffOverrides = {}) => ({
    id: 'refresh-row-1',
    tokenHash: crypto.createHash('sha256').update(refreshToken).digest('hex'),
    expiresAt: new Date(Date.now() + 60_000),
    revokedAt: null,
    staffAccount: {
        ...(await activeStaff()),
        ...staffOverrides,
    },
});

beforeEach(() => {
    vi.clearAllMocks();
    process.env.JWT_SECRET = 'staff-auth-test-secret';
    process.env.STAFF_ACCESS_TOKEN_EXPIRE = '1h';
    process.env.STAFF_REFRESH_TOKEN_EXPIRE = '30d';
});

describe('staff authentication', () => {
    test('login issues classified tokens and persists only the refresh-token hash', async () => {
        prisma.staffAccount.findUnique.mockResolvedValue(await activeStaff());
        prisma.staffRefreshToken.create.mockResolvedValue({
            id: 'refresh-row-1',
        });

        const res = await executeRequest({
            method: 'POST',
            url: '/api/staff-auth/login',
            body: {
                email: 'practitioner@example.com',
                password: 'correct horse battery staple',
            },
        });

        expect(res.statusCode).toBe(200);
        const body = res._getJSONData();
        const accessClaims = jwt.verify(
            body.accessToken,
            process.env.JWT_SECRET
        );
        const refreshClaims = jwt.verify(
            body.refreshToken,
            process.env.JWT_SECRET
        );

        expect(accessClaims).toMatchObject({
            id: 'staff-1',
            accountClass: 'staff',
            tokenType: 'access',
        });
        expect(accessClaims.exp - accessClaims.iat).toBe(60 * 60);
        expect(refreshClaims).toMatchObject({
            id: 'staff-1',
            accountClass: 'staff',
            tokenType: 'refresh',
        });
        expect(refreshClaims.exp - refreshClaims.iat).toBe(30 * 24 * 60 * 60);

        const createCall = prisma.staffRefreshToken.create.mock.calls[0][0];
        expect(createCall.data.tokenHash).toBe(
            crypto.createHash('sha256').update(body.refreshToken).digest('hex')
        );
        expect(JSON.stringify(createCall)).not.toContain(body.refreshToken);
        expect(createCall.data.expiresAt).toEqual(
            new Date(refreshClaims.exp * 1000)
        );
    });

    test('refresh issues a new one-hour access token for an active staff account and organization', async () => {
        const refreshToken = makeRefreshToken();
        prisma.staffRefreshToken.findUnique.mockResolvedValue(
            await refreshRow(refreshToken)
        );

        const res = await executeRequest({
            method: 'POST',
            url: '/api/staff-auth/refresh',
            body: { refreshToken },
        });

        expect(res.statusCode).toBe(200);
        const claims = jwt.verify(
            res._getJSONData().accessToken,
            process.env.JWT_SECRET
        );
        expect(claims).toMatchObject({
            id: 'staff-1',
            accountClass: 'staff',
            tokenType: 'access',
        });
        expect(claims.exp - claims.iat).toBe(60 * 60);
        expect(prisma.staffRefreshToken.findUnique).toHaveBeenCalledWith({
            where: {
                tokenHash: crypto
                    .createHash('sha256')
                    .update(refreshToken)
                    .digest('hex'),
            },
            include: {
                staffAccount: { include: { organization: true } },
            },
        });
    });

    test.each([
        ['expired token', () => makeRefreshToken({}, '-1s'), null],
        ['revoked token', () => makeRefreshToken(), { revokedAt: new Date() }],
        [
            'expired persisted token',
            () => makeRefreshToken(),
            { expiresAt: new Date(0) },
        ],
        [
            'deactivated staff account',
            () => makeRefreshToken(),
            { staffAccount: { isActive: false } },
        ],
        [
            'deactivated organization',
            () => makeRefreshToken(),
            { organization: { isActive: false } },
        ],
        [
            'ordinary-user token',
            () =>
                makeRefreshToken({
                    accountClass: 'user',
                    tokenType: 'access',
                }),
            null,
        ],
    ])('refresh rejects a %s', async (_label, tokenFactory, rowOverrides) => {
        const refreshToken = tokenFactory();
        if (rowOverrides) {
            const row = await refreshRow(refreshToken);
            if (rowOverrides.staffAccount) {
                Object.assign(row.staffAccount, rowOverrides.staffAccount);
            }
            if (rowOverrides.organization) {
                Object.assign(
                    row.staffAccount.organization,
                    rowOverrides.organization
                );
            }
            if (rowOverrides.revokedAt) row.revokedAt = rowOverrides.revokedAt;
            if (rowOverrides.expiresAt) row.expiresAt = rowOverrides.expiresAt;
            prisma.staffRefreshToken.findUnique.mockResolvedValue(row);
        }

        const res = await executeRequest({
            method: 'POST',
            url: '/api/staff-auth/refresh',
            body: { refreshToken },
        });

        expect(res.statusCode).toBe(401);
        expect(res._getJSONData()).toEqual({
            message: 'Invalid refresh token.',
        });
        expect(res._getJSONData()).not.toHaveProperty('accessToken');
    });

    test('logout revokes the matching hashed refresh token without persisting the raw token', async () => {
        const refreshToken = makeRefreshToken();
        prisma.staffRefreshToken.findUnique.mockResolvedValue(
            await refreshRow(refreshToken)
        );
        prisma.staffRefreshToken.update.mockResolvedValue({});

        const res = await executeRequest({
            method: 'POST',
            url: '/api/staff-auth/logout',
            body: { refreshToken },
        });

        expect(res.statusCode).toBe(204);
        const lookup = prisma.staffRefreshToken.findUnique.mock.calls[0][0];
        expect(JSON.stringify(lookup)).not.toContain(refreshToken);
        expect(prisma.staffRefreshToken.update).toHaveBeenCalledWith({
            where: { id: 'refresh-row-1' },
            data: { revokedAt: expect.any(Date) },
        });
    });
});
