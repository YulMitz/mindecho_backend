// Tester-authored verification for admin-roles-and-orgs.
// Builds two real organizations with real users and staff, then exercises the
// practitioner boundary end to end against the test database.
import { EventEmitter } from 'node:events';
import { describe, expect, test, beforeAll, afterAll } from 'vitest';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import ExcelJS from 'exceljs';
import { createRequest, createResponse } from 'node-mocks-http';
import app from '../../src/app.js';
import { PrismaClient } from '../../prisma-client/index.js';

const prisma = new PrismaClient();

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

const ts = Date.now();
const STAFF_PASSWORD = 'PractitionerTest123!';

let orgA;
let orgB;
let orgDead;
let userA;
let userB;
let userNoOrg;
let staffA;
let staffB;
let staffDead;
let staffAAccess;
let staffARefresh;
let devToken;
let devUser;

async function makeUser(email, name, organizationId) {
    return prisma.user.create({
        data: {
            userId: `${email.split('@')[0]}`,
            email,
            password: await bcrypt.hash('UserTest123!', 4),
            name,
            dateOfBirth: new Date('2000-01-01T00:00:00.000Z'),
            nickname: `${name}-nick`,
            avatar: `https://example.com/${name}.png`,
            organizationId,
        },
    });
}

async function makeStaff(email, organizationId) {
    return prisma.staffAccount.create({
        data: {
            email,
            password: await bcrypt.hash(STAFF_PASSWORD, 4),
            name: `Staff ${email}`,
            jobTitle: 'Counsellor',
            organizationId,
        },
    });
}

async function staffLogin(email) {
    const res = await executeRequest({
        method: 'POST',
        url: '/api/staff-auth/login',
        body: { email, password: STAFF_PASSWORD },
    });
    return { status: res.statusCode, body: res._getJSONData() };
}

beforeAll(async () => {
    process.env.STAFF_PSEUDONYM_SECRET =
        process.env.STAFF_PSEUDONYM_SECRET || 'tester-pseudonym-secret';

    orgA = await prisma.organization.create({
        data: {
            name: 'Org A',
            type: 'school',
            code: `orgA-${ts}`,
            joinCode: `join-orgA-${ts}`,
        },
    });
    orgB = await prisma.organization.create({
        data: {
            name: 'Org B',
            type: 'school',
            code: `orgB-${ts}`,
            joinCode: `join-orgB-${ts}`,
        },
    });
    orgDead = await prisma.organization.create({
        data: {
            name: 'Org Dead',
            type: 'school',
            code: `orgDead-${ts}`,
            joinCode: `join-orgDead-${ts}`,
            isActive: false,
        },
    });

    userA = await makeUser(`ua-${ts}@example.com`, `UserA${ts}`, orgA.id);
    userB = await makeUser(`ub-${ts}@example.com`, `UserB${ts}`, orgB.id);
    userNoOrg = await makeUser(`un-${ts}@example.com`, `UserN${ts}`, null);

    await prisma.dailyQuestion.create({
        data: {
            userId: userA.id,
            entryDate: new Date('2026-01-01T00:00:00.000Z'),
            physical: 3,
            mental: 4,
            emotion: 2,
            sleep: 5,
            diet: 3,
        },
    });
    await prisma.dailyQuestion.create({
        data: {
            userId: userB.id,
            entryDate: new Date('2026-01-01T00:00:00.000Z'),
            physical: 1,
            mental: 1,
            emotion: 1,
            sleep: 1,
            diet: 1,
        },
    });

    staffA = await makeStaff(`sa-${ts}@example.com`, orgA.id);
    staffB = await makeStaff(`sb-${ts}@example.com`, orgB.id);
    staffDead = await makeStaff(`sd-${ts}@example.com`, orgDead.id);

    const login = await staffLogin(staffA.email);
    staffAAccess = login.body.accessToken;
    staffARefresh = login.body.refreshToken;

    devUser = await makeUser(`dev-${ts}@example.com`, `Dev${ts}`, null);
    await prisma.user.update({
        where: { id: devUser.id },
        data: { role: 'DEV' },
    });
    devToken = jwt.sign(
        { id: devUser.id, accountClass: 'user', tokenType: 'access' },
        process.env.JWT_SECRET
    );
});

afterAll(async () => {
    // Leave no DEV-role account behind: admin.integration.test.js exercises the
    // zero-DEV bootstrap allowlist and would otherwise see a populated DEV row.
    await prisma.user.updateMany({
        where: { role: 'DEV' },
        data: { role: 'USER' },
    });
    await prisma.$disconnect();
});

const staffAuth = (token) => ({ Authorization: `Bearer ${token}` });

