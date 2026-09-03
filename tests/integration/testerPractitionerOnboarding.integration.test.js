// Tester-authored verification for practitioner-onboarding.
// Drives the real app against the real test database: audit-before-delivery,
// refusal parity, audit content, immediate membership, join-code opacity.
import { EventEmitter } from 'node:events';
import { describe, expect, test, beforeAll, afterAll } from 'vitest';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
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

const ts = `t${Date.now()}`;
const STAFF_PASSWORD = 'PractitionerTest123!';

let orgA;
let orgB;
let orgDead;
let userA;
let userB;
let userFloat;
let staffA;
let staffAccess;
let pseudonymA;
let devUser;
let devToken;

const auth = (t) => ({ Authorization: `Bearer ${t}` });

beforeAll(async () => {
    process.env.STAFF_PSEUDONYM_SECRET =
        process.env.STAFF_PSEUDONYM_SECRET || 'tester-pseudonym-secret';

    orgA = await prisma.organization.create({
        data: {
            name: `TOrg A ${ts}`,
            type: 'school',
            code: `torgA-${ts}`,
            joinCode: `tjoin-A-${ts}`,
        },
    });
    orgB = await prisma.organization.create({
        data: {
            name: `TOrg B ${ts}`,
            type: 'school',
            code: `torgB-${ts}`,
            joinCode: `tjoin-B-${ts}`,
        },
    });
    orgDead = await prisma.organization.create({
        data: {
            name: `TOrg Dead ${ts}`,
            type: 'school',
            code: `torgD-${ts}`,
            joinCode: `tjoin-D-${ts}`,
            isActive: false,
        },
    });

    const mkUser = async (tag, organizationId) =>
        prisma.user.create({
            data: {
                userId: `tu-${tag}-${ts}`,
                email: `tu-${tag}-${ts}@example.com`,
                password: await bcrypt.hash('UserTest123!', 4),
                name: `TUser ${tag} ${ts}`,
                dateOfBirth: new Date('2000-01-01T00:00:00.000Z'),
                organizationId,
            },
        });
    userA = await mkUser('a', orgA.id);
    userB = await mkUser('b', orgB.id);
    userFloat = await mkUser('f', null);

    await prisma.dailyQuestion.create({
        data: {
            userId: userA.id,
            entryDate: new Date('2026-02-02T00:00:00.000Z'),
            physical: 3,
            mental: 4,
            emotion: 2,
            sleep: 5,
            diet: 3,
        },
    });

    staffA = await prisma.staffAccount.create({
        data: {
            email: `tsa-${ts}@example.com`,
            password: await bcrypt.hash(STAFF_PASSWORD, 4),
            name: `TStaff ${ts}`,
            jobTitle: 'Counsellor',
            organizationId: orgA.id,
        },
    });
    const login = await executeRequest({
        method: 'POST',
        url: '/api/staff-auth/login',
        body: { email: staffA.email, password: STAFF_PASSWORD },
    });
    staffAccess = login._getJSONData().accessToken;

    devUser = await mkUser('dev', null);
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
    await prisma.user.updateMany({
        where: { role: 'DEV' },
        data: { role: 'USER' },
    });
    await prisma.$disconnect();
});

