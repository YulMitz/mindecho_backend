import ExcelJS from 'exceljs';
import { ZipArchive } from 'archiver';
import {
    listDailyQuestions,
    listScaleSessions,
    listSessionsForExport,
} from './adminMetricsService.js';
import {
    isPractitionerScope,
    requireCallerScope,
    requireDeveloperScope,
} from './callerScope.js';
import { AUDIT_ACTIONS, recordAudit } from './auditService.js';

export const MAX_USERS_PER_WORKBOOK = 25;
export const MAX_SESSIONS_PER_ARCHIVE = 50;

const TAIPEI_OFFSET_MS = 8 * 60 * 60 * 1000;
const EXCEL_DATE_FORMAT = 'yyyy-mm-dd hh:mm:ss';

export class UnknownUserIdsError extends Error {
    constructor(userIds, { concealIds = false } = {}) {
        super(
            concealIds
                ? 'One or more users were not found'
                : `Unknown userIds: ${userIds.join(', ')}`
        );
        this.name = 'UnknownUserIdsError';
        if (!concealIds) this.userIds = userIds;
    }
}

export class InvalidSessionOwnershipError extends Error {
    constructor(userId, sessionIds) {
        super(`sessionIds not owned by ${userId}: ${sessionIds.join(', ')}`);
        this.name = 'InvalidSessionOwnershipError';
        this.sessionIds = sessionIds;
    }
}

function taipeiExcelDate(value) {
    return new Date(new Date(value).getTime() + TAIPEI_OFFSET_MS);
}

function taipeiDateTime(value) {
    return taipeiExcelDate(value).toISOString().slice(0, 19).replace('T', ' ');
}

function taipeiDate(value) {
    return taipeiDateTime(value).slice(0, 10);
}

function safeFilenamePart(value) {
    return String(value).replace(/[^a-zA-Z0-9._-]/g, '_');
}

function formatAnswers(answers = []) {
    return answers
        .map(
            ({ order, text, isReverse, value }) =>
                `${order}. ${text}: ${value}${isReverse ? ' (reverse scored)' : ''}`
        )
        .join('\n');
}

function configureWorksheet(worksheet, columns) {
    worksheet.columns = columns;
    worksheet.views = [{ state: 'frozen', ySplit: 1 }];
    worksheet.getRow(1).font = { bold: true };
    worksheet.getColumn(1).numFmt = EXCEL_DATE_FORMAT;
}

export async function buildMetricsWorkbook({
    callerScope,
    auditContext,
    userIds,
    from,
    to,
    includeUserId,
}) {
    requireCallerScope(callerScope);
    const practitioner = isPractitionerScope(callerScope);
    const data = [];
    const unknownUserIds = [];
    const auditSubjectIds = [];

    for (const userId of userIds) {
        const daily = await listDailyQuestions({
            callerScope,
            userId,
            from,
            to,
        });
        if (!daily) {
            unknownUserIds.push(userId);
            auditSubjectIds.push(userId);
            continue;
        }

        const questionnaires = await listScaleSessions({
            callerScope,
            userId,
            from,
            to,
            includeAnswers: true,
        });
        if (!questionnaires) {
            unknownUserIds.push(userId);
            auditSubjectIds.push(daily.canonicalUserId);
            continue;
        }

        auditSubjectIds.push(daily.canonicalUserId);
        data.push({
            subjectIdentifier: daily.user.pseudonym || userId,
            dailyRecords: daily.records,
            questionnaireRecords: questionnaires.records,
        });
    }

    if (unknownUserIds.length) {
        if (auditContext) {
            await recordAudit({
                auditContext,
                action: AUDIT_ACTIONS.EXPORT_METRICS,
                resource: 'metrics-export',
                subjectIds: auditSubjectIds,
                exportFormat: 'xlsx',
                outcome: 'REFUSED',
            });
        }
        throw new UnknownUserIdsError(unknownUserIds, {
            concealIds: practitioner,
        });
    }

    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'PsychEcho 心響 Backoffice';
    workbook.created = new Date();

    const dailySheet = workbook.addWorksheet('Daily Self-Reports');
    configureWorksheet(dailySheet, [
        { header: 'Timestamp (Asia/Taipei)', key: 'timestamp', width: 24 },
        ...(includeUserId || practitioner
            ? [
                  {
                      header: practitioner ? 'Pseudonym' : 'User ID',
                      key: 'subjectIdentifier',
                      width: 24,
                  },
              ]
            : []),
        { header: 'Physical', key: 'physical', width: 12 },
        { header: 'Mental', key: 'mental', width: 12 },
        { header: 'Emotion', key: 'emotion', width: 12 },
        { header: 'Sleep', key: 'sleep', width: 12 },
        { header: 'Diet', key: 'diet', width: 12 },
    ]);

    const questionnaireSheet = workbook.addWorksheet('Questionnaires');
    configureWorksheet(questionnaireSheet, [
        { header: 'Timestamp (Asia/Taipei)', key: 'timestamp', width: 24 },
        ...(includeUserId || practitioner
            ? [
                  {
                      header: practitioner ? 'Pseudonym' : 'User ID',
                      key: 'subjectIdentifier',
                      width: 24,
                  },
              ]
            : []),
        { header: 'Instrument Code', key: 'scaleCode', width: 20 },
        { header: 'Instrument Name', key: 'scaleName', width: 28 },
        { header: 'Total Score', key: 'totalScore', width: 14 },
        { header: 'Answers', key: 'answers', width: 72 },
    ]);

    const dailyRows = data
        .flatMap(({ subjectIdentifier, dailyRecords }) =>
            dailyRecords.map((record) => ({ subjectIdentifier, record }))
        )
        .sort((left, right) => left.record.entryDate - right.record.entryDate);
    for (const { subjectIdentifier, record } of dailyRows) {
        dailySheet.addRow({
            timestamp: taipeiExcelDate(record.entryDate),
            ...((includeUserId || practitioner) && { subjectIdentifier }),
            physical: record.physical,
            mental: record.mental,
            emotion: record.emotion,
            sleep: record.sleep,
            diet: record.diet,
        });
    }

    const questionnaireRows = data
        .flatMap(({ subjectIdentifier, questionnaireRecords }) =>
            questionnaireRecords.map((record) => ({
                subjectIdentifier,
                record,
            }))
        )
        .sort((left, right) => left.record.createdAt - right.record.createdAt);
    for (const { subjectIdentifier, record } of questionnaireRows) {
        questionnaireSheet.addRow({
            timestamp: taipeiExcelDate(record.createdAt),
            ...((includeUserId || practitioner) && { subjectIdentifier }),
            scaleCode: record.scaleCode,
            scaleName: record.scaleName,
            totalScore: record.totalScore,
            answers: formatAnswers(record.answers),
        });
    }

    questionnaireSheet.getColumn('answers').alignment = {
        vertical: 'top',
        wrapText: true,
    };

    if (auditContext) {
        await recordAudit({
            auditContext,
            action: AUDIT_ACTIONS.EXPORT_METRICS,
            resource: 'metrics-export',
            subjectIds: auditSubjectIds,
            exportFormat: 'xlsx',
            outcome: 'SERVED',
        });
    }
    return workbook;
}

