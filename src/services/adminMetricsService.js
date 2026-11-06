import prisma from '../config/database.js';
import {
    isPractitionerScope,
    requireCallerScope,
    requireDeveloperScope,
} from './callerScope.js';
import { deidentifyUser, subjectPseudonym } from './deidentify.js';
import { AUDIT_ACTIONS, recordAudit } from './auditService.js';

const USER_SELECT = {
    id: true,
    userId: true,
    name: true,
    email: true,
    organizationId: true,
};

const findScopedUser = async (userId, callerScope) => {
    if (!isPractitionerScope(callerScope)) {
        return prisma.user.findUnique({
            where: { userId },
            select: USER_SELECT,
        });
    }
    const direct = await prisma.user.findFirst({
        where: { userId, organizationId: callerScope.organizationId },
        select: USER_SELECT,
    });
    if (direct || !userId.startsWith('subject-')) return direct;
    const candidates = await prisma.user.findMany({
        where: { organizationId: callerScope.organizationId },
        select: USER_SELECT,
    });
    return (
        candidates.find(
            (candidate) => subjectPseudonym(candidate.id) === userId
        ) || null
    );
};

const auditIfRequested = async (auditContext, entry) => {
    if (auditContext) await recordAudit({ auditContext, ...entry });
};

export async function listUsers({ callerScope, auditContext } = {}) {
    requireCallerScope(callerScope);
    const practitioner = isPractitionerScope(callerScope);
    const users = await prisma.user.findMany({
        ...(practitioner && {
            where: { organizationId: callerScope.organizationId },
        }),
        orderBy: { createdAt: 'desc' },
        select: {
            id: true,
            userId: true,
            email: true,
            name: true,
            ...(practitioner && {
                nickname: true,
                avatar: true,
                dateOfBirth: true,
                organizationId: true,
            }),
            isActive: true,
            lastLoginAt: true,
            createdAt: true,
            dataAnalysisConsent: true,
        },
    });

    await auditIfRequested(auditContext, {
        action: AUDIT_ACTIONS.LIST_USERS,
        resource: 'users',
        subjectIds: users.map((user) => user.userId),
        outcome: 'SERVED',
    });

    if (practitioner) {
        return users.map((user) => deidentifyUser(user, callerScope));
    }

    const userHandles = users.map((user) => user.userId).filter(Boolean);
    const [messageGroups, sessionGroups, lastMessageGroups] = await Promise.all(
        [
            prisma.message.groupBy({
                by: ['userId'],
                where: { userId: { in: userHandles } },
                _count: { _all: true },
            }),
            prisma.chatSession.groupBy({
                by: ['userId'],
                where: { userId: { in: userHandles } },
                _count: { _all: true },
            }),
            prisma.message.groupBy({
                by: ['userId'],
                where: { userId: { in: userHandles } },
                _max: { timestamp: true },
            }),
        ]
    );
    const messageCount = new Map(
        messageGroups.map((group) => [group.userId, group._count._all])
    );
    const sessionCount = new Map(
        sessionGroups.map((group) => [group.userId, group._count._all])
    );
    const lastMessage = new Map(
        lastMessageGroups.map((group) => [group.userId, group._max.timestamp])
    );
    return users.map((user) => ({
        ...user,
        messageCount: messageCount.get(user.userId) ?? 0,
        sessionCount: sessionCount.get(user.userId) ?? 0,
        lastMessageAt: lastMessage.get(user.userId) ?? null,
    }));
}

export async function listDailyQuestions({
    callerScope,
    auditContext,
    userId,
    from,
    to,
    page,
    pageSize,
}) {
    requireCallerScope(callerScope);
    const user = await findScopedUser(userId, callerScope);
    if (!user) {
        await auditIfRequested(auditContext, {
            action: AUDIT_ACTIONS.READ_DAILY_QUESTIONS,
            resource: 'daily-questions',
            subjectIds: [userId],
            outcome: 'REFUSED',
        });
        return null;
    }

    const where = { userId: user.id };
    if (from || to) {
        where.entryDate = {
            ...(from && { gte: from }),
            ...(to && { lte: to }),
        };
    }

    const [total, records] = await Promise.all([
        prisma.dailyQuestion.count({ where }),
        prisma.dailyQuestion.findMany({
            where,
            orderBy: { entryDate: 'desc' },
            ...(page && pageSize
                ? {
                      skip: (page - 1) * pageSize,
                      take: pageSize,
                  }
                : {}),
            select: {
                id: true,
                entryDate: true,
                physical: true,
                mental: true,
                emotion: true,
                sleep: true,
                diet: true,
            },
        }),
    ]);

    await auditIfRequested(auditContext, {
        action: AUDIT_ACTIONS.READ_DAILY_QUESTIONS,
        resource: 'daily-questions',
        subjectIds: [user.userId],
        outcome: 'SERVED',
    });
    return {
        canonicalUserId: user.userId,
        user: deidentifyUser(user, callerScope),
        records,
        total,
    };
}