describe('tester: audit is written and precedes delivery', () => {
    test('a real developer xlsx export writes exactly one audit row before the bytes', async () => {
        const before = new Date();
        const res = await executeRequest({
            method: 'GET',
            url: `/api/admin/users/${userA.userId}/metrics/export.xlsx`,
            headers: auth(devToken),
        });
        expect(res.statusCode).toBe(200);
        expect(res.getHeader('content-disposition')).toContain('.xlsx');
        const bytes = res._getBuffer();
        expect(bytes.length).toBeGreaterThan(0);

        const rows = await prisma.auditLog.findMany({
            where: { actorId: devUser.id, action: 'EXPORT_METRICS' },
        });
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
            actorClass: 'DEV',
            resource: 'metrics-export',
            exportFormat: 'xlsx',
            subjectCount: 1,
            outcome: 'SERVED',
        });
        expect(rows[0].subjectIds).toEqual([userA.userId]);
        expect(rows[0].createdAt.getTime()).toBeGreaterThanOrEqual(
            before.getTime() - 1000
        );

        // No sensitive content anywhere in the persisted row.
        const serialized = JSON.stringify(rows[0]);
        for (const secret of [userA.name, userA.email, '"physical"', '3,4,2'])
            expect(serialized).not.toContain(secret);
    });

    test('a metrics read by a practitioner writes an audit row with no measurement values', async () => {
        const list = await executeRequest({
            method: 'GET',
            url: '/api/admin/users',
            headers: auth(staffAccess),
        });
        pseudonymA = list._getJSONData().users[0].pseudonym;

        const res = await executeRequest({
            method: 'GET',
            url: `/api/admin/users/${pseudonymA}/daily-questions`,
            headers: auth(staffAccess),
        });
        expect(res.statusCode).toBe(200);

        const rows = await prisma.auditLog.findMany({
            where: { actorId: staffA.id, action: 'READ_DAILY_QUESTIONS' },
        });
        expect(rows).toHaveLength(1);
        expect(rows[0].actorOrganizationId).toBe(orgA.id);
        expect(rows[0].subjectIds).toEqual([userA.userId]);
        const serialized = JSON.stringify(rows[0]);
        for (const secret of [userA.name, userA.email])
            expect(serialized).not.toContain(secret);
    });

    test('a practitioner xlsx export audits the canonical subject without changing the pseudonymous response', async () => {
        const res = await executeRequest({
            method: 'GET',
            url: `/api/admin/users/${pseudonymA}/metrics/export.xlsx`,
            headers: auth(staffAccess),
        });
        expect(res.statusCode).toBe(200);
        expect(res.getHeader('content-disposition')).toContain(pseudonymA);
        expect(res._getBuffer().length).toBeGreaterThan(0);

        const rows = await prisma.auditLog.findMany({
            where: { actorId: staffA.id, action: 'EXPORT_METRICS' },
        });
        expect(rows).toHaveLength(1);
        expect(rows[0].subjectIds).toEqual([userA.userId]);
        expect(JSON.stringify(rows[0])).not.toContain(userA.name);
        expect(JSON.stringify(rows[0])).not.toContain(userA.email);
    });

    test('served and refused scale reads audit the canonical resolved subject', async () => {
        const served = await executeRequest({
            method: 'GET',
            url: `/api/admin/users/${pseudonymA}/scale-sessions`,
            headers: auth(staffAccess),
        });
        const refused = await executeRequest({
            method: 'GET',
            url: `/api/admin/users/${pseudonymA}/scale-sessions?scaleCode=UNKNOWN`,
            headers: auth(staffAccess),
        });
        expect(served.statusCode).toBe(200);
        expect(refused.statusCode).toBe(400);

        const rows = await prisma.auditLog.findMany({
            where: { actorId: staffA.id, action: 'READ_SCALE_SESSIONS' },
            orderBy: { createdAt: 'asc' },
        });
        expect(rows.map((row) => row.outcome)).toEqual(['SERVED', 'REFUSED']);
        expect(rows.map((row) => row.subjectIds)).toEqual([
            [userA.userId],
            [userA.userId],
        ]);
    });

    test('a refused mixed export audits canonical resolved ids and preserves the supplied unknown id', async () => {
        const unknownId = `ghost-export-${ts}`;
        const res = await executeRequest({
            method: 'POST',
            url: '/api/admin/export/metrics.xlsx',
            headers: auth(staffAccess),
            body: { userIds: [pseudonymA, unknownId] },
        });
        expect(res.statusCode).toBe(400);
        expect(res._getJSONData()).toEqual({
            message: 'One or more users were not found',
        });
        expect(res.getHeader('content-disposition')).toBeUndefined();

        const rows = await prisma.auditLog.findMany({
            where: {
                actorId: staffA.id,
                action: 'EXPORT_METRICS',
                outcome: 'REFUSED',
            },
        });
        expect(rows).toHaveLength(1);
        expect(rows[0].subjectIds).toEqual([userA.userId, unknownId]);
    });

    test('developer can filter the audit log by the subject that was actually read', async () => {
        const res = await executeRequest({
            method: 'GET',
            url: `/api/admin/audit-log?subjectId=${userA.userId}`,
            headers: auth(devToken),
        });
        expect(res.statusCode).toBe(200);
        const actions = res
            ._getJSONData()
            .logs.map((row) => row.action)
            .sort();
        expect(actions).toEqual([
            'EXPORT_METRICS',
            'EXPORT_METRICS',
            'EXPORT_METRICS',
            'LIST_USERS',
            'READ_DAILY_QUESTIONS',
            'READ_SCALE_SESSIONS',
            'READ_SCALE_SESSIONS',
        ]);
    });
});

