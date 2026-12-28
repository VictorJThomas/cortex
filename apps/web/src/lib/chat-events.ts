// The decisions of the chat hook, kept pure so they can be tested.
import type { ChatMessage, ChatStreamEvent } from './use-cortex-chat';

/** Keeps what is on screen until the replay sends its first event, which starts from the beginning. */
export function startReplay(message: ChatMessage): ChatMessage {
  return { ...message, streaming: true, interrupted: undefined, reason: undefined, replaying: true };
}

export function applyStreamEvent(message: ChatMessage, event: ChatStreamEvent): ChatMessage {
  // A replay that only reports a failure has nothing to put in place of what is shown.
  const msg = message.replaying && event.type !== 'error'
    ? { ...message, content: '', toolCalls: [], turnUsedTool: false, replaying: false }
    : message;
  switch (event.type) {
    case 'turn_start':
      return { ...msg, turnUsedTool: false };
    case 'text_delta':
      return { ...msg, content: msg.content + event.text };
    case 'tool_call_start':
      return {
        ...msg,
        turnUsedTool: true,
        toolCalls: [...(msg.toolCalls ?? []), {
          toolUseId: event.toolUseId, toolName: event.toolName, input: event.input, status: 'running',
        }],
      };
    case 'tool_call_end':
      return {
        ...msg,
        toolCalls: (msg.toolCalls ?? []).map((call) =>
          call.toolUseId === event.toolUseId
            ? { ...call, status: event.isError ? 'error' : 'done', summary: event.summary, latencyMs: event.latencyMs }
            : call,
        ),
      };
    case 'error':
      // A limit does not end the turn: 'done' follows and says how it ended.
      return event.more ? { ...msg, reason: event.message } : { ...msg, interrupted: 'failed' };
    case 'done': {
      // The server sends no usage for a cancelled turn.
      if (!event.usage) return { ...msg, model: event.model ?? msg.model, interrupted: 'stopped' };
      // An answer ends with a turn that calls no tool. Running out of turns, time or
      // budget still saves the turn as complete.
      const unfinished = msg.interrupted === 'failed' || msg.reason !== undefined || msg.turnUsedTool;
      return {
        ...msg,
        model: event.model ?? msg.model,
        interrupted: unfinished ? 'unfinished' : msg.interrupted,
        usage: {
          inputTokens: event.usage.totalInputTokens,
          outputTokens: event.usage.totalOutputTokens,
          cacheReadTokens: event.usage.cacheReadTokens,
          cacheWriteTokens: event.usage.cacheWriteTokens,
          iterations: event.usage.iterations,
          latencyMs: event.latencyMs ?? 0,
        },
      };
    }
    default:
      return msg;
  }
}

/** A 429 is the rate limit, unless the server says that running turns hold the budget. */
export function busyMessage(body: { code?: string; error?: string } | null): string {
  return body?.code === 'budget_held' && body.error ? body.error : 'Too many requests. Wait a moment and try again.';
}

/** An error the server marks `more` is a limit it reports: `done` still follows. */
export function endsStream(event: ChatStreamEvent): boolean {
  return event.type === 'done' || (event.type === 'error' && !event.more);
}

/** The saved history did not arrive, so what is shown is all there is. */
export function stopAwaiting(messages: ChatMessage[]): ChatMessage[] {
  return messages.map((m) => (m.awaitingHistory ? { ...m, awaitingHistory: false } : m));
}

/** One watched generation. `gone`: nobody is looking at it any more. */
export type Stream = { turnId?: string; stopRequested: boolean; gone: boolean };

export const newStream = (turnId?: string): Stream => ({ turnId, stopRequested: false, gone: false });

/**
 * Returns the turn to cancel. Without an id the request stays open until it
 * arrives; aborting now would leave the server generating, and billing.
 * Nothing is aborted until the server confirms the cancel.
 */
export function onStop(stream: Stream): string | undefined {
  stream.stopRequested = true;
  return stream.turnId;
}

/** Leaving the conversation or the page. Returns whether the request can be aborted now. */
export function onDetach(stream: Stream): boolean {
  stream.gone = true;
  return !(stream.stopRequested && stream.turnId === undefined);
}

export function onStreamEvent(stream: Stream, event: ChatStreamEvent): { cancel: string | undefined; deliver: boolean; abort: boolean } {
  if (event.type !== 'conversation') return { cancel: undefined, deliver: !stream.gone, abort: false };
  const cancel = stream.stopRequested && stream.turnId === undefined ? event.turnId : undefined;
  stream.turnId = event.turnId;
  return { cancel, deliver: !stream.gone, abort: stream.gone };
}

/**
 * What a request that failed leaves behind. `refused`: the server turned it down.
 * `lost`: no response. `open`: the stream broke. A stop that never learned the
 * turn id may have left it running, so asking again could run and bill it twice.
 */
export function failureKind(stream: Stream, end: 'refused' | 'lost' | 'open'): 'send' | 'stream' | 'unconfirmed' {
  if (stream.stopRequested && !stream.turnId && end !== 'refused') return 'unconfirmed';
  return end === 'open' ? 'stream' : 'send';
}

export type LoadedHistory = { id: string; attempt: number; error?: string } | null;

/** Loading a history replaces the messages, so nothing may be added before it has arrived. */
export function canSend(conversationId: string | undefined, history: LoadedHistory, attempt: number): boolean {
  if (!conversationId) return true;
  return history?.id === conversationId && history.attempt === attempt && !history.error;
}
