import { PrismaClient } from '../../prisma-client/index.js';
import {
    listUsers as listUsersService,
    listDailyQuestions as listDailyQuestionsService,
    listScaleSessions as listScaleSessionsService,
    listScales as listScalesService,
    listDiaries as listDiariesService,
} from '../services/adminMetricsService.js';
import {
    buildSessionsArchive,
    buildSessionTranscript,
    buildMetricsWorkbook,
    InvalidSessionOwnershipError,
    loadSessionForExport,
    MAX_SESSIONS_PER_ARCHIVE,
    MAX_USERS_PER_WORKBOOK,
    sessionTranscriptFilename,
    UnknownUserIdsError,
} from '../services/adminExportService.js';
import {
    AUDIT_ACTIONS,
    auditContextFromRequest,
    recordAudit,
} from '../services/auditService.js';

const prisma = new PrismaClient();

const TZ_OFFSET_MIN = 8 * 60; // Asia/Taipei
const TAIPEI_OFFSET_MS = TZ_OFFSET_MIN * 60_000;

const STATS_WINDOW_DAYS = 30;
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 200;
const MAX_MESSAGES_PER_SESSION = 500;
const ISO_8601_RE =
    /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2}))?$/;
const XLSX_CONTENT_TYPE =
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

function parseIsoDate(value, { endOfDay = false } = {}) {
    if (value == null || value === '') return null;
    if (!ISO_8601_RE.test(value)) return undefined;

    const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value);
    const date = dateOnly
        ? new Date(`${value}T${endOfDay ? '23:59:59.999' : '00:00:00.000'}Z`)
        : new Date(value);
    if (Number.isNaN(date.getTime())) return undefined;
    if (dateOnly && date.toISOString().slice(0, 10) !== value) return undefined;
    return date;
}

function generationDate() {
    return new Date(Date.now() + TAIPEI_OFFSET_MS).toISOString().slice(0, 10);
}

function safeFilenamePart(value) {
    return String(value).replace(/[^a-zA-Z0-9._-]/g, '_');
}

function parseExportDateRange(fromValue, toValue) {
    const from = parseIsoDate(fromValue);
    const to = parseIsoDate(toValue, { endOfDay: true });
    if (from === undefined || to === undefined || (from && to && from > to)) {
        return null;
    }
    return { from, to };
}

async function sendWorkbook(res, workbook, filename) {
    res.setHeader('Content-Type', XLSX_CONTENT_TYPE);
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');
    await workbook.xlsx.write(res);
    res.end();
}

// Returns Monday-00:00 Taipei (as a UTC Date) for the week containing `now`,
// plus the exclusive end (next Monday 00:00 Taipei).
export function taipeiWeekRange(now = new Date()) {
    const taipeiNow = new Date(now.getTime() + TZ_OFFSET_MIN * 60_000);
    const dow = (taipeiNow.getUTCDay() + 6) % 7; // Mon=0..Sun=6
    const taipeiMondayMidnightAsUtcParts = new Date(
        Date.UTC(
            taipeiNow.getUTCFullYear(),
            taipeiNow.getUTCMonth(),
            taipeiNow.getUTCDate() - dow,
            0,
            0,
            0,
            0
        )
    );
    const weekStartUtc = new Date(
        taipeiMondayMidnightAsUtcParts.getTime() - TZ_OFFSET_MIN * 60_000
    );
    const weekEndUtc = new Date(weekStartUtc.getTime() + 7 * 24 * 3600_000);
    return { weekStartUtc, weekEndUtc };
}

// "YYYY-MM-DD" in Asia/Taipei for a given UTC Date.
function taipeiDateString(date) {
    const t = new Date(date.getTime() + TAIPEI_OFFSET_MS);
    return t.toISOString().slice(0, 10);
}

// ─── GET /api/admin/users ────────────────────────────────────────────────────
export const listUsers = async (req, res, next) => {
    try {
        return res.json({
            users: await listUsersService({
                callerScope: req.callerScope,
                auditContext: auditContextFromRequest(req),
            }),
        });
    } catch (err) {
        next(err);
    }
};