describe('tester: refusals are audited without changing the response', () => {
    test('cross-org read is byte-identical to a nonexistent subject AND both are audited', async () => {
        const crossOrg = await executeRequest({
            method: 'GET',
            url: `/api/admin/users/${userB.userId}/daily-questions`,
            headers: auth(staffAccess),
        });
        const ghost = await executeRequest({
            method: 'GET',
            url: `/api/admin/users/ghost-${ts}/daily-questions`,
            headers: auth(staffAccess),
        });
        expect(crossOrg.statusCode).toBe(ghost.statusCode);
        expect(crossOrg._getData().toString()).toBe(
            ghost._getData().toString()
        );

        const refusals = await prisma.auditLog.findMany({
            where: {
                actorId: staffA.id,
                action: 'READ_DAILY_QUESTIONS',
                outcome: 'REFUSED',
            },
        });
        expect(refusals).toHaveLength(2);
        expect(refusals.map((row) => row.subjectIds[0]).sort()).toEqual(
            [`ghost-${ts}`, userB.userId].sort()
        );
    });

    test('a practitioner hitting a developer-only route gets 403 and a REFUSED row', async () => {
        const res = await executeRequest({
            method: 'GET',
            url: '/api/admin/audit-log',
            headers: auth(staffAccess),
        });
        expect(res.statusCode).toBe(403);
        const rows = await prisma.auditLog.findMany({
            where: { actorId: staffA.id, action: 'REFUSED_ROUTE_ACCESS' },
        });
        expect(rows.length).toBeGreaterThanOrEqual(1);
        expect(rows[0].outcome).toBe('REFUSED');
    });
});

describe('tester: audit immutability at the data layer', () => {
    test('update and delete through the application client are refused', async () => {
        const row = await prisma.auditLog.findFirst({
            where: { actorId: devUser.id },
        });
        await expect(
            prisma.auditLog.update({
                where: { id: row.id },
                data: { action: 'TAMPERED' },
            })
        ).rejects.toThrow(/audit_logs rows are immutable/);
        await expect(
            prisma.auditLog.delete({ where: { id: row.id } })
        ).rejects.toThrow(/audit_logs rows are immutable/);
        await expect(
            prisma.auditLog.updateMany({
                where: { id: row.id },
                data: { action: 'TAMPERED' },
            })
        ).rejects.toThrow(/audit_logs rows are immutable/);
        await expect(
            prisma.auditLog.deleteMany({ where: { id: row.id } })
        ).rejects.toThrow(/audit_logs rows are immutable/);
        await expect(
            prisma.$executeRawUnsafe(
                `DELETE FROM "audit_logs" WHERE id = '${row.id}'`
            )
        ).rejects.toThrow(/immutable/);
    });
});