export async function loadSessionForExport({
    callerScope,
    auditContext,
    sessionId,
}) {
    requireDeveloperScope(callerScope);
    const sessions = await listSessionsForExport({
        callerScope,
        sessionIds: [sessionId],
    });
    const session = sessions[0] || null;
    if (auditContext) {
        await recordAudit({
            auditContext,
            action: AUDIT_ACTIONS.EXPORT_SESSION,
            resource: 'session-transcript',
            subjectIds: session ? [session.userId] : [sessionId],
            exportFormat: 'txt',
            outcome: session ? 'SERVED' : 'REFUSED',
        });
    }
    return session;
}

export function sessionTranscriptFilename(session) {
    return `${taipeiDate(session.createdAt)}_${safeFilenamePart(session.sessionId)}.txt`;
}

export function buildSessionTranscript(session) {
    const messages = [...session.messages].sort((left, right) => {
        const byTime = new Date(left.timestamp) - new Date(right.timestamp);
        return byTime || left.id.localeCompare(right.id);
    });
    const header = [
        'PsychEcho 心響 Chat Session Transcript',
        `Session ID: ${session.sessionId}`,
        `Title: ${session.title || 'Untitled'}`,
        `User ID: ${session.userId}`,
        `Chatbot Type: ${session.chatbotType}`,
        `Provider: ${session.provider}`,
        `Created At (Asia/Taipei): ${taipeiDateTime(session.createdAt)}`,
        `Message Count: ${messages.length}`,
    ];
    const messageBlocks = messages.map(
        (message) =>
            `[${taipeiDateTime(message.timestamp)}] ${message.messageType}\n${message.content}`
    );

    return `${[...header, '', ...messageBlocks].join('\n\n')}\n`;
}

export async function buildSessionsArchive({
    callerScope,
    auditContext,
    userId,
    sessionIds,
}) {
    requireDeveloperScope(callerScope);
    const sessions = await listSessionsForExport({ callerScope, sessionIds });
    const byId = new Map(
        sessions.map((session) => [session.sessionId, session])
    );
    const invalidSessionIds = sessionIds.filter(
        (sessionId) => byId.get(sessionId)?.userId !== userId
    );
    if (invalidSessionIds.length) {
        if (auditContext) {
            await recordAudit({
                auditContext,
                action: AUDIT_ACTIONS.EXPORT_SESSIONS,
                resource: 'session-archive',
                subjectIds: [userId],
                exportFormat: 'zip',
                outcome: 'REFUSED',
            });
        }
        throw new InvalidSessionOwnershipError(userId, invalidSessionIds);
    }

    if (auditContext) {
        await recordAudit({
            auditContext,
            action: AUDIT_ACTIONS.EXPORT_SESSIONS,
            resource: 'session-archive',
            subjectIds: [userId],
            exportFormat: 'zip',
            outcome: 'SERVED',
        });
    }

    const archive = new ZipArchive({ zlib: { level: 9 } });
    for (const sessionId of sessionIds) {
        const session = byId.get(sessionId);
        archive.append(buildSessionTranscript(session), {
            name: sessionTranscriptFilename(session),
        });
    }
    return archive;
}