// ─── GET /api/admin/llm-stats ────────────────────────────────────────────────
export const llmStats = async (req, res, next) => {
    try {
        const now = new Date();
        const days = STATS_WINDOW_DAYS;
        const todayTaipeiStr = taipeiDateString(now);
        const todayTaipeiMidnightUtc = new Date(
            `${todayTaipeiStr}T00:00:00+08:00`
        );
        const from = new Date(
            todayTaipeiMidnightUtc.getTime() - (days - 1) * 24 * 3600_000
        );
        const to = new Date(todayTaipeiMidnightUtc.getTime() + 24 * 3600_000);

        // Pull all MODEL messages in the window with the fields we need.
        const messages = await prisma.message.findMany({
            where: {
                messageType: 'MODEL',
                timestamp: { gte: from, lt: to },
            },
            select: {
                userId: true,
                chatbotType: true,
                provider: true,
                metadata: true,
                timestamp: true,
            },
        });

        const tokensOf = (m) => {
            const t = m?.metadata?.tokens || {};
            const input = Number(t.input) || 0;
            const output = Number(t.output) || 0;
            const total = Number(t.total) || input + output;
            return { input, output, total };
        };

        const totals = {
            inputTokens: 0,
            outputTokens: 0,
            totalTokens: 0,
            requestCount: messages.length,
            activeUsers: new Set(messages.map((m) => m.userId)).size,
        };
        const byChatbotMap = new Map();
        const byProviderMap = new Map();
        const byDayMap = new Map();
        const perUserMap = new Map(); // user.id -> aggregates

        for (const m of messages) {
            const { input, output, total } = tokensOf(m);
            totals.inputTokens += input;
            totals.outputTokens += output;
            totals.totalTokens += total;

            const cb = m.chatbotType || 'UNKNOWN';
            const cur1 = byChatbotMap.get(cb) || {
                chatbotType: cb,
                requestCount: 0,
                totalTokens: 0,
            };
            cur1.requestCount += 1;
            cur1.totalTokens += total;
            byChatbotMap.set(cb, cur1);

            const pv = m.provider || 'UNKNOWN';
            const cur2 = byProviderMap.get(pv) || {
                provider: pv,
                requestCount: 0,
                totalTokens: 0,
            };
            cur2.requestCount += 1;
            cur2.totalTokens += total;
            byProviderMap.set(pv, cur2);

            const day = taipeiDateString(m.timestamp);
            const cur3 = byDayMap.get(day) || {
                date: day,
                requestCount: 0,
                totalTokens: 0,
            };
            cur3.requestCount += 1;
            cur3.totalTokens += total;
            byDayMap.set(day, cur3);

            const cur4 = perUserMap.get(m.userId) || {
                userIdPk: m.userId,
                requestCount: 0,
                inputTokens: 0,
                outputTokens: 0,
                totalTokens: 0,
            };
            cur4.requestCount += 1;
            cur4.inputTokens += input;
            cur4.outputTokens += output;
            cur4.totalTokens += total;
            perUserMap.set(m.userId, cur4);
        }

        // Fill day buckets aligned to Taipei dates within [from, to).
        const byDay = [];
        for (let i = 0; i < days; i++) {
            const d = new Date(from.getTime() + i * 24 * 3600_000);
            const key = taipeiDateString(d);
            byDay.push(
                byDayMap.get(key) || {
                    date: key,
                    requestCount: 0,
                    totalTokens: 0,
                }
            );
        }

        // Weekly active time per user: based on this Taipei-week's messages
        // (USER + MODEL both count as activity).
        const { weekStartUtc, weekEndUtc } = taipeiWeekRange(now);
        const weekMessages = await prisma.message.findMany({
            where: { timestamp: { gte: weekStartUtc, lt: weekEndUtc } },
            select: { userId: true, timestamp: true },
        });

        // user.id -> { dayKey -> { min, max } }
        const userDayRange = new Map();
        for (const m of weekMessages) {
            const dayKey = taipeiDateString(m.timestamp);
            if (!userDayRange.has(m.userId))
                userDayRange.set(m.userId, new Map());
            const dayMap = userDayRange.get(m.userId);
            const cur = dayMap.get(dayKey);
            const ts = m.timestamp.getTime();
            if (!cur) dayMap.set(dayKey, { min: ts, max: ts, count: 1 });
            else {
                cur.min = Math.min(cur.min, ts);
                cur.max = Math.max(cur.max, ts);
                cur.count += 1;
            }
        }

        const weeklyActiveSecOf = (userPk) => {
            const dayMap = userDayRange.get(userPk);
            if (!dayMap) return 0;
            let total = 0;
            for (const { min, max, count } of dayMap.values()) {
                if (count >= 2) total += Math.floor((max - min) / 1000);
            }
            return total;
        };

        // Note: m.userId stores the User.userId handle (not the User.id PK),
        // so perUserMap and userDayRange keys are handles.
        const userHandles = new Set([
            ...perUserMap.keys(),
            ...userDayRange.keys(),
        ]);
        const userRows = userHandles.size
            ? await prisma.user.findMany({
                  where: { userId: { in: [...userHandles] } },
                  select: { id: true, userId: true, name: true, email: true },
              })
            : [];
        const userById = new Map(userRows.map((u) => [u.userId, u]));

        const perUser = [...userHandles].map((handle) => {
            const u = userById.get(handle);
            const agg = perUserMap.get(handle) || {
                requestCount: 0,
                inputTokens: 0,
                outputTokens: 0,
                totalTokens: 0,
            };
            return {
                userId: u?.userId || null,
                name: u?.name || null,
                email: u?.email || null,
                requestCount: agg.requestCount,
                inputTokens: agg.inputTokens,
                outputTokens: agg.outputTokens,
                totalTokens: agg.totalTokens,
                weeklyActiveTimeSec: weeklyActiveSecOf(handle),
            };
        });

        await recordAudit({
            auditContext: auditContextFromRequest(req),
            action: AUDIT_ACTIONS.READ_LLM_STATS,
            resource: 'llm-stats',
            subjectIds: perUser.map((user) => user.userId).filter(Boolean),
            outcome: 'SERVED',
        });
        return res.json({
            window: { from: from.toISOString(), to: to.toISOString(), days },
            totals,
            byChatbotType: [...byChatbotMap.values()],
            byProvider: [...byProviderMap.values()],
            byDay,
            perUser,
        });
    } catch (err) {
        next(err);
    }
};

