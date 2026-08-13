import prisma from '../config/database.js';
import dayjs from 'dayjs';

/*
Responsible for updating and retrieving mental health metrics for users
*/

// WAITING TO BE DEPRECATED
// MentalHealthMetric overlaps with DailyQuestion (submitDailyQuestions), which is the
// active path: it stores a proper User FK, enforces @@unique([userId, entryDate]), is
// declared as a User relation, and is what GET /trends reads. MentalHealthMetric stores
// userId as a bare string with no relation and allows unlimited duplicate rows per day.
// Do not build new features on this model — extend DailyQuestion / ScaleSession instead.
export const updateMentalHealthMetric = async (req, res) => {
    try {
        const { userId, physical, mood, sleep, energy, appetite } = req.body;

        // Validate request data
        const user = await prisma.user.findUnique({ where: { userId } });
        if (!user) {
            return res.status(400).json({
                message: 'User not found. Please provide a valid userId.',
            });
        }

        // Create new user mental health metric data
        const metric = await prisma.mentalHealthMetric.create({
            data: {
                userId: userId,
                physical: {
                    description: physical.description,
                    value: physical.value,
                },
                mood: {
                    description: mood.description,
                    value: mood.value,
                },
                sleep: {
                    description: sleep.description,
                    value: sleep.value,
                },
                energy: {
                    description: energy.description,
                    value: energy.value,
                },
                appetite: {
                    description: appetite.description,
                    value: appetite.value,
                },
                entryDate: new Date(),
            },
        });

        res.status(201).json({
            message: 'User mental health metric update successfully',
            user: {
                id: userId,
            },
        });
    } catch (error) {
        res.status(400).json({ message: error.message });
    }
};

// WAITING TO BE DEPRECATED — see the note on updateMentalHealthMetric above.
export const getMentalHealthMetric = async (req, res) => {
    try {
        // Support two ways to get userId:
        // 1. From request body (POST/PUT requests)
        // 2. From URL parameters (GET requests)
        let userId;

        if (req.method === 'GET') {
            // Get userId from URL parameters
            userId = req.query.userId || req.params.userId;
        } else {
            // Get userId from request body
            userId = req.body.userId;
        }

        // Validate request data
        const user = await prisma.user.findUnique({ where: { userId } });
        if (!user) {
            return res.status(400).json({
                message: 'User not found. Please provide a valid userId.',
            });
        }

        const metrics = await prisma.mentalHealthMetric.findFirst({
            where: { userId: userId },
            orderBy: { entryDate: 'desc' },
        });

        if (!metrics) {
            return res
                .status(404)
                .json({ message: 'No metrics found for this user' });
        }

        res.status(200).json({
            message: 'User mental health metrics retrieved successfully',
            metrics,
        });
    } catch (error) {
        res.status(400).json({ message: error.message });
    }
};

// Record daily five answers
export const submitDailyQuestions = async (req, res) => {
    try {
        const {
            userId,
            physical,
            mental,
            emotion,
            sleep,
            diet,
            entryDate,
        } = req.body;
        console.log(
            userId,
            physical,
            mental,
            emotion,
            sleep,
            diet,
            entryDate,
        )
        // Validate user
        const user = await prisma.user.findUnique({ where: { userId } });
        if (!user) {
            return res
                .status(400)
                .json({ message: 'User not found. Please provide a valid userId.' });
        }

        // Normalize entry date (default: today, date only)
        const normalizedDate = entryDate
            ? dayjs(entryDate).startOf('day').toDate()
            : dayjs().startOf('day').toDate();

        if (
            physical == null ||
            mental == null ||
            emotion == null ||
            sleep == null ||
            diet == null
        ) {
            return res.status(400).json({
                message:
                    'Missing daily questions. Please provide physical, mental, emotion, sleep, and diet.',
            });
        }

        const record = await prisma.dailyQuestion.create({
            data: {
                userId: user.id,
                entryDate: normalizedDate,
                physical,
                mental,
                emotion,
                sleep,
                diet,
            },
        });

        res.status(201).json({
            message: 'Daily questions recorded successfully',
            record: {
                id: record.id,
                userId: user.userId,
                entryDate: record.entryDate,
            },
        });
    } catch (error) {
        res.status(400).json({ message: error.message });
    }
};

