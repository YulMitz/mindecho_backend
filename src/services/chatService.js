import prisma from '../config/database.js';
import { generateResponse, storeResponse, parseInitialModeMarker, INITIAL_MAX_ROUNDS, ClientDisconnectedError } from '../utils/llm.js';

const validChatbotTypes = ['MBT', 'CBT', 'MBCT', 'DBT', 'INITIAL'];
const validProviders = ['GEMINI', 'ANTHROPIC'];

export const normalizeProvider = (provider) => {
  if (!provider) return 'GEMINI';
  const upper = provider.toUpperCase();
  return validProviders.includes(upper) ? upper : null;
};

export const createSession = async (userId, chatbotType, title, provider) => {
  const resolvedTitle =
    chatbotType === 'INITIAL'
      ? (typeof title === 'string' && title.trim() ? title.trim() : '初談')
      : (typeof title === 'string' && title.trim() ? title.trim() : '新對話');

  const session = await prisma.chatSession.create({
    data: {
      userId,
      chatbotType,
      title: resolvedTitle,
      provider,
    },
  });

  return session;
};

export const listSessions = async (userId, limit, offset) => {
  return prisma.chatSession.findMany({
    where: { userId, isActive: true },
    orderBy: { updatedAt: 'desc' },
    take: limit,
    skip: offset,
  });
};

export const deleteSession = async (sessionId, userId) => {
  const session = await prisma.chatSession.findFirst({
    where: { id: sessionId, userId, isActive: true },
  });

  if (!session) return null;

  await prisma.chatSession.update({
    where: { id: session.id },
    data: { isActive: false },
  });

  return session;
};

export const getMessages = async (sessionId, userId, limit, before) => {
  const session = await prisma.chatSession.findFirst({
    where: { id: sessionId, userId },
  });

  if (!session) return null;

  const messages = await prisma.message.findMany({
    where: {
      sessionId: session.sessionId,
      ...(before ? { timestamp: { lt: new Date(before) } } : {}),
    },
    orderBy: { timestamp: 'desc' },
    take: limit,
  });

  return messages.reverse();
};

export const getSessionRoundCount = async (sessionId) => {
  return prisma.message.count({
    where: { sessionId, messageType: 'USER' },
  });
};

export const sendMessage = async (sessionId, userId, message, requestId = undefined, options = {}) => {
  const session = await prisma.chatSession.findFirst({
    where: { id: sessionId, userId, isActive: true },
  });

  if (!session) return null;

  const response = await generateResponse(
    session.sessionId,
    session.chatbotType,
    message,
    session.provider,
    requestId,
    // Thread the caller's client-disconnect signal into the inference call so a
    // downstream disconnect aborts the in-flight generation (section 4.4/4.5).
    { clientSignal: options.clientSignal || null }
  );

  // If the client disconnected while inference was running, generateResponse
  // throws ClientDisconnectedError above and we never reach storeResponse — no
  // MODEL reply is persisted for a request nobody is waiting on. As a
  // defense-in-depth guard against a disconnect that lands in the narrow window
  // AFTER inference resolved but BEFORE we persist, re-check the signal and bail
  // without writing the MODEL row.
  if (options.clientSignal && options.clientSignal.aborted) {
    throw new ClientDisconnectedError('Client disconnected before the reply was delivered.', {
      provider: session.provider,
      sessionId: session.sessionId,
      requestId,
    });
  }

  // For INITIAL mode: strip the hidden mode marker before storing and returning,
  // then check whether the session should be ended.
  let initialMeta = null;
  const responseToStore = session.chatbotType === 'INITIAL'
    ? (() => {
      const { cleanText, selectedMode } = parseInitialModeMarker(response.text);
      initialMeta = { selectedMode }; // roundsUsed filled in below
      return { ...response, text: cleanText };
    })()
    : response;

  const storedMessage = await storeResponse(
    session.sessionId,
    session.userId,
    session.chatbotType,
    responseToStore,
    session.provider,
    // Thread the disconnect signal so the MODEL write is rolled back if the
    // client vanishes during the persist window (OpenSpec 4.5).
    { clientSignal: options.clientSignal || null, requestId }
  );

  // Persistence race (section 4.5, review round 3): storeResponse now performs
  // the MODEL insert inside an interactive transaction and re-reads the
  // disconnect signal immediately before commit, so a disconnect that lands
  // WHILE the write is in flight rolls the row back — it throws
  // ClientDisconnectedError from inside storeResponse and we never reach here.
  // That closes the "committed but indistinguishably delivered" window the
  // reviewer reproduced.
  //
  // This trailing re-check covers the remaining post-commit window: if the
  // client disconnects AFTER the transaction committed, the reply IS durably
  // persisted, but it must still NOT be reported as delivered. We bail with
  // ClientDisconnectedError so the controller records exactly one
  // `client_disconnected` outcome and never writes to the dead socket. Such a
  // submission is counted as disconnected, not delivered. Both persistence
  // counters increment, so their delta does not identify this committed row.
  // Distinguishing "persisted-but-undelivered" at the row level requires the
  // section-6 additive message-state column and stays out of scope here; 4.5
  // stays unchecked — see docs/inference-timeout-cancellation.md.
  if (options.clientSignal && options.clientSignal.aborted) {
    throw new ClientDisconnectedError('Client disconnected during or before reply persistence.', {
      provider: session.provider,
      sessionId: session.sessionId,
      requestId,
    });
  }

  if (session.chatbotType === 'INITIAL') {
    // Count rounds after user message was stored (inside generateResponse)
    const roundsUsed = await getSessionRoundCount(session.sessionId);
    const sessionEnded = initialMeta.selectedMode !== null || roundsUsed >= INITIAL_MAX_ROUNDS;

    if (sessionEnded) {
      await deleteSession(session.id, userId);
    }

    initialMeta = { roundsUsed, maxRounds: INITIAL_MAX_ROUNDS, sessionEnded, selectedMode: initialMeta.selectedMode };
  }

  return { response: responseToStore, storedMessage, initialMeta };
};

export const isValidChatbotType = (type) => validChatbotTypes.includes(type);
