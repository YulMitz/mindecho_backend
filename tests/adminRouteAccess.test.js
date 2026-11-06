import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import jwt from 'jsonwebtoken';
import { createRequest, createResponse } from 'node-mocks-http';

const prisma = vi.hoisted(() => ({
    $transaction: vi.fn(),
    auditLog: { create: vi.fn(), count: vi.fn(), findMany: vi.fn() },
    staffAccount: { findUnique: vi.fn() },
    user: {
        count: vi.fn(),
        findFirst: vi.fn(),
        findMany: vi.fn(),
    },
    message: { groupBy: vi.fn() },
    chatSession: { groupBy: vi.fn() },
    dailyQuestion: {
        count: vi.fn(),
        findMany: vi.fn(),
    },
    scale: {
        findMany: vi.fn(),
        findUnique: vi.fn(),
    },
    scaleSession: { findMany: vi.fn() },
    diaryEntry: { count: vi.fn(), findMany: vi.fn() },
}));
const userService = vi.hoisted(() => ({ findById: vi.fn() }));

vi.mock('../src/config/database.js', () => ({ default: prisma, prisma }));
vi.mock('../src/services/userService.js', () => ({ UserService: userService }));

import app from '../src/app.js';
import adminRouter, {
    backofficeRouteDefinitions,
} from '../src/routes/admin.js';

const staff = {
    id: 'staff-1',
    email: 'allowlisted-practitioner@example.com',
    role: 'PRACTITIONER',
    isActive: true,
    organizationId: 'org-a',
    organization: { id: 'org-a', isActive: true },
};
const subject = {
    id: 'subject-pk',
    userId: 'subject-in-org-a',
    name: 'Identifying Name',
    email: 'identifying@example.com',
    nickname: 'Nickname',
    avatar: 'https://example.com/avatar.png',
    dateOfBirth: new Date('2000-01-01T00:00:00.000Z'),
    organizationId: 'org-a',
    isActive: true,
};

const staffHeaders = (overrides = {}) => ({
    Authorization: `Bearer ${jwt.sign(
        {
            id: staff.id,
            accountClass: 'staff',
            tokenType: 'access',
            ...overrides,
        },
        process.env.JWT_SECRET
    )}`,
});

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

beforeEach(() => {
    vi.clearAllMocks();
    prisma.$transaction.mockImplementation(async (fn) => fn(prisma));
    process.env.JWT_SECRET = 'route-access-secret';
    process.env.STAFF_PSEUDONYM_SECRET = 'route-pseudonym-secret';
    process.env.ADMIN_USERNAMES = staff.email;
    prisma.staffAccount.findUnique.mockResolvedValue(staff);
    prisma.auditLog.create.mockResolvedValue({ id: 'audit-1' });
    prisma.auditLog.count.mockResolvedValue(0);
    prisma.auditLog.findMany.mockResolvedValue([]);
    prisma.user.findFirst.mockResolvedValue(subject);
    prisma.user.findMany.mockResolvedValue([subject]);
    prisma.message.groupBy.mockResolvedValue([]);
    prisma.chatSession.groupBy.mockResolvedValue([]);
    prisma.dailyQuestion.count.mockResolvedValue(0);
    prisma.dailyQuestion.findMany.mockResolvedValue([]);
    prisma.scale.findMany.mockResolvedValue([]);
    prisma.scaleSession.findMany.mockResolvedValue([]);
    prisma.diaryEntry.count.mockResolvedValue(0);
    prisma.diaryEntry.findMany.mockResolvedValue([]);
});

