import prisma from '../config/database.js';

const USER_SELECT = {
    id: true,
    userId: true,
    name: true,
    email: true,
};

export async function listDailyQuestions({ userId, from, to, page, pageSize }) {
    const user = await prisma.user.findUnique({
        where: { userId },
        select: USER_SELECT,
    });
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

    return { user, records, total };
}

export async function listScaleSessions({
    userId,
    scaleCode,
    from,
    to,
    includeAnswers,
}) {
    const user = await prisma.user.findUnique({
        where: { userId },
        select: USER_SELECT,
    });
    if (!user) return null;

    const scale = scaleCode
        ? await prisma.scale.findUnique({
              where: { code: scaleCode },
              select: { id: true },
          })
        : null;
    if (scaleCode && !scale) return { user, unknownScale: true };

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
        user,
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

export async function listScales() {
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

export async function listSessionsForExport({ sessionIds }) {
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