// ─── GET /api/admin/users/:userId/chats ──────────────────────────────────────
export const getUserChats = async (req, res, next) => {
    try {
        const { userId } = req.params;
        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const pageSize = Math.min(
            MAX_PAGE_SIZE,
            Math.max(1, parseInt(req.query.pageSize, 10) || DEFAULT_PAGE_SIZE)
        );

        const user = await prisma.user.findUnique({
            where: { userId },
            select: { id: true, userId: true, name: true, email: true },
        });
        if (!user) {
            await recordAudit({
                auditContext: auditContextFromRequest(req),
                action: AUDIT_ACTIONS.READ_CHATS,
                resource: 'chat-sessions',
                subjectIds: [userId],
                outcome: 'REFUSED',
            });
            return res.status(404).json({ message: 'User not found' });
        }

        const [totalSessions, sessions] = await Promise.all([
            prisma.chatSession.count({ where: { userId: user.userId } }),
            prisma.chatSession.findMany({
                where: { userId: user.userId },
                orderBy: { updatedAt: 'desc' },
                skip: (page - 1) * pageSize,
                take: pageSize,
                select: {
                    id: true,
                    sessionId: true,
                    title: true,
                    chatbotType: true,
                    provider: true,
                    isActive: true,
                    createdAt: true,
                    updatedAt: true,
                    _count: { select: { messages: true } },
                    messages: {
                        orderBy: { timestamp: 'asc' },
                        take: MAX_MESSAGES_PER_SESSION,
                        select: {
                            id: true,
                            sessionId: true,
                            messageType: true,
                            chatbotType: true,
                            provider: true,
                            content: true,
                            metadata: true,
                            timestamp: true,
                        },
                    },
                },
            }),
        ]);

        await recordAudit({
            auditContext: auditContextFromRequest(req),
            action: AUDIT_ACTIONS.READ_CHATS,
            resource: 'chat-sessions',
            subjectIds: [userId],
            outcome: 'SERVED',
        });
        return res.json({
            user,
            sessions: sessions.map((s) => {
                const { _count, ...rest } = s;
                const messageCount = _count.messages;
                return {
                    ...rest,
                    messageCount,
                    messagesTruncated: messageCount > MAX_MESSAGES_PER_SESSION,
                };
            }),
            pagination: { page, pageSize, totalSessions },
        });
    } catch (err) {
        next(err);
    }
};