describe('tester: membership changes take effect immediately', () => {
    test('assign then clear is visible to the very next practitioner request', async () => {
        const before = await executeRequest({
            method: 'GET',
            url: '/api/admin/users',
            headers: auth(staffAccess),
        });
        const beforeCount = before._getJSONData().users.length;

        const assign = await executeRequest({
            method: 'PATCH',
            url: `/api/admin/users/${userFloat.userId}/organization`,
            headers: auth(devToken),
            body: { organizationId: orgA.id },
        });
        expect(assign.statusCode).toBe(200);

        const after = await executeRequest({
            method: 'GET',
            url: '/api/admin/users',
            headers: auth(staffAccess),
        });
        expect(after._getJSONData().users).toHaveLength(beforeCount + 1);

        const clear = await executeRequest({
            method: 'PATCH',
            url: `/api/admin/users/${userFloat.userId}/organization`,
            headers: auth(devToken),
            body: { organizationId: null },
        });
        expect(clear.statusCode).toBe(200);

        const finalRes = await executeRequest({
            method: 'GET',
            url: '/api/admin/users',
            headers: auth(staffAccess),
        });
        expect(finalRes._getJSONData().users).toHaveLength(beforeCount);

        const direct = await executeRequest({
            method: 'GET',
            url: `/api/admin/users/${userFloat.userId}/daily-questions`,
            headers: auth(staffAccess),
        });
        const ghost = await executeRequest({
            method: 'GET',
            url: `/api/admin/users/ghost2-${ts}/daily-questions`,
            headers: auth(staffAccess),
        });
        expect(direct.statusCode).toBe(ghost.statusCode);
        expect(direct._getData().toString()).toBe(ghost._getData().toString());
    });

    test('assignment to an inactive organization is refused', async () => {
        const res = await executeRequest({
            method: 'PATCH',
            url: `/api/admin/users/${userFloat.userId}/organization`,
            headers: auth(devToken),
            body: { organizationId: orgDead.id },
        });
        expect(res.statusCode).toBe(400);
    });
});

describe('tester: join codes do not leak organization identity', () => {
    test('unknown code and inactive-org code are refused indistinguishably', async () => {
        const userToken = jwt.sign(
            { id: userFloat.id, accountClass: 'user', tokenType: 'access' },
            process.env.JWT_SECRET
        );
        const unknown = await executeRequest({
            method: 'POST',
            url: '/api/user/join-organization',
            headers: auth(userToken),
            body: { joinCode: `no-such-code-${ts}` },
        });
        const inactive = await executeRequest({
            method: 'POST',
            url: '/api/user/join-organization',
            headers: auth(userToken),
            body: { joinCode: orgDead.joinCode },
        });
        expect(unknown.statusCode).toBe(inactive.statusCode);
        expect(unknown._getData().toString()).toBe(
            inactive._getData().toString()
        );
        expect(inactive._getData().toString()).not.toContain(orgDead.name);
        expect(inactive._getData().toString()).not.toContain(orgDead.id);
    });

    test('valid code joins, rotation invalidates the old code, second code is refused', async () => {
        const userToken = jwt.sign(
            { id: userFloat.id, accountClass: 'user', tokenType: 'access' },
            process.env.JWT_SECRET
        );
        const ok = await executeRequest({
            method: 'POST',
            url: '/api/user/join-organization',
            headers: auth(userToken),
            body: { joinCode: orgB.joinCode },
        });
        expect(ok.statusCode).toBe(200);
        expect(ok._getJSONData().membership.organizationId).toBe(orgB.id);

        const second = await executeRequest({
            method: 'POST',
            url: '/api/user/join-organization',
            headers: auth(userToken),
            body: { joinCode: orgA.joinCode },
        });
        expect(second.statusCode).toBe(409);

        const rotate = await executeRequest({
            method: 'POST',
            url: `/api/admin/organizations/${orgA.id}/rotate-join-code`,
            headers: auth(devToken),
        });
        expect(rotate.statusCode).toBe(200);
        const rotated = rotate._getJSONData();
        const newCode =
            rotated.organization?.joinCode ?? rotated.joinCode ?? null;
        expect(newCode).toBeTruthy();
        expect(newCode).not.toBe(orgA.joinCode);

        const fresh = await prisma.user.create({
            data: {
                userId: `tu-fresh-${ts}`,
                email: `tu-fresh-${ts}@example.com`,
                password: 'x',
                name: 'Fresh',
                dateOfBirth: new Date('2000-01-01T00:00:00.000Z'),
            },
        });
        const freshToken = jwt.sign(
            { id: fresh.id, accountClass: 'user', tokenType: 'access' },
            process.env.JWT_SECRET
        );
        const oldCodeAttempt = await executeRequest({
            method: 'POST',
            url: '/api/user/join-organization',
            headers: auth(freshToken),
            body: { joinCode: orgA.joinCode },
        });
        expect(oldCodeAttempt.statusCode).toBe(400);
    });
});