describe('backoffice route access classes', () => {
    test('every registered route has one explicit access class and unchanged path', () => {
        const registered = adminRouter.stack
            .filter((layer) => layer.route)
            .map((layer) => ({
                method: Object.keys(layer.route.methods)[0],
                path: layer.route.path,
            }));
        const declared = backofficeRouteDefinitions.map(({ method, path }) => ({
            method,
            path,
        }));

        expect(registered).toEqual(declared);
        expect(
            backofficeRouteDefinitions.every(({ access }) =>
                ['devOnly', 'devAndStaff'].includes(access)
            )
        ).toBe(true);
        expect(declared).toEqual([
            { method: 'get', path: '/cohort-aggregate' },
            { method: 'get', path: '/users/:userId/diaries' },
            { method: 'get', path: '/users' },
            { method: 'get', path: '/llm-stats' },
            { method: 'get', path: '/users/:userId/chats' },
            { method: 'get', path: '/users/:userId/daily-questions' },
            { method: 'get', path: '/users/:userId/scale-sessions' },
            { method: 'get', path: '/users/:userId/metrics/export.xlsx' },
            { method: 'post', path: '/export/metrics.xlsx' },
            { method: 'get', path: '/sessions/:sessionId/export.txt' },
            { method: 'post', path: '/export/sessions' },
            { method: 'get', path: '/scales' },
            { method: 'get', path: '/applications' },
            { method: 'post', path: '/applications/:applicationId/approve' },
            { method: 'post', path: '/applications/:applicationId/reject' },
            { method: 'patch', path: '/staff/:staffId/deactivate' },
            { method: 'get', path: '/organizations' },
            { method: 'post', path: '/organizations' },
            {
                method: 'post',
                path: '/organizations/:organizationId/rotate-join-code',
            },
            { method: 'patch', path: '/users/:userId/organization' },
            { method: 'post', path: '/users/organization-assignments' },
            { method: 'get', path: '/audit-log' },
        ]);
    });

    test('executes every registered route as a practitioner under its declared access class', async () => {
        const requestByRoute = new Map([
            ['get /cohort-aggregate', { method: 'GET', url: '/api/admin/cohort-aggregate' }],
            [
                'get /users/:userId/diaries',
                {
                    method: 'GET',
                    url: `/api/admin/users/${subject.userId}/diaries`,
                },
            ],
            ['get /users', { method: 'GET', url: '/api/admin/users' }],
            ['get /llm-stats', { method: 'GET', url: '/api/admin/llm-stats' }],
            [
                'get /users/:userId/chats',
                {
                    method: 'GET',
                    url: `/api/admin/users/${subject.userId}/chats`,
                },
            ],
            [
                'get /users/:userId/daily-questions',
                {
                    method: 'GET',
                    url: `/api/admin/users/${subject.userId}/daily-questions`,
                },
            ],
            [
                'get /users/:userId/scale-sessions',
                {
                    method: 'GET',
                    url: `/api/admin/users/${subject.userId}/scale-sessions`,
                },
            ],
            [
                'get /users/:userId/metrics/export.xlsx',
                {
                    method: 'GET',
                    url: `/api/admin/users/${subject.userId}/metrics/export.xlsx`,
                },
            ],
            [
                'post /export/metrics.xlsx',
                {
                    method: 'POST',
                    url: '/api/admin/export/metrics.xlsx',
                    body: { userIds: [subject.userId] },
                },
            ],
            [
                'get /sessions/:sessionId/export.txt',
                {
                    method: 'GET',
                    url: '/api/admin/sessions/session-1/export.txt',
                },
            ],
            [
                'post /export/sessions',
                {
                    method: 'POST',
                    url: '/api/admin/export/sessions',
                    body: { userId: subject.userId, sessionIds: ['session-1'] },
                },
            ],
            ['get /scales', { method: 'GET', url: '/api/admin/scales' }],
            [
                'get /applications',
                { method: 'GET', url: '/api/admin/applications' },
            ],
            [
                'post /applications/:applicationId/approve',
                {
                    method: 'POST',
                    url: '/api/admin/applications/application-1/approve',
                },
            ],
            [
                'post /applications/:applicationId/reject',
                {
                    method: 'POST',
                    url: '/api/admin/applications/application-1/reject',
                    body: { reason: 'Not eligible' },
                },
            ],
            [
                'patch /staff/:staffId/deactivate',
                { method: 'PATCH', url: '/api/admin/staff/staff-1/deactivate' },
            ],
            [
                'get /organizations',
                { method: 'GET', url: '/api/admin/organizations' },
            ],
            [
                'post /organizations',
                {
                    method: 'POST',
                    url: '/api/admin/organizations',
                    body: { name: 'Org', type: 'school', code: 'org' },
                },
            ],
            [
                'post /organizations/:organizationId/rotate-join-code',
                {
                    method: 'POST',
                    url: '/api/admin/organizations/org-a/rotate-join-code',
                },
            ],
            [
                'patch /users/:userId/organization',
                {
                    method: 'PATCH',
                    url: `/api/admin/users/${subject.userId}/organization`,
                    body: { organizationId: 'org-a' },
                },
            ],
            [
                'post /users/organization-assignments',
                {
                    method: 'POST',
                    url: '/api/admin/users/organization-assignments',
                    body: { assignments: [] },
                },
            ],
            ['get /audit-log', { method: 'GET', url: '/api/admin/audit-log' }],
        ]);
        const registered = adminRouter.stack.filter((layer) => layer.route);

        expect(registered).toHaveLength(requestByRoute.size);
        for (const layer of registered) {
            prisma.auditLog.create.mockClear();
            const method = Object.keys(layer.route.methods)[0];
            const key = `${method} ${layer.route.path}`;
            const request = requestByRoute.get(key);
            const definition = backofficeRouteDefinitions.find(
                (candidate) =>
                    candidate.method === method &&
                    candidate.path === layer.route.path
            );

            expect(
                request,
                `missing practitioner request fixture for ${key}`
            ).toBeDefined();
            expect(
                definition,
                `missing access definition for ${key}`
            ).toBeDefined();

            const auditsBefore = prisma.auditLog.create.mock.calls.length;
            const res = await executeRequest({
                ...request,
                headers: staffHeaders(),
            });

            if (definition.auditRequired) {
                expect(
                    prisma.auditLog.create.mock.calls.length,
                    `${key} did not write its required audit row`
                ).toBeGreaterThan(auditsBefore);
            } else {
                expect(
                    prisma.auditLog.create.mock.calls.length,
                    `${key} unexpectedly wrote an audit row`
                ).toBe(auditsBefore);
            }

            if (definition.access === 'devOnly') {
                expect(res.statusCode, key).toBe(403);
                expect(
                    res.getHeader('content-disposition'),
                    key
                ).toBeUndefined();
                expect(prisma.auditLog.create, key).toHaveBeenLastCalledWith({
                    data: expect.objectContaining({
                        action: 'REFUSED_ROUTE_ACCESS',
                        outcome: 'REFUSED',
                    }),
                });
            } else {
                expect(res.statusCode, key).toBe(200);
                if (definition.auditRequired) {
                    expect(prisma.auditLog.create, key).toHaveBeenCalledTimes(
                        1
                    );
                } else {
                    expect(prisma.auditLog.create, key).not.toHaveBeenCalled();
                }
                const responseText = res._getData().toString();
                for (const identifyingValue of [
                    subject.id,
                    subject.userId,
                    subject.name,
                    subject.email,
                    subject.nickname,
                    subject.avatar,
                    subject.dateOfBirth.toISOString(),
                ]) {
                    expect(
                        responseText,
                        `${key} leaked ${identifyingValue}`
                    ).not.toContain(identifyingValue);
                }
            }
        }
    });

    test.each([
        ['GET', '/api/admin/llm-stats', undefined],
        ['GET', '/api/admin/users/target-user/chats', undefined],
        ['GET', '/api/admin/sessions/session-1/export.txt', undefined],
        [
            'POST',
            '/api/admin/export/sessions',
            { userId: 'target-user', sessionIds: ['session-1'] },
        ],
    ])(
        'practitioner receives 403 with no file headers for %s %s',
        async (method, url, body) => {
            const res = await executeRequest({
                method,
                url,
                headers: staffHeaders(),
                body,
            });

            expect(res.statusCode).toBe(403);
            expect(res.getHeader('content-disposition')).toBeUndefined();
            expect(res.getHeader('content-type')).toContain('application/json');
        }
    );

    test('allowlisting a practitioner address never grants developer-only access', async () => {
        const res = await executeRequest({
            method: 'GET',
            url: '/api/admin/llm-stats',
            headers: staffHeaders(),
        });

        expect(res.statusCode).toBe(403);
        expect(userService.findById).not.toHaveBeenCalled();
        expect(prisma.user.count).not.toHaveBeenCalled();
    });

    test.each([
        [
            { id: staff.id, accountClass: 'staff', tokenType: 'refresh' },
            'refresh',
        ],
        [{ id: staff.id, tokenType: 'access' }, 'markerless'],
    ])('rejects a %s bearer token with 401', async (claims) => {
        const res = await executeRequest({
            method: 'GET',
            url: '/api/admin/scales',
            headers: {
                Authorization: `Bearer ${jwt.sign(
                    claims,
                    process.env.JWT_SECRET
                )}`,
            },
        });

        expect(res.statusCode).toBe(401);
    });

    test('staff access token is rejected with 401 on an ordinary user endpoint', async () => {
        const res = await executeRequest({
            method: 'GET',
            url: '/api/user/profile',
            headers: staffHeaders(),
        });

        expect(res.statusCode).toBe(401);
        expect(userService.findById).not.toHaveBeenCalled();
    });
});
