import {
    createSession,
    listSessions,
    deleteSession,
    getMessages,
    sendMessage,
    normalizeProvider,
    isValidChatbotType,
} from '../services/chatService.js';
import {
    chatMessagesSubmittedTotal,
    chatMessagesCompletedTotal,
    chatE2eLatencySeconds,
} from '../middleware/metrics.js';

/**
 * Map a thrown error to exactly one terminal outcome from the closed set.
 * Only outcomes reachable in this instrumentation slice are produced here;
 * timeout/overloaded/duplicate/client_disconnected become reachable when
 * sections 4–5 land and are added at those call sites.
 */
export const outcomeForError = (error) => {
    const status = error?.status || error?.statusCode;
    if (status === 504) return 'timeout';
    if (status === 503) return 'overloaded';
    // Only a *typed* provider error is a provider_error outcome. A bare 5xx
    // (a DB failure, a programming bug, any un-typed internal fault) must NOT
    // be attributed to the provider — that pollutes provider_error and breaks
    // the closed-outcome semantics. Untyped 5xx → internal_error.
    if (error?.code === 'LLM_PROVIDER_ERROR') {
        return 'provider_error';
    }
    return 'internal_error';
};

/*
    Create a new chat session.
    Body: { chatbotType, title?, provider? }
    chatbotType: 'MBT' | 'CBT' | 'MBCT' | 'DBT' | 'INITIAL'
    INITIAL is used when a user opens the chat interface for the first time (初談).
*/
export const createChatSession = async (req, res) => {
    try {
        const { chatbotType, title, provider } = req.body;
        const userId = req.user?.userId;

        if (!userId) {
            return res.status(400).json({ message: 'Missing userId.' });
        }

        if (!isValidChatbotType(chatbotType)) {
            return res.status(400).json({ message: 'Invalid chatbotType. Use MBT, CBT, MBCT, DBT, or INITIAL.' });
        }

        const llmProvider = normalizeProvider(provider);
        if (!llmProvider) {
            return res.status(400).json({ message: 'Invalid provider. Use "gemini" or "anthropic".' });
        }

        const session = await createSession(userId, chatbotType, title, llmProvider);

        res.status(201).json({
            session: {
                id: session.id,
                title: session.title,
                chatbotType: session.chatbotType,
                provider: session.provider.toLowerCase(),
                createdAt: session.createdAt,
            },
        });
    } catch (error) {
        console.error('createChatSession error:', error);
        res.status(400).json({ message: error.message });
    }
};

/*
    List active sessions for the authenticated user.
*/
export const listChatSessions = async (req, res) => {
    try {
        const userId = req.user?.userId;
        if (!userId) {
            return res.status(400).json({ message: 'Missing userId.' });
        }

        const limit = Number(req.query.limit) || 20;
        const offset = Number(req.query.offset) || 0;

        const sessions = await listSessions(userId, limit, offset);

        res.status(200).json({
            sessions: sessions.map((session) => ({
                id: session.id,
                title: session.title,
                chatbotType: session.chatbotType,
                provider: session.provider.toLowerCase(),
                createdAt: session.createdAt,
            })),
        });
    } catch (error) {
        res.status(400).json({ message: error.message });
    }
};

/*
    Send a message to a session and receive an AI reply.
    Body: { message }
*/
export const sendSessionMessage = async (req, res, next) => {
    const { message } = req.body;
    const userId = req.user?.userId;

    if (!userId) {
        return res.status(400).json({ message: 'Missing userId.' });
    }

    if (!message) {
        return res.status(400).json({ message: 'Missing message.' });
    }

    // Submission is now "accepted" (validation passed). Count exactly once
    // here and guarantee exactly one completed increment on every exit path
    // below (spec: "Submitted and completed counts reconcile"). The
    // `idempotent` label is "false" until section 5 introduces clientMessageId.
    const idempotent = req.body?.clientMessageId ? 'true' : 'false';
    chatMessagesSubmittedTotal.inc({ idempotent });
    const endLatencyTimer = chatE2eLatencySeconds.startTimer();
    let outcome = 'internal_error';

    try {
        const result = await sendMessage(req.params.id, userId, message, req.requestId);

        if (!result) {
            // Session not found: the submission is accounted, but no pipeline
            // work happened. Treat as internal_error for reconciliation (a
            // 404 is not a provider/timeout/overload condition).
            outcome = 'internal_error';
            chatMessagesCompletedTotal.inc({ outcome });
            endLatencyTimer();
            return res.status(404).json({ message: 'Session not found.' });
        }

        const responseBody = {
            reply: result.response.text,
            messageId: result.storedMessage?.id || null,
            timestamp: result.storedMessage?.timestamp || new Date().toISOString(),
        };

        if (result.initialMeta) {
            responseBody.initialMode = result.initialMeta;
        }

        outcome = 'delivered';
        chatMessagesCompletedTotal.inc({ outcome });
        endLatencyTimer();
        return res.status(200).json(responseBody);
    } catch (error) {
        console.error('sendSessionMessage error:', error);

        outcome = outcomeForError(error);
        chatMessagesCompletedTotal.inc({ outcome });
        endLatencyTimer();

        // Typed inference/provider failures (status >= 500): forward to the
        // centralized Express error handler so it can dispatch a Discord
        // alert with the structured provider context. Returning 400 here
        // would silently bypass that path.
        const status = error?.status || error?.statusCode;
        if (error?.code === 'LLM_PROVIDER_ERROR' || (typeof status === 'number' && status >= 500)) {
            return next ? next(error) : res.status(502).json({
                message: error?.safeMessage || 'The AI provider is temporarily unavailable. Please try again shortly.',
            });
        }

        // Preserve existing 4xx behavior for validation/not-found errors and
        // the explicit 429 rate-limit signal from upstream services.
        const statusCode = status === 429 ? 429 : 400;
        return res.status(statusCode).json({ message: error.message });
    }
};

/*
    Get paginated message history for a session.
    Query: ?limit&before
*/
export const getSessionMessages = async (req, res) => {
    try {
        const userId = req.user?.userId;
        if (!userId) {
            return res.status(400).json({ message: 'Missing userId.' });
        }

        const limit = Number(req.query.limit) || 50;
        const before = req.query.before;

        const messages = await getMessages(req.params.id, userId, limit, before);

        if (!messages) {
            return res.status(404).json({ message: 'Session not found.' });
        }

        res.status(200).json({
            messages: messages.map((message) => ({
                id: message.id,
                content: message.content,
                isFromUser: message.messageType === 'USER',
                chatbotType: message.chatbotType,
                timestamp: message.timestamp,
            })),
        });
    } catch (error) {
        res.status(400).json({ message: error.message });
    }
};

/*
    Soft-delete a session.
*/
export const deleteChatSession = async (req, res) => {
    try {
        const userId = req.user?.userId;
        if (!userId) {
            return res.status(400).json({ message: 'Missing userId.' });
        }

        const session = await deleteSession(req.params.id, userId);

        if (!session) {
            return res.status(404).json({ message: 'Session not found.' });
        }

        res.status(200).json({ message: 'Session deleted successfully.' });
    } catch (error) {
        res.status(400).json({ message: error.message });
    }
};

export default {
    createChatSession,
    listChatSessions,
    sendSessionMessage,
    getSessionMessages,
    deleteChatSession,
};