describe('tenancy boundary (live, two organizations)', () => {
    test('practitioner user list contains only its own organization', async () => {
        const res = await executeRequest({
            method: 'GET',
            url: '/api/admin/users',
            headers: staffAuth(staffAAccess),
        });
        expect(res.statusCode).toBe(200);
        const text = res._getData().toString();
        expect(text).not.toContain(userB.userId);
        expect(text).not.toContain(userB.email);
        expect(text).not.toContain(userA.email);
        expect(text).not.toContain(userA.name);
        expect(text).not.toContain(userNoOrg.userId);
        const { users } = JSON.parse(text);
        expect(users).toHaveLength(1);
        expect(users[0].pseudonym).toMatch(/^subject-[0-9a-f]{16}$/);
    });

    test('cross-org user is byte-identical to a nonexistent user', async () => {
        const paths = [
            (id) => `/api/admin/users/${id}/daily-questions`,
            (id) => `/api/admin/users/${id}/scale-sessions`,
        ];
        for (const build of paths) {
            const crossOrg = await executeRequest({
                method: 'GET',
                url: build(userB.userId),
                headers: staffAuth(staffAAccess),
            });
            const noOrg = await executeRequest({
                method: 'GET',
                url: build(userNoOrg.userId),
                headers: staffAuth(staffAAccess),
            });
            const ghost = await executeRequest({
                method: 'GET',
                url: build(`no-such-user-${ts}`),
                headers: staffAuth(staffAAccess),
            });
            expect(crossOrg.statusCode).toBe(ghost.statusCode);
            expect(noOrg.statusCode).toBe(ghost.statusCode);
            expect(crossOrg._getData().toString()).toBe(
                ghost._getData().toString()
            );
            expect(noOrg._getData().toString()).toBe(
                ghost._getData().toString()
            );
        }
    });

    test('single-subject xlsx export for a cross-org user matches the nonexistent-user response', async () => {
        const crossOrg = await executeRequest({
            method: 'GET',
            url: `/api/admin/users/${userB.userId}/metrics/export.xlsx`,
            headers: staffAuth(staffAAccess),
        });
        const ghost = await executeRequest({
            method: 'GET',
            url: `/api/admin/users/ghost-${ts}/metrics/export.xlsx`,
            headers: staffAuth(staffAAccess),
        });
        expect(crossOrg.statusCode).toBe(ghost.statusCode);
        expect(crossOrg._getData().toString()).toBe(
            ghost._getData().toString()
        );
        expect(crossOrg.getHeader('content-disposition')).toBeUndefined();
    });

    test('batch export with an out-of-scope subject is rejected wholesale and leaks nothing', async () => {
        const mixed = await executeRequest({
            method: 'POST',
            url: '/api/admin/export/metrics.xlsx',
            headers: staffAuth(staffAAccess),
            body: { userIds: [userA.userId, userB.userId] },
        });
        const ghost = await executeRequest({
            method: 'POST',
            url: '/api/admin/export/metrics.xlsx',
            headers: staffAuth(staffAAccess),
            body: { userIds: [userA.userId, `ghost-${ts}`] },
        });
        expect(mixed.statusCode).toBe(400);
        expect(mixed._getData().toString()).toBe(ghost._getData().toString());
        expect(mixed._getData().toString()).not.toContain(userB.userId);
        expect(mixed.getHeader('content-disposition')).toBeUndefined();
    });

    test('practitioner workbook is de-identified and pseudonyms are stable', async () => {
        const first = await executeRequest({
            method: 'GET',
            url: `/api/admin/users/${userA.userId}/metrics/export.xlsx`,
            headers: staffAuth(staffAAccess),
        });
        expect(first.statusCode).toBe(200);

        const second = await executeRequest({
            method: 'POST',
            url: '/api/admin/export/metrics.xlsx',
            headers: staffAuth(staffAAccess),
            body: { userIds: [userA.userId] },
        });
        expect(second.statusCode).toBe(200);

        const readCells = async (res) => {
            const workbook = new ExcelJS.Workbook();
            await workbook.xlsx.load(res._getBuffer());
            const cells = [];
            workbook.eachSheet((sheet) =>
                sheet.eachRow((row) =>
                    row.eachCell((cell) => cells.push(String(cell.value)))
                )
            );
            return cells;
        };

        const cellsOne = await readCells(first);
        const cellsTwo = await readCells(second);
        const forbidden = [
            userA.name,
            userA.email,
            userA.nickname,
            userA.avatar,
            '2000-01-01',
            userA.id,
            userA.userId,
        ];
        for (const cells of [cellsOne, cellsTwo]) {
            for (const value of forbidden) {
                expect(cells.join('\u0000')).not.toContain(value);
            }
        }
        const pseudoOne = cellsOne.find((v) => v.startsWith('subject-'));
        const pseudoTwo = cellsTwo.find((v) => v.startsWith('subject-'));
        expect(pseudoOne).toBeDefined();
        expect(pseudoOne).toBe(pseudoTwo);
    });

    test('developer output still carries identifying fields', async () => {
        const res = await executeRequest({
            method: 'GET',
            url: '/api/admin/users',
            headers: staffAuth(devToken),
        });
        expect(res.statusCode).toBe(200);
        const text = res._getData().toString();
        expect(text).toContain(userA.email);
        expect(text).toContain(userB.email);
    });

    test('chat surfaces are denied to practitioners with zero bytes', async () => {
        for (const request of [
            { method: 'GET', url: `/api/admin/users/${userA.userId}/chats` },
            { method: 'GET', url: '/api/admin/sessions/whatever/export.txt' },
            {
                method: 'POST',
                url: '/api/admin/export/sessions',
                body: { userId: userA.userId, sessionIds: ['whatever'] },
            },
            { method: 'GET', url: '/api/admin/llm-stats' },
        ]) {
            const res = await executeRequest({
                ...request,
                headers: staffAuth(staffAAccess),
            });
            expect(res.statusCode, request.url).toBe(403);
            expect(res.getHeader('content-disposition')).toBeUndefined();
            expect(res._getData().toString().length).toBeLessThan(120);
        }
    });
});