export const getDailyQuestions = async (req, res) => {
    try {
        let userId;

        if (req.method === 'GET') {
            userId = req.query.userId || req.params.userId;
        } else {
            userId = req.body.userId;
        }

        const user = await prisma.user.findUnique({ where: { userId } });
        if (!user) {
            return res
                .status(400)
                .json({ message: 'User not found. Please provide a valid userId.' });
        }

        const dailyQuestions = await prisma.dailyQuestion.findMany({
            where: { userId: user.id },
            orderBy: { entryDate: 'desc' },
        });

        res.status(200).json({
            message: 'Daily questions retrieved successfully',
            dailyQuestions,
        });
    } catch (error) {
        res.status(400).json({ message: error.message });
    }
};

export const getScaleQuestions = async (req, res) => {
    try {
        const scaleCode = req.params.code || req.query.code;
        if (!scaleCode) {
            return res
                .status(400)
                .json({ message: 'Missing scale code.' });
        }

        const scale = await prisma.scale.findUnique({
            where: { code: scaleCode },
            include: {
                questions: {
                    orderBy: { order: 'asc' },
                    select: {
                        id: true,
                        order: true,
                        text: true,
                        isReverse: true,
                    },
                },
            },
        });

        if (!scale) {
            return res.status(404).json({ message: 'Scale not found.' });
        }

        res.status(200).json({
            message: 'Scale questions retrieved successfully',
            scale: {
                id: scale.id,
                code: scale.code,
                name: scale.name,
                description: scale.description,
                questions: scale.questions,
            },
        });
    } catch (error) {
        res.status(400).json({ message: error.message });
    }
};

export const submitScaleAnswers = async (req, res) => {
    try {
        console.log('submitScaleAnswers body:', req.body);
        const { userId, answers } = req.body;
        const scaleCode = req.params.code || req.body.scaleCode;

        if (!userId || !scaleCode) {
            return res.status(400).json({
                message: 'Missing userId or scale code.',
                details: {
                    userId: Boolean(userId),
                    scaleCode: Boolean(scaleCode),
                },
            });
        }

        if (!Array.isArray(answers) || answers.length === 0) {
            return res.status(400).json({
                message: 'Missing answers.',
                details: {
                    answersType: Array.isArray(answers) ? 'array' : typeof answers,
                    answersLength: Array.isArray(answers) ? answers.length : 0,
                },
            });
        }

        const user = await prisma.user.findUnique({ where: { userId } });
        if (!user) {
            return res
                .status(400)
                .json({ message: 'User not found. Please provide a valid userId.' });
        }

        const scale = await prisma.scale.findUnique({
            where: { code: scaleCode },
            include: {
                questions: {
                    orderBy: { order: 'asc' },
                    select: { id: true, isReverse: true },
                },
            },
        });

        if (!scale) {
            return res.status(404).json({ message: 'Scale not found.' });
        }

        const questionIdSet = new Set(scale.questions.map((q) => q.id));
        const answerMap = new Map();
        const unknownQuestionIds = [];

        for (const answer of answers) {
            if (!answer || !answer.questionId) {
                continue;
            }
            if (!questionIdSet.has(answer.questionId)) {
                unknownQuestionIds.push(answer.questionId);
                continue;
            }
            answerMap.set(answer.questionId, answer.value);
        }

        if (unknownQuestionIds.length > 0) {
            return res.status(400).json({
                message: 'Unknown questionId provided.',
                details: { unknownQuestionIds },
            });
        }

        let totalScore = 0;
        const answerRows = [];

        for (const question of scale.questions) {
            const value = answerMap.get(question.id);
            if (value == null) {
                return res.status(400).json({
                    message: 'Missing answer for one or more questions.',
                    details: {
                        missingQuestionId: question.id,
                    },
                });
            }
            if (!Number.isInteger(value)) {
                return res.status(400).json({
                    message: 'Answer value must be an integer.',
                    details: {
                        questionId: question.id,
                        value,
                    },
                });
            }

            const scoredValue = question.isReverse ? 6 - value : value;
            totalScore += scoredValue;

            answerRows.push({
                questionId: question.id,
                value,
            });
        }

        const session = await prisma.$transaction(async (tx) => {
            const createdSession = await tx.scaleSession.create({
                data: {
                    userId: user.id,
                    scaleId: scale.id,
                    totalScore,
                },
            });

            await tx.scaleAnswer.createMany({
                data: answerRows.map((answer) => ({
                    sessionId: createdSession.id,
                    questionId: answer.questionId,
                    value: answer.value,
                })),
            });

            return createdSession;
        });

        res.status(201).json({
            message: 'Scale answers submitted successfully',
            session: {
                id: session.id,
                userId: user.userId,
                scaleCode: scale.code,
                totalScore,
                createdAt: session.createdAt,
            },
        });
    } catch (error) {
        res.status(400).json({ message: error.message });
    }
};