export async function listScaleSessions({
    callerScope,
    auditContext,
    userId,
    scaleCode,
    from,
    to,
    includeAnswers,
}) {
    requireCallerScope(callerScope);
    const user = await findScopedUser(userId, callerScope);
    if (!user) {
        await auditIfRequested(auditContext, {
            action: AUDIT_ACTIONS.READ_SCALE_SESSIONS,
            resource: 'scale-sessions',
            subjectIds: [userId],
            outcome: 'REFUSED',
        });
        return null;
    }

    const scale = scaleCode
        ? await prisma.scale.findUnique({
              where: { code: scaleCode },
              select: { id: true },
          })
        : null;
    if (scaleCode && !scale) {
        await auditIfRequested(auditContext, {
            action: AUDIT_ACTIONS.READ_SCALE_SESSIONS,
            resource: 'scale-sessions',
            subjectIds: [user.userId],
            outcome: 'REFUSED',
        });
        return {
            canonicalUserId: user.userId,
            user: deidentifyUser(user, callerScope),
            unknownScale: true,
        };
    }

    const sessions = await prisma.scaleSession.findMany({
        where: {
            userId: user.id,
            ...(scale && { scaleId: scale.id }),
            ...((from || to) && {
                createdAt: {
                    ...(from && { gte: from }),
                    ...(to && { lte: to }),
                },
            }),
        },
        orderBy: { createdAt: 'desc' },
        select: {
            id: true,
            totalScore: true,
            createdAt: true,
            scale: { select: { code: true, name: true } },
            ...(includeAnswers && {
                answers: {
                    orderBy: { question: { order: 'asc' } },
                    select: {
                        value: true,
                        question: {
                            select: {
                                order: true,
                                text: true,
                                isReverse: true,
                            },
                        },
                    },
                },
            }),
        },
    });

    await auditIfRequested(auditContext, {
        action: AUDIT_ACTIONS.READ_SCALE_SESSIONS,
        resource: 'scale-sessions',
        subjectIds: [user.userId],
        outcome: 'SERVED',
    });

    return {
        canonicalUserId: user.userId,
        user: deidentifyUser(user, callerScope),
        records: sessions.map(({ scale, answers, ...session }) => {
            const record = {
                ...session,
                scaleCode: scale.code,
                scaleName: scale.name,
            };
            if (includeAnswers) {
                record.answers = (answers || []).map(({ value, question }) => ({
                    ...question,
                    value,
                }));
            }
            return record;
        }),
    };
}

export async function listScales({ callerScope } = {}) {
    requireCallerScope(callerScope);
    const scales = await prisma.scale.findMany({
        orderBy: { code: 'asc' },
        select: {
            code: true,
            name: true,
            description: true,
            isActive: true,
            _count: { select: { questions: true } },
        },
    });

    return scales.map(({ _count, ...scale }) => ({
        ...scale,
        questionCount: _count.questions,
    }));
}

export async function listDiaries({
    callerScope,
    auditContext,
    userId,
    from,
    to,
    page,
    pageSize,
}) {
    requireCallerScope(callerScope);
    const user = await findScopedUser(userId, callerScope);
    if (!user) {
        await auditIfRequested(auditContext, {
            action: AUDIT_ACTIONS.READ_DIARIES,
            resource: 'diaries',
            subjectIds: [userId],
            outcome: 'REFUSED',
        });
        return null;
    }
    const where = {
        userId: user.id,
        ...((from || to) && {
            entryDate: { ...(from && { gte: from }), ...(to && { lte: to }) },
        }),
    };
    const [total, records] = await Promise.all([
        prisma.diaryEntry.count({ where }),
        prisma.diaryEntry.findMany({
            where,
            orderBy: [{ entryDate: 'desc' }, { id: 'desc' }],
            skip: (page - 1) * pageSize,
            take: pageSize,
            select: { id: true, content: true, mood: true, entryDate: true },
        }),
    ]);
    // Audit access, never diary text. Entity redaction will be a separate content transform.
    await auditIfRequested(auditContext, {
        action: AUDIT_ACTIONS.READ_DIARIES,
        resource: 'diaries',
        subjectIds: [user.userId],
        outcome: 'SERVED',
    });
    return {
        user: deidentifyUser(user, callerScope),
        records,
        total,
        contentRedaction: 'none',
    };
}

export async function listSessionsForExport({ callerScope, sessionIds }) {
    requireDeveloperScope(callerScope);
    return prisma.chatSession.findMany({
        where: { sessionId: { in: sessionIds } },
        select: {
            id: true,
            sessionId: true,
            userId: true,
            title: true,
            chatbotType: true,
            provider: true,
            createdAt: true,
            messages: {
                orderBy: [{ timestamp: 'asc' }, { id: 'asc' }],
                select: {
                    id: true,
                    messageType: true,
                    content: true,
                    timestamp: true,
                },
            },
        },
    });
}