describe('staff authentication (live)', () => {
    test('practitioner credentials fail on the ordinary user login endpoint', async () => {
        const res = await executeRequest({
            method: 'POST',
            url: '/api/auth/login',
            body: { email: staffA.email, password: STAFF_PASSWORD },
        });
        expect(res.statusCode).toBe(401);
    });

    test('ordinary user credentials fail on the staff login endpoint', async () => {
        const res = await executeRequest({
            method: 'POST',
            url: '/api/staff-auth/login',
            body: { email: userA.email, password: 'UserTest123!' },
        });
        expect(res.statusCode).toBe(401);
    });

    test('login on a deactivated organization is refused', async () => {
        const res = await staffLogin(staffDead.email);
        expect(res.status).toBe(401);
    });

    test('user token on a staff-scoped endpoint is rejected as non-developer', async () => {
        const userToken = jwt.sign(
            { id: userA.id, accountClass: 'user', tokenType: 'access' },
            process.env.JWT_SECRET
        );
        const res = await executeRequest({
            method: 'GET',
            url: '/api/admin/users',
            headers: staffAuth(userToken),
        });
        expect(res.statusCode).toBe(403);
    });

    test('staff access token is rejected on an ordinary user endpoint', async () => {
        const res = await executeRequest({
            method: 'GET',
            url: '/api/user/profile',
            headers: staffAuth(staffAAccess),
        });
        expect(res.statusCode).toBe(401);
    });

    test('refresh token cannot be used as an access token', async () => {
        const res = await executeRequest({
            method: 'GET',
            url: '/api/admin/users',
            headers: staffAuth(staffARefresh),
        });
        expect(res.statusCode).toBe(401);
    });

    test('expired access token is refused', async () => {
        const expired = jwt.sign(
            {
                id: staffA.id,
                accountClass: 'staff',
                tokenType: 'access',
                exp: Math.floor(Date.now() / 1000) - 60,
            },
            process.env.JWT_SECRET
        );
        const res = await executeRequest({
            method: 'GET',
            url: '/api/admin/users',
            headers: staffAuth(expired),
        });
        expect(res.statusCode).toBe(401);
    });

    test('refresh works, then fails after logout revocation', async () => {
        const login = await staffLogin(staffB.email);
        const refreshToken = login.body.refreshToken;

        const ok = await executeRequest({
            method: 'POST',
            url: '/api/staff-auth/refresh',
            body: { refreshToken },
        });
        expect(ok.statusCode).toBe(200);
        expect(ok._getJSONData().accessToken).toBeTruthy();

        const out = await executeRequest({
            method: 'POST',
            url: '/api/staff-auth/logout',
            body: { refreshToken },
        });
        expect(out.statusCode).toBe(204);

        const after = await executeRequest({
            method: 'POST',
            url: '/api/staff-auth/refresh',
            body: { refreshToken },
        });
        expect(after.statusCode).toBe(401);
    });

    test('refresh is refused for a deactivated account and a deactivated organization', async () => {
        const deactivatedAccount = await makeStaff(
            `sx-${ts}@example.com`,
            orgA.id
        );
        const l1 = await staffLogin(deactivatedAccount.email);
        await prisma.staffAccount.update({
            where: { id: deactivatedAccount.id },
            data: { isActive: false },
        });
        const r1 = await executeRequest({
            method: 'POST',
            url: '/api/staff-auth/refresh',
            body: { refreshToken: l1.body.refreshToken },
        });
        expect(r1.statusCode).toBe(401);

        const orgToKill = await prisma.organization.create({
            data: {
                name: 'Org K',
                type: 'school',
                code: `orgK-${ts}`,
                joinCode: `join-orgK-${ts}`,
            },
        });
        const staffK = await makeStaff(`sk-${ts}@example.com`, orgToKill.id);
        const l2 = await staffLogin(staffK.email);
        await prisma.organization.update({
            where: { id: orgToKill.id },
            data: { isActive: false },
        });
        const r2 = await executeRequest({
            method: 'POST',
            url: '/api/staff-auth/refresh',
            body: { refreshToken: l2.body.refreshToken },
        });
        expect(r2.statusCode).toBe(401);

        const expiredStaff = await makeStaff(`se-${ts}@example.com`, orgA.id);
        const l3 = await staffLogin(expiredStaff.email);
        await prisma.staffRefreshToken.updateMany({
            where: { staffAccountId: expiredStaff.id },
            data: { expiresAt: new Date(Date.now() - 1000) },
        });
        const r3 = await executeRequest({
            method: 'POST',
            url: '/api/staff-auth/refresh',
            body: { refreshToken: l3.body.refreshToken },
        });
        expect(r3.statusCode).toBe(401);
    });

    test('staff account cannot be created without an organization', async () => {
        await expect(
            prisma.staffAccount.create({
                data: {
                    email: `noorg-${ts}@example.com`,
                    password: 'x',
                    name: 'No Org',
                    jobTitle: 'Counsellor',
                },
            })
        ).rejects.toThrow();
    });

    test('access token lifetime is measured in hours and shorter than the refresh token', async () => {
        const access = jwt.decode(staffAAccess);
        const refresh = jwt.decode(staffARefresh);
        const accessSeconds = access.exp - access.iat;
        expect(accessSeconds).toBeLessThanOrEqual(12 * 3600);
        expect(accessSeconds).toBeGreaterThanOrEqual(3600);
        expect(refresh.exp - refresh.iat).toBeGreaterThan(accessSeconds);
    });

    test('practitioner in the developer allowlist still gets 403 on a developer route', async () => {
        const previous = process.env.ADMIN_USERNAMES;
        process.env.ADMIN_USERNAMES = staffA.email;
        try {
            const res = await executeRequest({
                method: 'GET',
                url: '/api/admin/llm-stats',
                headers: staffAuth(staffAAccess),
            });
            expect(res.statusCode).toBe(403);
        } finally {
            if (previous === undefined) delete process.env.ADMIN_USERNAMES;
            else process.env.ADMIN_USERNAMES = previous;
        }
    });
});

