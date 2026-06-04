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

export async function loadConversation(conversationId: string): Promise<Anthropic.MessageParam[]> {
  const rows = await db.select().from(messages)
    .where(eq(messages.conversationId, conversationId))
    .orderBy(messages.createdAt);
  return rows.map((m) => ({
    role: m.role as 'user' | 'assistant',
    content: m.content,
  }));
}