export const getUserScaleSessions = async (req, res) => {
    try {
        let userId;

        if (req.method === 'GET') {
            userId = req.query.userId || req.params.userId;
        } else {
            userId = req.body.userId;
        }

        if (!userId) {
            return res.status(400).json({ message: 'Missing userId.' });
        }

        const user = await prisma.user.findUnique({ where: { userId } });
        if (!user) {
            return res
                .status(400)
                .json({ message: 'User not found. Please provide a valid userId.' });
        }

        const scales = await prisma.scale.findMany({
            orderBy: { code: 'asc' },
            include: {
                sessions: {
                    where: { userId: user.id },
                    orderBy: { createdAt: 'desc' },
                    take: 5,
                    select: {
                        id: true,
                        totalScore: true,
                        createdAt: true,
                    },
                },
            },
        });

        res.status(200).json({
            message: 'User scale sessions retrieved successfully',
            scales: scales.map((scale) => ({
                id: scale.id,
                code: scale.code,
                name: scale.name,
                description: scale.description,
                sessions: scale.sessions,
            })),
        });
    } catch (error) {
        res.status(400).json({ message: error.message });
    }
};

// GET /api/main/trends - Retrieve historical metrics for chart rendering
export const getTrends = async (req, res) => {
    try {
        let userId;

        if (req.method === 'GET') {
            userId = req.query.userId || req.params.userId;
        } else {
            userId = req.body.userId;
        }

        if (!userId) {
            return res.status(400).json({ message: 'Missing userId.' });
        }

        const user = await prisma.user.findUnique({ where: { userId } });
        if (!user) {
            return res
                .status(400)
                .json({ message: 'User not found. Please provide a valid userId.' });
        }

        const { period = 'week', startDate, endDate } = req.query;

        let dateFrom;
        let dateTo = dayjs().endOf('day').toDate();

        // Determine date range based on period
        if (startDate && endDate) {
            dateFrom = dayjs(startDate).startOf('day').toDate();
            dateTo = dayjs(endDate).endOf('day').toDate();
        } else {
            switch (period.toLowerCase()) {
                case 'week':
                    dateFrom = dayjs().subtract(7, 'day').startOf('day').toDate();
                    break;
                case 'month':
                    dateFrom = dayjs().subtract(30, 'day').startOf('day').toDate();
                    break;
                case 'year':
                    dateFrom = dayjs().subtract(365, 'day').startOf('day').toDate();
                    break;
                default:
                    dateFrom = dayjs().subtract(7, 'day').startOf('day').toDate();
            }
        }

        // Fetch metrics within date range
        const metrics = await prisma.dailyQuestion.findMany({
            where: {
                userId: user.id,
                entryDate: {
                    gte: dateFrom,
                    lte: dateTo,
                },
            },
            orderBy: { entryDate: 'asc' },
            select: {
                id: true,
                entryDate: true,
                physical: true,
                mental: true,
                emotion: true,
                sleep: true,
                diet: true,
            },
        });

        // Calculate statistics
        const stats = {
            total: metrics.length,
            averages: {
                physical: 0,
                mental: 0,
                emotion: 0,
                sleep: 0,
                diet: 0,
            },
        };

        if (metrics.length > 0) {
            const sums = metrics.reduce(
                (acc, metric) => ({
                    physical: acc.physical + metric.physical,
                    mental: acc.mental + metric.mental,
                    emotion: acc.emotion + metric.emotion,
                    sleep: acc.sleep + metric.sleep,
                    diet: acc.diet + metric.diet,
                }),
                { physical: 0, mental: 0, emotion: 0, sleep: 0, diet: 0 }
            );

            stats.averages = {
                physical: Math.round((sums.physical / metrics.length) * 10) / 10,
                mental: Math.round((sums.mental / metrics.length) * 10) / 10,
                emotion: Math.round((sums.emotion / metrics.length) * 10) / 10,
                sleep: Math.round((sums.sleep / metrics.length) * 10) / 10,
                diet: Math.round((sums.diet / metrics.length) * 10) / 10,
            };
        }

        res.status(200).json({
            message: 'Trends retrieved successfully',
            period,
            dateRange: {
                from: dateFrom,
                to: dateTo,
            },
            statistics: stats,
            data: metrics,
        });
    } catch (error) {
        res.status(400).json({ message: error.message });
    }
};

export default {
    updateMentalHealthMetric,
    getMentalHealthMetric,
    submitDailyQuestions,
    getDailyQuestions,
    getScaleQuestions,
    submitScaleAnswers,
    getUserScaleSessions,
    getTrends,
};
