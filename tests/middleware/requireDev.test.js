import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createRequest, createResponse } from 'node-mocks-http';

const prisma = vi.hoisted(() => ({
    user: { count: vi.fn() },
}));

vi.mock('../../src/config/database.js', () => ({ default: prisma, prisma }));

import { requireDev } from '../../src/middleware/requireDev.js';

describe('requireDev middleware', () => {
    let req;
    let res;
    let next;
    let originalUsernames;

    beforeEach(() => {
        vi.clearAllMocks();
        originalUsernames = process.env.ADMIN_USERNAMES;
        req = createRequest();
        res = createResponse();
        next = vi.fn();
    });

    afterEach(() => {
        if (originalUsernames === undefined) delete process.env.ADMIN_USERNAMES;
        else process.env.ADMIN_USERNAMES = originalUsernames;
        vi.restoreAllMocks();
    });

    test('allows a database DEV and constructs the developer caller scope', async () => {
        req.user = {
            id: 'dev-1',
            userId: 'dev-handle',
            email: 'dev@example.com',
            role: 'DEV',
        };

        await requireDev(req, res, next);

        expect(next).toHaveBeenCalledOnce();
        expect(req.dev).toStrictEqual(req.user);
        expect(req.callerScope).toEqual({ kind: 'developer' });
        expect(prisma.user.count).not.toHaveBeenCalled();
    });

    test('uses and logs the allowlist only while no DEV role exists anywhere', async () => {
        req.user = {
            id: 'user-1',
            userId: 'bootstrap-handle',
            email: 'bootstrap@example.com',
            role: 'USER',
        };
        process.env.ADMIN_USERNAMES = ' bootstrap@example.com ';
        prisma.user.count.mockResolvedValue(0);
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        await requireDev(req, res, next);

        expect(next).toHaveBeenCalledOnce();
        expect(req.callerScope).toEqual({ kind: 'developer' });
        expect(warn).toHaveBeenCalledWith(
            expect.stringContaining('bootstrap fallback')
        );
    });

    test('ignores the allowlist after any DEV role exists', async () => {
        req.user = {
            id: 'user-1',
            userId: 'bootstrap-handle',
            email: 'bootstrap@example.com',
            role: 'USER',
        };
        process.env.ADMIN_USERNAMES = 'bootstrap@example.com';
        prisma.user.count.mockResolvedValue(1);
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        await requireDev(req, res, next);

        expect(res.statusCode).toBe(403);
        expect(next).not.toHaveBeenCalled();
        expect(warn).not.toHaveBeenCalled();
    });

    test('rejects a request without an ordinary user', async () => {
        await requireDev(req, res, next);

        expect(res.statusCode).toBe(403);
        expect(next).not.toHaveBeenCalled();
        expect(prisma.user.count).not.toHaveBeenCalled();
    });
});