describe('caller scope is mandatory in the shared services', () => {
    test('metrics and export services throw without a caller scope', async () => {
        const metrics = await import(
            '../../src/services/adminMetricsService.js'
        );
        const exports_ = await import(
            '../../src/services/adminExportService.js'
        );

        await expect(metrics.listUsers({})).rejects.toThrow(
            /callerScope is required/
        );
        await expect(
            metrics.listDailyQuestions({ userId: userA.userId })
        ).rejects.toThrow(/callerScope is required/);
        await expect(
            metrics.listScaleSessions({ userId: userA.userId })
        ).rejects.toThrow(/callerScope is required/);
        await expect(metrics.listScales({})).rejects.toThrow(
            /callerScope is required/
        );
        await expect(
            metrics.listSessionsForExport({ sessionIds: [] })
        ).rejects.toThrow(/callerScope is required/);
        await expect(
            exports_.buildMetricsWorkbook({ userIds: [userA.userId] })
        ).rejects.toThrow(/callerScope is required/);
        await expect(
            exports_.loadSessionForExport({ sessionId: 'x' })
        ).rejects.toThrow(/callerScope is required/);
        await expect(
            exports_.buildSessionsArchive({
                userId: userA.userId,
                sessionIds: [],
            })
        ).rejects.toThrow(/callerScope is required/);

        const practitionerScope = {
            kind: 'practitioner',
            organizationId: orgA.id,
        };
        await expect(
            metrics.listSessionsForExport({
                callerScope: practitionerScope,
                sessionIds: [],
            })
        ).rejects.toThrow(/developer caller scope is required/);
        await expect(
            exports_.buildSessionsArchive({
                callerScope: practitionerScope,
                userId: userA.userId,
                sessionIds: [],
            })
        ).rejects.toThrow(/developer caller scope is required/);
    });
});
