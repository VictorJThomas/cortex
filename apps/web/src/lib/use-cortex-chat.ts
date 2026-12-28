'use client';
import { useState, useRef, useCallback, useEffect, useLayoutEffect } from 'react';
import { PROXY_BASE } from '@/lib/api';
import { REFUSED_SIGN_IN } from '@/lib/session-gate';
import {
  applyStreamEvent, busyMessage, endsStream, failureKind, newStream, onDetach, onStop, onStreamEvent, startReplay, stopAwaiting, type Stream,
} from './chat-events';

// Local mirror of packages/agent/src/stream-events.ts (web does not depend on
// @cortex/agent). Change both together.
export type SearchHit = {
  filePath: string;
  startLine: number;
  endLine: number;
  symbol: string | null;
  symbolKind: string | null;
  rank: number;
  score: number;
};

export type ToolSummary =
  // `hits` is absent in events from an answer started before the server sent it.
  | { kind: 'search'; query: string; resultCount: number; topFiles: string[]; hits?: SearchHit[] }
  | { kind: 'read_file'; filePath: string; lineRange: [number, number]; truncated: boolean }
  | { kind: 'list_directory'; directory: string; entryCount: number }
  | { kind: 'github_issues'; query: string; issueCount: number }
  | { kind: 'web_search'; query: string }
  | { kind: 'generic'; text: string };

type AgentUsage = {
  totalInputTokens: number;
  totalOutputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  iterations: number;
};

// What arrives over SSE: the agent's events, plus what the API adds.
export type ChatStreamEvent =
  | { type: 'conversation'; conversationId: string; turnId: string }
  | { type: 'turn_start'; iteration: number }
  | { type: 'text_delta'; text: string }
  | { type: 'tool_call_start'; toolUseId: string; toolName: string; input: unknown }
  | { type: 'tool_call_end'; toolUseId: string; toolName: string; summary: ToolSummary; isError: boolean; latencyMs: number }
  // `usage` is absent when the turn was cancelled.
  | { type: 'done'; usage?: AgentUsage; latencyMs?: number; model?: string; conversationId: string }
  | { type: 'error'; message: string; more?: boolean };

export type ToolCall = {
  toolUseId: string;
  toolName: string;
  input: unknown;
  status: 'running' | 'done' | 'error';
  summary?: ToolSummary;
  latencyMs?: number;
};

export type MessageUsage = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  iterations: number;
  latencyMs: number;
};

export type ChatMessage = {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  toolCalls?: ToolCall[];
  streaming?: boolean;
  /**
   * Set when the answer was cut short. Stopped and failed turns are saved without
   * evidence, unfinished ones with it; a dropped one only lost this tab's
   * connection and can be rejoined.
   */
  interrupted?: 'stopped' | 'failed' | 'dropped' | 'unfinished';
  /** Why the agent cut the answer off, when a limit did. */
  reason?: string;
  /** While streaming: the current turn has called a tool, so it is not the final one. */
  turnUsedTool?: boolean;
  /** A replay is on its way and will rewrite what is shown. */
  replaying?: boolean;
  /** The turn ended elsewhere and the saved history is about to replace this. */
  awaitingHistory?: boolean;
  usage?: MessageUsage;
  model?: string;
};

export type Provider = 'anthropic' | 'deepseek';

/**
 * cap: the daily budget. send: the question never started. stream: the answer broke off.
 * stop: the server did not cancel. unconfirmed: stopped, but whether it runs is unknown.
 */
export type ChatError = { kind: 'cap' | 'send' | 'stream' | 'stop' | 'unconfirmed'; message: string };

const OFFLINE = "Couldn't reach Cortex. Check your connection and try again.";
const describe = (err: unknown) =>
  err instanceof TypeError ? OFFLINE : err instanceof Error ? err.message : String(err);

class CapError extends Error {}

type Sent = { question: string; provider: Provider; userId: string; assistantId: string };

