import { EventEmitter } from 'node:events';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { createRequest, createResponse } from 'node-mocks-http';

const prisma = vi.hoisted(() => ({
    auditLog: {
        create: vi.fn(),
        count: vi.fn(),
        findMany: vi.fn(),
    },
    user: { findUnique: vi.fn(), findFirst: vi.fn(), findMany: vi.fn() },
    dailyQuestion: { count: vi.fn(), findMany: vi.fn() },
    scale: { findUnique: vi.fn(), findMany: vi.fn() },
    scaleSession: { findMany: vi.fn() },
}));

vi.mock('../src/config/database.js', () => ({ default: prisma, prisma }));
vi.mock('../prisma-client/index.js', () => ({
    PrismaClient: vi.fn(() => prisma),
}));

import { exportUserMetrics } from '../src/controllers/adminController.js';
import { listAuditLogs } from '../src/services/auditService.js';
import { backofficeRouteDefinitions } from '../src/routes/admin.js';

const caller = {
    id: 'dev-1',
    role: 'DEV',
    email: 'dev@example.com',
};
const subject = {
    id: 'subject-pk',
    userId: 'subject-1',
    name: 'Sensitive Name',
    email: 'sensitive@example.com',
    organizationId: 'org-1',
};

beforeEach(() => {
    vi.clearAllMocks();
    prisma.user.findUnique.mockResolvedValue(subject);
    prisma.dailyQuestion.count.mockResolvedValue(1);
    prisma.dailyQuestion.findMany.mockResolvedValue([
        {
            id: 'daily-1',
            entryDate: new Date('2026-08-01T00:00:00.000Z'),
            physical: 1,
            mental: 2,
            emotion: 3,
            sleep: 4,
            diet: 5,
        },
    ]);
    prisma.scaleSession.findMany.mockResolvedValue([
        {
            id: 'scale-1',
            totalScore: 19,
            createdAt: new Date('2026-08-01T00:00:00.000Z'),
            scale: { code: 'PHQ-9', name: 'PHQ-9' },
            answers: [
                {
                    value: 3,
                    question: {
                        order: 1,
                        text: 'Sensitive answer prompt',
                        isReverse: false,
                    },
                },
            ],
        },
    ]);
    prisma.auditLog.create.mockResolvedValue({ id: 'audit-1' });
});

async function runExport(res) {
    const req = createRequest({
        method: 'GET',
        url: `/api/admin/users/${subject.userId}/metrics/export.xlsx`,
        params: { userId: subject.userId },
        query: {},
    });
    req.callerScope = { kind: 'developer' };
    req.dev = caller;
    const next = vi.fn();
    await exportUserMetrics(req, res, next);
    return next;
}

describe('audit-before-delivery', () => {
    test('commits the audit row before workbook bytes are written', async () => {
        const events = [];
        prisma.auditLog.create.mockImplementation(async () => {
            events.push('audit');
            return { id: 'audit-1' };
        });
        const res = createResponse({ eventEmitter: EventEmitter });
        const originalWrite = res.write.bind(res);
        res.write = (...args) => {
            events.push('byte');
            return originalWrite(...args);
        };

        const next = await runExport(res);
        expect(next).not.toHaveBeenCalled();
        expect(res.statusCode).toBe(200);
        expect(events.indexOf('audit')).toBeGreaterThanOrEqual(0);
        expect(events.indexOf('byte')).toBeGreaterThan(events.indexOf('audit'));
    });

    test('an audit failure aborts export before headers or bytes', async () => {
        prisma.auditLog.create.mockRejectedValue(
            new Error('audit unavailable')
        );
        const res = createResponse({ eventEmitter: EventEmitter });
        const next = await runExport(res);
        expect(next).toHaveBeenCalledWith(
            expect.objectContaining({ message: 'audit unavailable' })
        );
        expect(res.getHeader('content-disposition')).toBeUndefined();
        expect(res._getBuffer()).toHaveLength(0);
    });

    test('audit metadata structurally excludes measurements, answers, and message content', async () => {
        const res = createResponse({ eventEmitter: EventEmitter });
        await runExport(res);
        const auditData = prisma.auditLog.create.mock.calls[0][0].data;
        expect(auditData).toMatchObject({
            action: 'EXPORT_METRICS',
            resource: 'metrics-export',
            subjectIds: [subject.userId],
            exportFormat: 'xlsx',
            outcome: 'SERVED',
        });
        const serialized = JSON.stringify(auditData);
        for (const sensitive of [
            'Sensitive Name',
            'sensitive@example.com',
            'Sensitive answer prompt',
            '19',
        ]) {
            expect(serialized).not.toContain(sensitive);
        }
    });
});

describe('audit listing and coverage', () => {
    test('lists reverse chronologically with every supported filter', async () => {
        prisma.auditLog.count.mockResolvedValue(1);
        prisma.auditLog.findMany.mockResolvedValue([{ id: 'audit-1' }]);
        const from = new Date('2026-08-01T00:00:00Z');
        const to = new Date('2026-08-02T00:00:00Z');
        await listAuditLogs({
            actorId: 'staff-1',
            subjectId: 'subject-1',
            organizationId: 'org-1',
            from,
            to,
        });
        expect(prisma.auditLog.findMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: {
                    actorId: 'staff-1',
                    subjectIds: { has: 'subject-1' },
                    actorOrganizationId: 'org-1',
                    createdAt: { gte: from, lte: to },
                },
                orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            })
        );
    });

    test('every registered admin route declares audit coverage; only scale catalogue is exempt', () => {
        expect(
            backofficeRouteDefinitions.every(
                ({ auditRequired }) => typeof auditRequired === 'boolean'
            )
        ).toBe(true);
        expect(
            backofficeRouteDefinitions
                .filter(({ auditRequired }) => !auditRequired)
                .map(
                    ({ method, path: routePath }) =>
                        `${method.toUpperCase()} ${routePath}`
                )
        ).toEqual(['GET /scales']);
    });

    test('migration and production code enforce append-only audit rows', async () => {
        const migration = await readFile(
            new URL(
                '../prisma/migrations/20260817080000_practitioner_onboarding/migration.sql',
                import.meta.url
            ),
            'utf8'
        );
        expect(migration).toMatch(/BEFORE UPDATE OR DELETE ON "audit_logs"/);
        expect(migration).toMatch(/ERRCODE = '55000'/);
        expect(migration).toMatch(
            /REVOKE UPDATE, DELETE ON "audit_logs" FROM PUBLIC/
        );
        expect(migration).toMatch(/USING GIN \("subject_ids"\)/);

        const serviceDirectory = new URL('../src/', import.meta.url);
        const files = [];
        async function walk(directory) {
            for (const entry of await readdir(directory, {
                withFileTypes: true,
            })) {
                const target = path.join(directory, entry.name);
                if (entry.isDirectory()) await walk(target);
                else if (entry.name.endsWith('.js')) files.push(target);
            }
        }
        await walk(serviceDirectory.pathname);
        const source = (
            await Promise.all(files.map((file) => readFile(file, 'utf8')))
        ).join('\n');
        expect(source).not.toMatch(
            /auditLog\.(update|updateMany|delete|deleteMany|upsert)\s*\(/
        );
    });
});
