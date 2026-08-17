import prisma from '../config/database.js';
import {
    isPractitionerScope,
    requireCallerScope,
    requireDeveloperScope,
} from './callerScope.js';
import { deidentifyUser } from './deidentify.js';

const USER_SELECT = {
    id: true,
    userId: true,
    name: true,
    email: true,
    organizationId: true,
};

const findScopedUser = async (userId, callerScope) =>
    isPractitionerScope(callerScope)
        ? prisma.user.findFirst({
              where: { userId, organizationId: callerScope.organizationId },
              select: USER_SELECT,
          })
        : prisma.user.findUnique({ where: { userId }, select: USER_SELECT });

export async function listUsers({ callerScope } = {}) {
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
    userId,
    from,
    to,
    page,
    pageSize,
}) {
    requireCallerScope(callerScope);
    const user = await findScopedUser(userId, callerScope);
    if (!user) return null;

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

    return { user: deidentifyUser(user, callerScope), records, total };
}

export async function listScaleSessions({
    callerScope,
    userId,
    scaleCode,
    from,
    to,
    includeAnswers,
}) {
    requireCallerScope(callerScope);
    const user = await findScopedUser(userId, callerScope);
    if (!user) return null;

    const scale = scaleCode
        ? await prisma.scale.findUnique({
              where: { code: scaleCode },
              select: { id: true },
          })
        : null;
    if (scaleCode && !scale) {
        return { user: deidentifyUser(user, callerScope), unknownScale: true };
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

    return {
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