type Watch = { abort: AbortController; stream: Stream };

/** Resolves to whether the server took the cancel. */
function cancelTurn(turnId: string): Promise<boolean> {
  // keepalive: the page may be closing.
  return fetch(`${PROXY_BASE}/chat/stream/cancel`, {
    method: 'POST',
    credentials: 'include',
    keepalive: true,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ turnId }),
  }).then((res) => res.ok, () => false);
}

export function useCortexChat(
  repositoryId: string,
  initialConversationId?: string,
  onConversationStarted?: (conversationId: string) => void,
) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [isStreaming, setIsStreaming] = useState(false);
  const [error, setError] = useState<ChatError | null>(null);
  const lastSendRef = useRef<Sent | null>(null);
  const conversationId = useRef<string | undefined>(initialConversationId);
  const watchRef = useRef<Watch | null>(null);
  // Server turn id of the latest generation, to rejoin it after an error.
  const currentTurnIdRef = useRef<string | undefined>(undefined);
  // Keep the latest callback without making it a dep of the streaming callbacks.
  // Layout effect: runs before passive effects and user events can reach it.
  const onConvRef = useRef(onConversationStarted);
  useLayoutEffect(() => {
    onConvRef.current = onConversationStarted;
  }, [onConversationStarted]);

  // Keep hook state in sync when the active conversation changes via client-side
  // nav (same route, only searchParams change — the component does not remount).
  // "New chat" drops the ?conversation= param → clear the board for a fresh chat.
  // State is adjusted during render; the ref (read by callbacks) in an effect.
  const [activeConversationId, setActiveConversationId] = useState(initialConversationId);
  const [prevInitialId, setPrevInitialId] = useState(initialConversationId);
  if (prevInitialId !== initialConversationId) {
    setPrevInitialId(initialConversationId);
    // Unless it is the conversation this tab just started, the messages belong to another one.
    if (!initialConversationId || initialConversationId !== activeConversationId) {
      setMessages([]);
      setError(null);
    }
    setActiveConversationId(initialConversationId);
  }
  // Stop watching the current answer. It keeps generating on the server.
  const detach = useCallback(() => {
    const watch = watchRef.current;
    watchRef.current = null;
    if (watch && onDetach(watch.stream)) watch.abort.abort();
  }, []);
  // Leaving the page: an orphaned stream must not navigate anyone back.
  useEffect(() => detach, [detach]);

  useEffect(() => {
    if (initialConversationId !== conversationId.current) {
      detach();
      lastSendRef.current = null;
      setIsStreaming(false);
    }
    conversationId.current = initialConversationId;
  }, [initialConversationId, detach]);

  const applyEvent = useCallback((ev: ChatStreamEvent, assistantId: string) => {
    // Connection-level event: the server tells us which conversation/turn this is
    // so the URL can be pinned immediately (survives a refresh mid-stream).
    if (ev.type === 'conversation') {
      conversationId.current = ev.conversationId;
      setActiveConversationId(ev.conversationId);
      currentTurnIdRef.current = ev.turnId;
      onConvRef.current?.(ev.conversationId);
      return;
    }
    if (ev.type === 'done') conversationId.current = ev.conversationId ?? conversationId.current;
    setMessages((prev) => prev.map((msg) => (msg.id === assistantId ? applyStreamEvent(msg, ev) : msg)));
    // A limit ('more') is shown once, under the answer it cut off.
    if (ev.type === 'error' && !ev.more) setError({ kind: 'stream', message: ev.message });
  }, []);

  // The answer is only shown as stopped once the server has taken the cancel.
  const requestStop = useCallback(async (watch: Watch, turnId: string) => {
    const cancelled = await cancelTurn(turnId);
    if (cancelled) watch.abort.abort();
    else if (watchRef.current?.abort === watch.abort) {
      setError({ kind: 'stop', message: 'The answer could not be stopped and is still being written. Press Stop to try again.' });
    }
  }, []);

  // Read an SSE response body to completion, dispatching each frame's event.
  // Resolves to whether the answer reached its end, or was deliberately left.
  const pump = useCallback(async (res: Response, assistantId: string, watch: Watch) => {
    const { abort, stream } = watch;
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let finished = false;
    while (true) {
      const { done, value } = await reader.read();
      if (done) return finished;
      buffer += decoder.decode(value, { stream: true });
      const frames = buffer.split('\n\n');
      buffer = frames.pop() ?? '';
      for (const frame of frames) {
        const dataLine = frame.split('\n').find((l) => l.startsWith('data:'));
        if (!dataLine) continue;
        const json = dataLine.slice(5).trim();
        if (!json) continue;
        let ev: ChatStreamEvent;
        try { ev = JSON.parse(json); } catch { continue; }
        if (endsStream(ev)) finished = true;
        const next = onStreamEvent(stream, ev);
        // Nobody is left to tell when the stream is being abandoned.
        if (next.cancel) void (next.abort ? cancelTurn(next.cancel) : requestStop(watch, next.cancel));
        if (next.deliver) applyEvent(ev, assistantId);
        if (next.abort) {
          abort.abort();
          return true;
        }
      }
    }
  }, [applyEvent, requestStop]);

  // Ends a watched turn. A newer one may have taken over, so only the owner resets the flags.
  const settle = useCallback((assistantId: string, abort: AbortController) => {
    const stopped = abort.signal.aborted;
    setMessages((m) => m.map((msg) => msg.id === assistantId
      ? { ...msg, streaming: false, replaying: false, interrupted: stopped ? 'stopped' : msg.interrupted }
      : msg));
    if (watchRef.current?.abort === abort) {
      watchRef.current = null;
      setIsStreaming(false);
      // It ended on its own.
      setError((e) => (e?.kind === 'stop' ? null : e));
    }
  }, []);

  const markDropped = useCallback((assistantId: string) => {
    setMessages((m) => m.map((msg) => msg.id === assistantId ? { ...msg, interrupted: msg.interrupted ?? 'dropped' } : msg));
  }, []);

  const send = useCallback(async (question: string, provider: Provider = 'anthropic') => {
    setError(null);
    setIsStreaming(true);

    const userMsg: ChatMessage = { id: crypto.randomUUID(), role: 'user', content: question };
    const assistantId = crypto.randomUUID();
    const assistantMsg: ChatMessage = { id: assistantId, role: 'assistant', content: '', toolCalls: [], streaming: true };
    setMessages((m) => [...m, userMsg, assistantMsg]);
    lastSendRef.current = { question, provider, userId: userMsg.id, assistantId };
    currentTurnIdRef.current = undefined;

    const abort = new AbortController();
    const watch = { abort, stream: newStream() };
    watchRef.current = watch;
    let started = false;
    let refused = false;

    try {
      const res = await fetch(`${PROXY_BASE}/chat/stream`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ repositoryId, question, conversationId: conversationId.current, provider }),
        signal: abort.signal,
      });
      if (res.status === 401) { window.location.href = REFUSED_SIGN_IN; return; }
      // A 5xx can come from a proxy after the server took the question.
      refused = res.status >= 400 && res.status < 500;
      if (res.status === 402) {
        const d = await res.json().catch(() => ({}));
        throw new CapError(d.error ?? 'Daily spending cap reached.');
      }
      if (res.status === 429) {
        throw new Error(busyMessage(await res.json().catch(() => null)));
      }
      if (!res.ok || !res.body) throw new Error(`The request failed (${res.status}).`);

      started = true;
      if (!(await pump(res, assistantId, watch))) throw new Error('The connection closed before the answer finished.');
    } catch (err) {
      // An abort is the user stopping or leaving.
      if (!abort.signal.aborted && !watch.stream.gone) {
        const failure = failureKind(watch.stream, started ? 'open' : refused ? 'refused' : 'lost');
        setError(failure === 'unconfirmed'
          ? { kind: failure, message: 'The stop could not be confirmed: the connection was lost first. The answer may still be running.' }
          : { kind: err instanceof CapError ? 'cap' : failure, message: describe(err) });
        // Nothing came back, so there is no answer to show under the question.
        if (failure === 'send') setMessages((m) => m.filter((msg) => msg.id !== assistantId));
        else markDropped(assistantId);
      }
    } finally {
      settle(assistantId, abort);
    }
  }, [repositoryId, pump, settle, markDropped]);

  // Reconnect to an in-flight turn (after a refresh) and keep rendering its
  // events live until completion. `assistantId` is the local message to fill —
  // for a resumed turn it is the DB message id (which equals the server turn id).
  // Resolves to 'finished' when the turn already ended and history holds it.
  const resume = useCallback(async (turnId: string, assistantId: string): Promise<'finished' | void> => {
    setError(null);
    setIsStreaming(true);
    currentTurnIdRef.current = turnId;
    const abort = new AbortController();
    const watch = { abort, stream: newStream(turnId) };
    watchRef.current = watch;
    try {
      const res = await fetch(`${PROXY_BASE}/chat/stream/resume?turnId=${turnId}`, {
        credentials: 'include',
        signal: abort.signal,
      });
      if (res.status === 401) { window.location.href = REFUSED_SIGN_IN; return; }
      if (res.status === 204) {
        // What is shown may be partial until the saved history replaces it, under the turn's id.
        setMessages((m) => m.map((msg) => msg.id === assistantId
          ? { ...msg, id: turnId, streaming: false, replaying: false, awaitingHistory: true, interrupted: msg.interrupted ?? 'dropped' }
          : msg));
        return 'finished';
      }
      if (!res.ok || !res.body) throw new Error(`The answer could not be resumed (${res.status}).`);
      if (!(await pump(res, assistantId, watch))) throw new Error('The connection closed before the answer finished.');
    } catch (err) {
      if (!abort.signal.aborted && !watch.stream.gone) {
        setError({ kind: 'stream', message: describe(err) });
        markDropped(assistantId);
      }
    } finally {
      settle(assistantId, abort);
    }
  }, [pump, settle, markDropped]);

  /**
   * After an error: rejoin the answer if the server has it, otherwise ask again.
   * Resolves to 'finished' when it already ended, so the history has to be loaded.
   */
  const retry = useCallback(async (): Promise<'finished' | void> => {
    const turnId = currentTurnIdRef.current;
    const sent = lastSendRef.current;
    // It may still be running: asking again would run it twice.
    if (error?.kind === 'unconfirmed') return;
    if (error?.kind === 'stream' && turnId) {
      const assistantId = sent?.assistantId ?? turnId;
      setMessages((m) => m.map((msg) => (msg.id === assistantId ? startReplay(msg) : msg)));
      return resume(turnId, assistantId);
    }
    if (!sent) return;
    setMessages((m) => m.filter((msg) => msg.id !== sent.userId && msg.id !== sent.assistantId));
    await send(sent.question, sent.provider);
  }, [error, resume, send]);

  const stop = useCallback(() => {
    // Cancel the generation server-side: it runs detached from this request.
    const watch = watchRef.current;
    if (!watch) return;
    setError((e) => (e?.kind === 'stop' ? null : e));
    const turnId = onStop(watch.stream);
    if (turnId) void requestStop(watch, turnId);
  }, [requestStop]);

  const dismissError = useCallback(() => setError(null), []);
  const abandonReload = useCallback(() => setMessages(stopAwaiting), []);

  const reset = useCallback(() => {
    setMessages([]);
    conversationId.current = undefined;
    setActiveConversationId(undefined);
    setError(null);
  }, []);

  return { messages, setMessages, isStreaming, error, send, resume, retry, stop, reset, dismissError, abandonReload, conversationId: activeConversationId };
}
