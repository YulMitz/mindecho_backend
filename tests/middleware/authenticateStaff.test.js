import { beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import jwt from 'jsonwebtoken';
import { createRequest, createResponse } from 'node-mocks-http';

const prisma = vi.hoisted(() => ({
    staffAccount: { findUnique: vi.fn() },
}));

vi.mock('../../src/config/database.js', () => ({ default: prisma, prisma }));

import { authenticateStaff } from '../../src/middleware/authenticateStaff.js';

const SECRET = 'authenticate-staff-secret';
const staff = {
    id: 'staff-1',
    email: 'practitioner@example.com',
    role: 'PRACTITIONER',
    isActive: true,
    organizationId: 'org-a',
    organization: { id: 'org-a', isActive: true },
};
const token = (payload) => jwt.sign(payload, SECRET);

beforeAll(() => {
    process.env.JWT_SECRET = SECRET;
});

describe('authenticateStaff middleware', () => {
    let req;
    let res;
    let next;

    beforeEach(() => {
        vi.clearAllMocks();
        req = createRequest();
        res = createResponse();
        next = vi.fn();
    });

    test('sets req.staff and practitioner scope without setting req.user', async () => {
        prisma.staffAccount.findUnique.mockResolvedValue(staff);
        req.headers.authorization = `Bearer ${token({
            id: staff.id,
            accountClass: 'staff',
            tokenType: 'access',
        })}`;

        await authenticateStaff(req, res, next);

        expect(next).toHaveBeenCalledOnce();
        expect(req.staff).toStrictEqual(staff);
        expect(req.user).toBeUndefined();
        expect(req.callerScope).toEqual({
            kind: 'practitioner',
            organizationId: 'org-a',
        });
    });

    test.each([
        [{ id: staff.id, tokenType: 'access' }, 'markerless'],
        [
            { id: staff.id, accountClass: 'user', tokenType: 'access' },
            'ordinary user',
        ],
        [
            { id: staff.id, accountClass: 'staff', tokenType: 'refresh' },
            'refresh',
        ],
    ])('rejects a %s token before querying staff', async (payload) => {
        req.headers.authorization = `Bearer ${token(payload)}`;

        await authenticateStaff(req, res, next);

        expect(res.statusCode).toBe(401);
        expect(next).not.toHaveBeenCalled();
        expect(prisma.staffAccount.findUnique).not.toHaveBeenCalled();
        expect(req.user).toBeUndefined();
    });

    test.each([
        [{ isActive: false }, 'inactive staff account'],
        [
            { organization: { id: 'org-a', isActive: false } },
            'inactive organization',
        ],
    ])('rejects an %s', async (overrides) => {
        prisma.staffAccount.findUnique.mockResolvedValue({
            ...staff,
            ...overrides,
        });
        req.headers.authorization = `Bearer ${token({
            id: staff.id,
            accountClass: 'staff',
            tokenType: 'access',
        })}`;

        await authenticateStaff(req, res, next);

        expect(res.statusCode).toBe(401);
        expect(next).not.toHaveBeenCalled();
        expect(req.staff).toBeUndefined();
        expect(req.user).toBeUndefined();
    });
});
