import prisma from '../config/database.js';
import { isPractitionerScope, requireCallerScope } from './callerScope.js';
import { AUDIT_ACTIONS, recordAudit } from './auditService.js';

const DAY = 86_400_000;
const OFFSET = 8 * 3_600_000;
export const DIMENSIONS = ['mental', 'emotion', 'sleep', 'physical', 'diet'];
const finite = (value) => typeof value === 'number' && Number.isFinite(value);
const round = (value) => Math.round(value * 100) / 100;
const mean = (values) =>
    values.reduce((sum, value) => sum + value, 0) / values.length;
const localDate = (value) =>
    new Date(+value + OFFSET).toISOString().slice(0, 10);

// Complete Taipei calendar days keep both comparison periods equally long.
export function aggregateWindow({ days = '30', to } = {}, now = new Date()) {
    if (
        !['string', 'number'].includes(typeof days) ||
        !['7', '30', '90'].includes(String(days))
    )
        return null;
    const today = new Date(`${localDate(now)}T00:00:00+08:00`);
    const lastCompleteDate = localDate(new Date(+today - DAY));
    const endDate = to ?? lastCompleteDate;
    if (typeof endDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(endDate))
        return null;
    const end = new Date(`${endDate}T00:00:00+08:00`);
    if (
        !Number.isFinite(+end) ||
        localDate(end) !== endDate ||
        endDate > lastCompleteDate
    )
        return null;
    const until = new Date(+end + DAY);
    const from = new Date(+until - Number(days) * DAY);
    return {
        days: Number(days),
        from,
        until,
        previousFrom: new Date(+from - Number(days) * DAY),
    };
}

function stats(values) {
    const sorted = [...values].sort((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);
    return {
        participants: sorted.length,
        mean: sorted.length ? round(mean(sorted)) : null,
        median: sorted.length
            ? round(
                  sorted.length % 2
                      ? sorted[middle]
                      : (sorted[middle - 1] + sorted[middle]) / 2
              )
            : null,
        min: sorted.length ? round(sorted[0]) : null,
        max: sorted.length ? round(sorted.at(-1)) : null,
    };
}

function perStudent(rows, key, latest = false) {
    const groups = new Map();
    for (const row of rows) {
        if (!finite(row[key])) continue;
        if (!groups.has(row.userId)) groups.set(row.userId, []);
        // Scale rows are ordered newest first, with an id tie-breaker.
        if (!latest || groups.get(row.userId).length === 0)
            groups.get(row.userId).push(row[key]);
    }
    return new Map([...groups].map(([id, values]) => [id, mean(values)]));
}

function metric(current, previous, key, latest = false) {
    const a = perStudent(current, key, latest);
    const b = perStudent(previous, key, latest);
    const pairs = [...a].filter(([id]) => b.has(id));
    return {
        ...stats([...a.values()]),
        records: current.filter((row) => finite(row[key])).length,
        comparison: {
            participants: pairs.length,
            previousMean: pairs.length
                ? round(mean(pairs.map(([id]) => b.get(id))))
                : null,
            currentMean: pairs.length
                ? round(mean(pairs.map(([, value]) => value)))
                : null,
            change: pairs.length
                ? round(mean(pairs.map(([id, value]) => value - b.get(id))))
                : null,
        },
    };
}

export function summarizeCohort({
    daily,
    sessions,
    scales,
    totalStudents,
    window,
}) {
    const inCurrent = (time) =>
        +new Date(time) >= +window.from && +new Date(time) < +window.until;
    const inPrevious = (time) =>
        +new Date(time) >= +window.previousFrom &&
        +new Date(time) < +window.from;
    const current = daily.filter((row) => inCurrent(row.entryDate));
    const previous = daily.filter((row) => inPrevious(row.entryDate));
    const currentScales = sessions.filter((row) => inCurrent(row.createdAt));
    const previousScales = sessions.filter((row) => inPrevious(row.createdAt));
    const dailyParticipants = new Set(
        current
            .filter((row) => DIMENSIONS.some((key) => finite(row[key])))
            .map((row) => row.userId)
    );
    const scaleParticipants = new Set(
        currentScales
            .filter((row) => finite(row.totalScore))
            .map((row) => row.userId)
    );
    const days = new Map();
    for (const row of current) {
        const key = localDate(new Date(row.entryDate));
        if (!days.has(key)) days.set(key, []);
        days.get(key).push(row);
    }
    return {
        window: {
            days: window.days,
            from: localDate(window.from),
            to: localDate(new Date(+window.until - DAY)),
            previousFrom: localDate(window.previousFrom),
            previousTo: localDate(new Date(+window.from - DAY)),
            timeZone: 'Asia/Taipei',
        },
        totalStudents,
        participation: {
            daily: dailyParticipants.size,
            scales: scaleParticipants.size,
            any: new Set([...dailyParticipants, ...scaleParticipants]).size,
        },
        daily: {
            dimensions: DIMENSIONS.map((key) => ({
                key,
                ...metric(current, previous, key),
            })),
            byDay: Array.from({ length: window.days }, (_, index) => {
                const date = localDate(new Date(+window.from + index * DAY));
                const rows = days.get(date) || [];
                return {
                    date,
                    dimensions: DIMENSIONS.map((key) => ({
                        key,
                        ...stats([...perStudent(rows, key).values()]),
                    })),
                };
            }),
        },
        scales: scales.map(({ id, code, name, description }) => ({
            code,
            name,
            description,
            ...metric(
                currentScales.filter((row) => row.scaleId === id),
                previousScales.filter((row) => row.scaleId === id),
                'totalScore',
                true
            ),
        })),
    };
}

export async function getCohortAggregate({
    callerScope,
    auditContext,
    window,
}) {
    requireCallerScope(callerScope);
    const scope = isPractitionerScope(callerScope)
        ? { organizationId: callerScope.organizationId }
        : {};
    // One snapshot for roster, measurements and audit; no per-student API fan-out.
    return prisma.$transaction(
        async (tx) => {
            const users = await tx.user.findMany({
                where: scope,
                select: { id: true, userId: true },
            });
            const owned = {
                userId: { in: users.map((user) => user.id) },
                user: scope,
            };
            const range = { gte: window.previousFrom, lt: window.until };
            const [daily, sessions, scales] = await Promise.all([
                users.length
                    ? tx.dailyQuestion.findMany({
                          where: { ...owned, entryDate: range },
                          select: {
                              userId: true,
                              entryDate: true,
                              ...Object.fromEntries(
                                  DIMENSIONS.map((key) => [key, true])
                              ),
                          },
                      })
                    : [],
                users.length
                    ? tx.scaleSession.findMany({
                          where: { ...owned, createdAt: range },
                          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
                          select: {
                              userId: true,
                              scaleId: true,
                              totalScore: true,
                              createdAt: true,
                          },
                      })
                    : [],
                tx.scale.findMany({
                    orderBy: { code: 'asc' },
                    select: {
                        id: true,
                        code: true,
                        name: true,
                        description: true,
                    },
                }),
            ]);
            const result = summarizeCohort({
                daily,
                sessions,
                scales,
                totalStudents: users.length,
                window,
            });
            await recordAudit(
                {
                    auditContext,
                    action: AUDIT_ACTIONS.READ_COHORT_AGGREGATE,
                    resource: 'cohort-aggregate',
                    subjectIds: users.map((user) => user.userId),
                    outcome: 'SERVED',
                },
                tx
            );
            return result;
        },
        { isolationLevel: 'RepeatableRead' }
    );
}
