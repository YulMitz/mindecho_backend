// Tester round-2 independent verification of B1 (practitioner audit attribution).
// Written by the tester seat, not derived from the coder's assertions: it drives the
// real app against the real test DB, reads audit_logs directly, and checks the
// developer-facing audit-log filter by the REAL subject id.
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

const ts = `r2${Date.now()}`;
const STAFF_PASSWORD = 'Round2Test123!';
const auth = (t) => ({ Authorization: `Bearer ${t}` });

let orgA;
let orgB;
let userA;
let userB;
let staffA;
let staffAccess;
let devUser;
let devToken;
let pseudonymA;

beforeAll(async () => {
    process.env.STAFF_PSEUDONYM_SECRET =
        process.env.STAFF_PSEUDONYM_SECRET || 'tester-pseudonym-secret';

    const mkOrg = async (tag) =>
        prisma.organization.create({
            data: {
                name: `R2 Org ${tag} ${ts}`,
                type: 'school',
                code: `r2org${tag}-${ts}`,
                joinCode: `r2join-${tag}-${ts}`,
            },
        });
    orgA = await mkOrg('A');
    orgB = await mkOrg('B');

    const mkUser = async (tag, organizationId) =>
        prisma.user.create({
            data: {
                userId: `r2u-${tag}-${ts}`,
                email: `r2u-${tag}-${ts}@example.com`,
                password: await bcrypt.hash('UserTest123!', 4),
                name: `R2User ${tag} ${ts}`,
                dateOfBirth: new Date('2000-01-01T00:00:00.000Z'),
                organizationId,
            },
        });
    userA = await mkUser('a', orgA.id);
    userB = await mkUser('b', orgB.id);

    await prisma.dailyQuestion.create({
        data: {
            userId: userA.id,
            entryDate: new Date('2026-03-03T00:00:00.000Z'),
            physical: 3,
            mental: 4,
            emotion: 2,
            sleep: 5,
            diet: 3,
        },
    });

    staffA = await prisma.staffAccount.create({
        data: {
            email: `r2sa-${ts}@example.com`,
            password: await bcrypt.hash(STAFF_PASSWORD, 4),
            name: `R2Staff ${ts}`,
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

    const list = await executeRequest({
        method: 'GET',
        url: '/api/admin/users',
        headers: auth(staffAccess),
    });
    const mine = list
        ._getJSONData()
        .users.filter((u) => typeof u.pseudonym === 'string');
    expect(mine).toHaveLength(1);
    pseudonymA = mine[0].pseudonym;
});

afterAll(async () => {
    await prisma.user.updateMany({
        where: { role: 'DEV' },
        data: { role: 'USER' },
    });
    await prisma.$disconnect();
});

describe('round2 B1: practitioner activity is attributable to the real subject', () => {
    test('practitioner read + export audit under the real userId and are findable by the developer filter', async () => {
        expect(pseudonymA).not.toBe(userA.userId);

        const read = await executeRequest({
            method: 'GET',
            url: `/api/admin/users/${pseudonymA}/daily-questions`,
            headers: auth(staffAccess),
        });
        expect(read.statusCode).toBe(200);

        const exp = await executeRequest({
            method: 'GET',
            url: `/api/admin/users/${pseudonymA}/metrics/export.xlsx`,
            headers: auth(staffAccess),
        });
        expect(exp.statusCode).toBe(200);
        expect(exp._getBuffer().length).toBeGreaterThan(0);

        // Raw DB truth, not the app's own view.
        const raw = await prisma.$queryRawUnsafe(
            `SELECT action, outcome, subject_ids FROM audit_logs WHERE actor_id = $1 AND action IN ('READ_DAILY_QUESTIONS','EXPORT_METRICS') ORDER BY created_at ASC`,
            staffA.id
        );
        expect(raw.length).toBe(2);
        for (const row of raw) {
            expect(row.subject_ids).toEqual([userA.userId]);
            expect(row.subject_ids).not.toContain(pseudonymA);
        }

        // Developer filtering by the REAL subject id finds the practitioner's rows.
        const filtered = await executeRequest({
            method: 'GET',
            url: `/api/admin/audit-log?subjectId=${userA.userId}`,
            headers: auth(devToken),
        });
        expect(filtered.statusCode).toBe(200);
        const logs = filtered._getJSONData().logs;
        const byStaff = logs.filter((l) => l.actorId === staffA.id);
        // LIST_USERS from beforeAll is also (correctly) attributed to the real id.
        expect(byStaff.map((l) => l.action).sort()).toEqual([
            'EXPORT_METRICS',
            'LIST_USERS',
            'READ_DAILY_QUESTIONS',
        ]);

        // Filtering by the pseudonym must find nothing for this staff member.
        const byPseudo = await executeRequest({
            method: 'GET',
            url: `/api/admin/audit-log?subjectId=${pseudonymA}`,
            headers: auth(devToken),
        });
        expect(byPseudo.statusCode).toBe(200);
        expect(
            byPseudo._getJSONData().logs.filter((l) => l.actorId === staffA.id)
        ).toHaveLength(0);
    });

    test('no response-surface regression: practitioner payloads leak no real identity', async () => {
        const surfaces = [];
        for (const url of [
            '/api/admin/users',
            `/api/admin/users/${pseudonymA}/daily-questions`,
            `/api/admin/users/${pseudonymA}/scale-sessions`,
        ]) {
            const res = await executeRequest({
                method: 'GET',
                url,
                headers: auth(staffAccess),
            });
            expect(res.statusCode).toBe(200);
            surfaces.push(res._getData().toString());
        }
        const exp = await executeRequest({
            method: 'GET',
            url: `/api/admin/users/${pseudonymA}/metrics/export.xlsx`,
            headers: auth(staffAccess),
        });
        surfaces.push(String(exp.getHeader('content-disposition')));

        for (const body of surfaces) {
            for (const secret of [userA.userId, userA.email, userA.name]) {
                expect(body).not.toContain(secret);
            }
        }
        expect(surfaces[0]).toContain(pseudonymA);
    });

    test('audit rows carry no sensitive content for a metrics read or an export', async () => {
        const raw = await prisma.$queryRawUnsafe(
            `SELECT * FROM audit_logs WHERE actor_id = $1`,
            staffA.id
        );
        expect(raw.length).toBeGreaterThan(0);
        const serialized = JSON.stringify(raw, (_k, v) =>
            typeof v === 'bigint' ? String(v) : v
        );
        for (const secret of [
            userA.email,
            userA.name,
            '"physical"',
            'password',
        ]) {
            expect(serialized).not.toContain(secret);
        }
    });

    test('cross-org read is byte-identical to a ghost read and both refuse under the supplied id', async () => {
        const crossOrg = await executeRequest({
            method: 'GET',
            url: `/api/admin/users/${userB.userId}/daily-questions`,
            headers: auth(staffAccess),
        });
        const ghost = await executeRequest({
            method: 'GET',
            url: `/api/admin/users/r2ghost-${ts}/daily-questions`,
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
        expect(refusals.map((r) => r.subjectIds[0]).sort()).toEqual(
            [`r2ghost-${ts}`, userB.userId].sort()
        );
    });
});

describe('round2: fail-closed still holds', () => {
    test('blocking INSERT on audit_logs aborts a practitioner export with zero bytes', async () => {
        await prisma.$executeRawUnsafe(
            `ALTER TABLE "audit_logs" ADD CONSTRAINT r2_block_insert CHECK (false) NOT VALID`
        );
        try {
            const res = await executeRequest({
                method: 'GET',
                url: `/api/admin/users/${pseudonymA}/metrics/export.xlsx`,
                headers: auth(staffAccess),
            });
            expect(res.statusCode).toBeGreaterThanOrEqual(400);
            expect(res._getBuffer().length).toBe(0);
            expect(res.getHeader('content-disposition')).toBeUndefined();
        } finally {
            await prisma.$executeRawUnsafe(
                `ALTER TABLE "audit_logs" DROP CONSTRAINT r2_block_insert`
            );
        }

        // and the audit path works again afterwards
        const after = await executeRequest({
            method: 'GET',
            url: `/api/admin/users/${pseudonymA}/daily-questions`,
            headers: auth(staffAccess),
        });
        expect(after.statusCode).toBe(200);
    });
});