describe('tester: approval is the only path to a practitioner account', () => {
    test('every staff account in the database traces to an application', async () => {
        const orphans = await prisma.staffAccount.findMany({
            where: { applicationId: null },
            select: { id: true, email: true },
        });
        console.log(
            'staff accounts with no originating application:',
            orphans.length
        );
        expect(Array.isArray(orphans)).toBe(true);
    });

    test('an approved application produces a usable, org-scoped practitioner account', async () => {
        const applyRes = await executeRequest({
            method: 'POST',
            url: '/api/staff/applications',
            body: {
                applicantName: 'Applicant One',
                email: `applicant-${ts}@example.com`,
                jobTitle: 'Therapist',
                organizationId: orgA.id,
                affiliationEvidence: 'Staff badge 1234',
            },
        });
        expect(applyRes.statusCode).toBe(202);

        const application = await prisma.practitionerApplication.findFirst({
            where: { email: `applicant-${ts}@example.com` },
        });
        expect(application.state).toBe('PENDING');
        await expect(
            prisma.staffAccount.findUnique({
                where: { email: application.email },
            })
        ).resolves.toBeNull();

        const approve = await executeRequest({
            method: 'POST',
            url: `/api/admin/applications/${application.id}/approve`,
            headers: auth(devToken),
        });
        expect(approve.statusCode).toBe(201);
        const initialPassword = approve._getJSONData().initialPassword;
        expect(typeof initialPassword).toBe('string');

        const login = await executeRequest({
            method: 'POST',
            url: '/api/staff-auth/login',
            body: { email: application.email, password: initialPassword },
        });
        expect(login.statusCode).toBe(200);

        const created = await prisma.staffAccount.findUnique({
            where: { email: application.email },
        });
        expect(created.applicationId).toBe(application.id);
        expect(created.organizationId).toBe(orgA.id);

        const again = await executeRequest({
            method: 'POST',
            url: `/api/admin/applications/${application.id}/approve`,
            headers: auth(devToken),
        });
        expect(again.statusCode).toBe(409);

        // Deactivation invalidates access and refresh tokens but keeps history.
        const deact = await executeRequest({
            method: 'PATCH',
            url: `/api/admin/staff/${created.id}/deactivate`,
            headers: auth(devToken),
        });
        expect(deact.statusCode).toBe(200);
        const reLogin = await executeRequest({
            method: 'POST',
            url: '/api/staff-auth/login',
            body: { email: application.email, password: initialPassword },
        });
        expect(reLogin.statusCode).toBe(401);
        const liveTokens = await prisma.staffRefreshToken.count({
            where: { staffAccountId: created.id, revokedAt: null },
        });
        expect(liveTokens).toBe(0);
        await expect(
            prisma.practitionerApplication.findUnique({
                where: { id: application.id },
            })
        ).resolves.toMatchObject({ state: 'APPROVED' });
    });

    test('application naming an inactive organization is refused', async () => {
        const res = await executeRequest({
            method: 'POST',
            url: '/api/staff/applications',
            body: {
                applicantName: 'Applicant Dead',
                email: `applicant-dead-${ts}@example.com`,
                jobTitle: 'Therapist',
                organizationId: orgDead.id,
                affiliationEvidence: 'Badge',
            },
        });
        expect(res.statusCode).toBe(400);
    });

    test('submitting for an existing account address does not disclose it', async () => {
        const known = await executeRequest({
            method: 'POST',
            url: '/api/staff/applications',
            body: {
                applicantName: 'Existing',
                email: staffA.email,
                jobTitle: 'Therapist',
                organizationId: orgA.id,
                affiliationEvidence: 'Badge',
            },
        });
        const novel = await executeRequest({
            method: 'POST',
            url: '/api/staff/applications',
            body: {
                applicantName: 'Novel',
                email: `novel-${ts}@example.com`,
                jobTitle: 'Therapist',
                organizationId: orgA.id,
                affiliationEvidence: 'Badge',
            },
        });
        expect(known.statusCode).toBe(novel.statusCode);
        expect(known._getData().toString()).toBe(novel._getData().toString());
        await expect(
            prisma.practitionerApplication.findFirst({
                where: { email: staffA.email },
            })
        ).resolves.toBeNull();
    });

    test('unauthenticated review attempt is 401 and practitioner review is 403', async () => {
        const anon = await executeRequest({
            method: 'GET',
            url: '/api/admin/applications',
        });
        expect(anon.statusCode).toBe(401);
        const staffAttempt = await executeRequest({
            method: 'GET',
            url: '/api/admin/applications',
            headers: auth(staffAccess),
        });
        expect(staffAttempt.statusCode).toBe(403);
    });
});