// ─── GET /api/admin/users/:userId/daily-questions ─────────────────────────────
export const getUserDiaries = async (req, res, next) => {
    try {
        const from = parseIsoDate(req.query.from);
        const to = parseIsoDate(req.query.to, { endOfDay: true });
        if (
            from === undefined ||
            to === undefined ||
            (from && to && from > to)
        ) {
            return res
                .status(400)
                .json({ message: 'Invalid ISO-8601 date range' });
        }
        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const pageSize = Math.min(
            50,
            Math.max(1, parseInt(req.query.pageSize, 10) || 20)
        );
        const result = await listDiariesService({
            callerScope: req.callerScope,
            auditContext: auditContextFromRequest(req),
            userId: req.params.userId,
            from,
            to,
            page,
            pageSize,
        });
        if (!result) return res.status(404).json({ message: 'User not found' });
        res.setHeader('Cache-Control', 'no-store');
        return res.json({
            ...result,
            pagination: { page, pageSize, total: result.total },
        });
    } catch (error) {
        next(error);
    }
};

export const getUserDailyQuestions = async (req, res, next) => {
    try {
        const from = parseIsoDate(req.query.from);
        const to = parseIsoDate(req.query.to, { endOfDay: true });
        if (
            from === undefined ||
            to === undefined ||
            (from && to && from > to)
        ) {
            return res
                .status(400)
                .json({ message: 'Invalid ISO-8601 date range' });
        }
        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const pageSize = Math.min(
            MAX_PAGE_SIZE,
            Math.max(1, parseInt(req.query.pageSize, 10) || DEFAULT_PAGE_SIZE)
        );
        const result = await listDailyQuestionsService({
            callerScope: req.callerScope,
            auditContext: auditContextFromRequest(req),
            userId: req.params.userId,
            from,
            to,
            page,
            pageSize,
        });

        if (!result) return res.status(404).json({ message: 'User not found' });

        return res.json({
            user: result.user,
            records: result.records.map((record) => ({
                ...record,
                entryDate: record.entryDate.toISOString(),
            })),
            pagination: { page, pageSize, total: result.total },
        });
    } catch (err) {
        next(err);
    }
};

// ─── GET /api/admin/users/:userId/scale-sessions ──────────────────────────────
export const getUserScaleSessions = async (req, res, next) => {
    try {
        const from = parseIsoDate(req.query.from);
        const to = parseIsoDate(req.query.to, { endOfDay: true });
        if (
            from === undefined ||
            to === undefined ||
            (from && to && from > to)
        ) {
            return res
                .status(400)
                .json({ message: 'Invalid ISO-8601 date range' });
        }
        const result = await listScaleSessionsService({
            callerScope: req.callerScope,
            auditContext: auditContextFromRequest(req),
            userId: req.params.userId,
            scaleCode: req.query.scaleCode,
            from,
            to,
            includeAnswers: req.query.includeAnswers === 'true',
        });

        if (!result) return res.status(404).json({ message: 'User not found' });
        if (result.unknownScale) {
            return res.status(400).json({ message: 'Unknown scaleCode' });
        }

        return res.json({
            user: result.user,
            records: result.records.map((record) => ({
                ...record,
                createdAt: record.createdAt.toISOString(),
            })),
        });
    } catch (err) {
        next(err);
    }
};

// ─── Admin metrics exports ───────────────────────────────────────────────────
export const exportUserMetrics = async (req, res, next) => {
    try {
        const range = parseExportDateRange(req.query.from, req.query.to);
        if (!range) {
            return res
                .status(400)
                .json({ message: 'Invalid ISO-8601 date range' });
        }

        const userId = req.params.userId;
        const workbook = await buildMetricsWorkbook({
            callerScope: req.callerScope,
            auditContext: auditContextFromRequest(req),
            userIds: [userId],
            ...range,
            includeUserId: false,
        });
        return await sendWorkbook(
            res,
            workbook,
            `metrics_${safeFilenamePart(userId)}_${generationDate()}.xlsx`
        );
    } catch (err) {
        if (err instanceof UnknownUserIdsError) {
            return res.status(404).json({ message: 'User not found' });
        }
        if (res.headersSent) return res.destroy(err);
        return next(err);
    }
};

