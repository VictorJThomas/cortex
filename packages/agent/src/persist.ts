import type Anthropic from '@anthropic-ai/sdk';
import { db, conversations, messages, eq } from '@cortex/db';
import type { AgentResult, TraceEvent } from './loop';
import type { AgentUsage } from './stream-events';
import { extractRetrievedChunkIds } from './index';

export async function saveTurn({
  conversationId,
  repositoryId,
  userId,
  question,
  result,
  latencyMs,
}: {
  conversationId?: string;
  repositoryId: string;
  userId: string;
  question: string;
  result: AgentResult;
  latencyMs: number;
}): Promise<string> {
  let convId = conversationId;
  if (!convId) {
    const [conv] = await db.insert(conversations).values({
      repositoryId,
      userId,
      title: question.slice(0, 80),
    }).returning();
    convId = conv.id;
  } else {
    await db.update(conversations)
      .set({ updatedAt: new Date() })
      .where(eq(conversations.id, convId));
  }

  await db.insert(messages).values({
    conversationId: convId,
    role: 'user',
    content: question,
  });

  await db.insert(messages).values({
    conversationId: convId,
    role: 'assistant',
    content: result.answer,
    trace: result.trace,
    retrievedChunkIds: extractRetrievedChunkIds(result.trace),
    inputTokens: result.usage.totalInputTokens,
    outputTokens: result.usage.totalOutputTokens,
    cacheReadTokens: result.usage.cacheReadTokens,
    cacheWriteTokens: result.usage.cacheWriteTokens,
    iterations: result.usage.iterations,
    latencyMs,
  });

  return convId;
}

export async function saveStreamedTurn({
  conversationId, repositoryId, userId, question, answer, trace, usage, latencyMs, model,
}: {
  conversationId?: string;
  repositoryId: string;
  userId: string;
  question: string;
  answer: string;
  trace: TraceEvent[];
  usage: AgentUsage;
  latencyMs: number;
  model?: string;
}): Promise<string> {
  let convId = conversationId;
  if (!convId) {
    const [conv] = await db.insert(conversations).values({
      repositoryId, userId, title: question.slice(0, 80),
    }).returning();
    convId = conv.id;
  } else {
    await db.update(conversations).set({ updatedAt: new Date() }).where(eq(conversations.id, convId));
  }

  await db.insert(messages).values({ conversationId: convId, role: 'user', content: question });
  await db.insert(messages).values({
    conversationId: convId, role: 'assistant', content: answer, trace, model,
    retrievedChunkIds: extractRetrievedChunkIds(trace),
    inputTokens: usage.totalInputTokens,
    outputTokens: usage.totalOutputTokens,
    cacheReadTokens: usage.cacheReadTokens,
    cacheWriteTokens: usage.cacheWriteTokens,
    iterations: usage.iterations,
    latencyMs,
  });
  return convId;
}

/**
 * Persist a turn's user message + a placeholder assistant message BEFORE
 * generation begins, so the conversation survives a client disconnect/refresh.
 * The assistant row starts empty with status 'streaming'; `finalizeTurn` fills it
 * in when generation completes. Returns the conversation id and the assistant
 * message id (which doubles as the turn id for the resumable event stream).
 */
export async function startTurn({
  conversationId, repositoryId, userId, question, model,
}: {
  conversationId?: string;
  repositoryId: string;
  userId: string;
  question: string;
  model?: string;
}): Promise<{ conversationId: string; assistantMessageId: string }> {
  let convId = conversationId;
  if (!convId) {
    const [conv] = await db.insert(conversations).values({
      repositoryId, userId, title: question.slice(0, 80),
    }).returning();
    convId = conv.id;
  } else {
    await db.update(conversations).set({ updatedAt: new Date() }).where(eq(conversations.id, convId));
  }

  await db.insert(messages).values({ conversationId: convId, role: 'user', content: question });
  const [assistant] = await db.insert(messages).values({
    conversationId: convId, role: 'assistant', content: '', status: 'streaming', model,
  }).returning();

  return { conversationId: convId, assistantMessageId: assistant.id };
}

/**
 * Finalize the placeholder assistant message created by `startTurn` once
 * generation finishes (or errors). Flips status off 'streaming'.
 */
export async function finalizeTurn({
  assistantMessageId, answer, trace, usage, latencyMs, model, status = 'complete',
}: {
  assistantMessageId: string;
  answer: string;
  trace: TraceEvent[];
  usage: AgentUsage;
  latencyMs: number;
  model?: string;
  status?: 'complete' | 'error';
}): Promise<void> {
  await db.update(messages).set({
    content: answer, trace, model, status,
    retrievedChunkIds: extractRetrievedChunkIds(trace),
    inputTokens: usage.totalInputTokens,
    outputTokens: usage.totalOutputTokens,
    cacheReadTokens: usage.cacheReadTokens,
    cacheWriteTokens: usage.cacheWriteTokens,
    iterations: usage.iterations,
    latencyMs,
  }).where(eq(messages.id, assistantMessageId));
}

export async function loadConversation(conversationId: string): Promise<Anthropic.MessageParam[]> {
  const rows = await db.select().from(messages)
    .where(eq(messages.conversationId, conversationId))
    .orderBy(messages.createdAt);
  // Skip empty rows (in-flight or interrupted turns): Anthropic rejects empty
  // content and consecutive same-role turns, and a half-finished turn shouldn't
  // become conversation history for the next question.
  return rows
    .filter((m) => m.content.trim().length > 0)
    .map((m) => ({
      role: m.role as 'user' | 'assistant',
      content: m.content,
    }));
}