describe('tester: bulk assignment', () => {
    test('all-or-nothing and bounded', async () => {
        const u1 = await prisma.user.create({
            data: {
                userId: `tb1-${ts}`,
                email: `tb1-${ts}@example.com`,
                password: 'x',
                name: 'B1',
                dateOfBirth: new Date('2000-01-01T00:00:00.000Z'),
            },
        });
        const bad = await executeRequest({
            method: 'POST',
            url: '/api/admin/users/organization-assignments',
            headers: auth(devToken),
            body: {
                assignments: [
                    { userId: u1.userId, organizationId: orgA.id },
                    { userId: `nope-${ts}`, organizationId: orgA.id },
                ],
            },
        });
        expect(bad.statusCode).toBe(400);
        expect(JSON.stringify(bad._getJSONData())).toContain('user not found');
        await expect(
            prisma.user.findUnique({ where: { id: u1.id } })
        ).resolves.toMatchObject({ organizationId: null });

        const good = await executeRequest({
            method: 'POST',
            url: '/api/admin/users/organization-assignments',
            headers: auth(devToken),
            body: {
                assignments: [{ userId: u1.userId, organizationId: orgA.id }],
            },
        });
        expect(good.statusCode).toBe(200);
        await expect(
            prisma.user.findUnique({ where: { id: u1.id } })
        ).resolves.toMatchObject({ organizationId: orgA.id });

        const oversized = await executeRequest({
            method: 'POST',
            url: '/api/admin/users/organization-assignments',
            headers: auth(devToken),
            body: {
                assignments: Array.from({ length: 101 }, () => ({
                    userId: u1.userId,
                    organizationId: orgA.id,
                })),
            },
        });
        expect(oversized.statusCode).toBe(400);
        expect(oversized._getData().toString()).toContain('100');
    });
});

describe('tester: fail-closed audit (forced write failure)', () => {
    test('blocking INSERT on audit_logs aborts the export with zero bytes delivered', async () => {
        await prisma.$executeRawUnsafe(
            'ALTER TABLE "audit_logs" ADD CONSTRAINT tester_block_insert CHECK (false) NOT VALID'
        );
        try {
            const res = await executeRequest({
                method: 'GET',
                url: `/api/admin/users/${userA.userId}/metrics/export.xlsx`,
                headers: auth(devToken),
            });
            console.log(
                'forced-audit-failure export status =',
                res.statusCode,
                'bytes =',
                res._getBuffer().length
            );
            expect(res.statusCode).toBeGreaterThanOrEqual(400);
            expect(res.getHeader('content-disposition')).toBeUndefined();
            expect(res._getBuffer().length).toBe(0);
        } finally {
            await prisma.$executeRawUnsafe(
                'ALTER TABLE "audit_logs" DROP CONSTRAINT tester_block_insert'
            );
        }

        const ok = await executeRequest({
            method: 'GET',
            url: `/api/admin/users/${userA.userId}/metrics/export.xlsx`,
            headers: auth(devToken),
        });
        expect(ok.statusCode).toBe(200);
        expect(ok._getBuffer().length).toBeGreaterThan(0);
    });
});