export const exportMetricsBatch = async (req, res, next) => {
    try {
        const { userIds, from: fromValue, to: toValue } = req.body || {};
        if (!Array.isArray(userIds) || userIds.length === 0) {
            return res
                .status(400)
                .json({ message: 'userIds must not be empty' });
        }
        if (userIds.length > MAX_USERS_PER_WORKBOOK) {
            return res.status(400).json({
                message: `userIds cannot exceed ${MAX_USERS_PER_WORKBOOK}`,
            });
        }
        if (
            userIds.some(
                (userId) => typeof userId !== 'string' || !userId.trim()
            )
        ) {
            return res
                .status(400)
                .json({ message: 'userIds must contain strings' });
        }

        const range = parseExportDateRange(fromValue, toValue);
        if (!range) {
            return res
                .status(400)
                .json({ message: 'Invalid ISO-8601 date range' });
        }

        const uniqueUserIds = [...new Set(userIds)];
        const workbook = await buildMetricsWorkbook({
            callerScope: req.callerScope,
            auditContext: auditContextFromRequest(req),
            userIds: uniqueUserIds,
            ...range,
            includeUserId: true,
        });
        return await sendWorkbook(
            res,
            workbook,
            `metrics_batch_${generationDate()}.xlsx`
        );
    } catch (err) {
        if (err instanceof UnknownUserIdsError) {
            return res.status(400).json({ message: err.message });
        }
        if (res.headersSent) return res.destroy(err);
        return next(err);
    }
};

export const exportSessionTranscript = async (req, res, next) => {
    try {
        const session = await loadSessionForExport({
            callerScope: req.callerScope,
            auditContext: auditContextFromRequest(req),
            sessionId: req.params.sessionId,
        });
        if (!session)
            return res.status(404).json({ message: 'Session not found' });

        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.setHeader(
            'Content-Disposition',
            `attachment; filename="${sessionTranscriptFilename(session)}"`
        );
        res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');
        return res.end(buildSessionTranscript(session));
    } catch (err) {
        if (res.headersSent) return res.destroy(err);
        return next(err);
    }
};

export const exportSessionsBatch = async (req, res, next) => {
    try {
        const { userId, sessionIds } = req.body || {};
        if (typeof userId !== 'string' || !userId.trim()) {
            return res.status(400).json({ message: 'userId is required' });
        }
        if (!Array.isArray(sessionIds) || sessionIds.length === 0) {
            return res
                .status(400)
                .json({ message: 'sessionIds must not be empty' });
        }
        if (sessionIds.length > MAX_SESSIONS_PER_ARCHIVE) {
            return res.status(400).json({
                message: `sessionIds cannot exceed ${MAX_SESSIONS_PER_ARCHIVE}`,
            });
        }
        if (
            sessionIds.some(
                (sessionId) =>
                    typeof sessionId !== 'string' || !sessionId.trim()
            )
        ) {
            return res
                .status(400)
                .json({ message: 'sessionIds must contain strings' });
        }

        const uniqueSessionIds = [...new Set(sessionIds)];
        const archive = await buildSessionsArchive({
            callerScope: req.callerScope,
            auditContext: auditContextFromRequest(req),
            userId,
            sessionIds: uniqueSessionIds,
        });

        res.setHeader('Content-Type', 'application/zip');
        res.setHeader(
            'Content-Disposition',
            `attachment; filename="sessions_${safeFilenamePart(userId)}_${generationDate()}.zip"`
        );
        res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');
        archive.on('error', (err) => res.destroy(err));
        archive.pipe(res);
        return await archive.finalize();
    } catch (err) {
        if (err instanceof InvalidSessionOwnershipError) {
            return res.status(400).json({ message: err.message });
        }
        if (res.headersSent) return res.destroy(err);
        return next(err);
    }
};

// ─── GET /api/admin/scales ────────────────────────────────────────────────────
export const listScales = async (req, res, next) => {
    try {
        return res.json({
            scales: await listScalesService({ callerScope: req.callerScope }),
        });
    } catch (err) {
        next(err);
    }
};

export default {
    listUsers,
    llmStats,
    getUserChats,
    getUserDailyQuestions,
    getUserScaleSessions,
    exportUserMetrics,
    exportMetricsBatch,
    exportSessionTranscript,
    exportSessionsBatch,
    listScales,
};
