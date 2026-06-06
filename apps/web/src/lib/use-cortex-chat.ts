'use client';
import { useState, useRef, useCallback, useEffect } from 'react';
import { PROXY_BASE } from '@/lib/api';

export type ToolCall = {
  toolUseId: string;
  toolName: string;
  input: unknown;
  status: 'running' | 'done' | 'error';
  summary?: any;
  latencyMs?: number;
};

export type MessageUsage = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  iterations: number;
  latencyMs: number;
};

export type ChatMessage = {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  toolCalls?: ToolCall[];
  streaming?: boolean;
  usage?: MessageUsage;
  model?: string;
};

export type Provider = 'anthropic' | 'deepseek';

export function useCortexChat(
  repositoryId: string,
  initialConversationId?: string,
  onConversationStarted?: (conversationId: string) => void,
) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [isStreaming, setIsStreaming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const conversationId = useRef<string | undefined>(initialConversationId);
  const abortRef = useRef<AbortController | null>(null);
  // Server turn id of the in-flight generation — needed to cancel it server-side.
  const currentTurnIdRef = useRef<string | undefined>(undefined);
  // Keep the latest callback without making it a dep of the streaming callbacks.
  const onConvRef = useRef(onConversationStarted);
  onConvRef.current = onConversationStarted;

  // Keep hook state in sync when the active conversation changes via client-side
  // nav (same route, only searchParams change — the component does not remount).
  // "New chat" drops the ?conversation= param → clear the board for a fresh chat.
  useEffect(() => {
    conversationId.current = initialConversationId;
    if (!initialConversationId) {
      setMessages([]);
      setError(null);
    }
  }, [initialConversationId]);

  const applyEvent = useCallback((ev: any, assistantId: string) => {
    // Connection-level event: the server tells us which conversation/turn this is
    // so the URL can be pinned immediately (survives a refresh mid-stream).
    if (ev.type === 'conversation') {
      conversationId.current = ev.conversationId;
      currentTurnIdRef.current = ev.turnId;
      onConvRef.current?.(ev.conversationId);
      return;
    }
    setMessages((prev) => prev.map((msg) => {
      if (msg.id !== assistantId) return msg;
      switch (ev.type) {
        case 'text_delta':
          return { ...msg, content: msg.content + ev.text };
        case 'tool_call_start':
          return {
            ...msg,
            toolCalls: [...(msg.toolCalls ?? []), {
              toolUseId: ev.toolUseId, toolName: ev.toolName, input: ev.input, status: 'running' as const,
            }],
          };
        case 'tool_call_end':
          return {
            ...msg,
            toolCalls: (msg.toolCalls ?? []).map((tc) =>
              tc.toolUseId === ev.toolUseId
                ? { ...tc, status: ev.isError ? 'error' as const : 'done' as const, summary: ev.summary, latencyMs: ev.latencyMs }
                : tc,
            ),
          };
        case 'done':
          conversationId.current = ev.conversationId ?? conversationId.current;
          return {
            ...msg,
            model: ev.model ?? msg.model,
            usage: ev.usage
              ? {
                  inputTokens: ev.usage.totalInputTokens,
                  outputTokens: ev.usage.totalOutputTokens,
                  cacheReadTokens: ev.usage.cacheReadTokens,
                  iterations: ev.usage.iterations,
                  latencyMs: ev.latencyMs ?? 0,
                }
              : msg.usage,
          };
        default:
          return msg;
      }
    }));
    if (ev.type === 'error') setError(ev.message);
  }, []);

  // Read an SSE response body to completion, dispatching each frame's event.
  const pump = useCallback(async (res: Response, assistantId: string) => {
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const frames = buffer.split('\n\n');
      buffer = frames.pop() ?? '';
      for (const frame of frames) {
        const dataLine = frame.split('\n').find((l) => l.startsWith('data:'));
        if (!dataLine) continue;
        const json = dataLine.slice(5).trim();
        if (!json) continue;
        let ev: any;
        try { ev = JSON.parse(json); } catch { continue; }
        applyEvent(ev, assistantId);
      }
    }
  }, [applyEvent]);

  const send = useCallback(async (question: string, provider: Provider = 'anthropic') => {
    setError(null);
    setIsStreaming(true);

    const userMsg: ChatMessage = { id: crypto.randomUUID(), role: 'user', content: question };
    const assistantId = crypto.randomUUID();
    const assistantMsg: ChatMessage = { id: assistantId, role: 'assistant', content: '', toolCalls: [], streaming: true };
    setMessages((m) => [...m, userMsg, assistantMsg]);

    const abort = new AbortController();
    abortRef.current = abort;

    try {
      const res = await fetch(`${PROXY_BASE}/chat/stream`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ repositoryId, question, conversationId: conversationId.current, provider }),
        signal: abort.signal,
      });
      if (res.status === 401) { window.location.href = '/'; return; }
      if (res.status === 402) {
        const d = await res.json().catch(() => ({}));
        throw new Error(d.error ?? 'Daily spending cap reached. Try again tomorrow.');
      }
      if (res.status === 429) {
        throw new Error('Too many requests — please slow down and retry in a moment.');
      }
      if (!res.ok || !res.body) throw new Error(`Stream failed: ${res.status}`);

      await pump(res, assistantId);
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        // user-initiated stop
      } else if (err instanceof TypeError) {
        setError("Couldn't reach Cortex. Check your connection and try again.");
      } else {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setIsStreaming(false);
      setMessages((m) => m.map((msg) => msg.id === assistantId ? { ...msg, streaming: false } : msg));
      abortRef.current = null;
    }
  }, [repositoryId, pump]);

  // Reconnect to an in-flight turn (after a refresh) and keep rendering its
  // events live until completion. `assistantId` is the local message to fill —
  // for a resumed turn it is the DB message id (which equals the server turn id).
  const resume = useCallback(async (turnId: string, assistantId: string) => {
    setError(null);
    setIsStreaming(true);
    currentTurnIdRef.current = turnId;
    const abort = new AbortController();
    abortRef.current = abort;
    try {
      const res = await fetch(`${PROXY_BASE}/chat/stream/resume?turnId=${turnId}`, {
        credentials: 'include',
        signal: abort.signal,
      });
      if (res.status === 401) { window.location.href = '/'; return; }
      if (res.status === 204) return; // turn already finished; history is authoritative
      if (!res.ok || !res.body) throw new Error(`Resume failed: ${res.status}`);
      await pump(res, assistantId);
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        // navigated away
      } else if (err instanceof TypeError) {
        setError("Couldn't reach Cortex. Check your connection and try again.");
      } else {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setIsStreaming(false);
      setMessages((m) => m.map((msg) => msg.id === assistantId ? { ...msg, streaming: false } : msg));
      abortRef.current = null;
    }
  }, [pump]);

  const stop = useCallback(() => {
    // Cancel the generation server-side (it runs detached from this request),
    // then stop watching locally.
    const turnId = currentTurnIdRef.current;
    if (turnId) {
      fetch(`${PROXY_BASE}/chat/stream/cancel`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ turnId }),
      }).catch(() => {});
    }
    abortRef.current?.abort();
  }, []);
  const reset = useCallback(() => {
    setMessages([]);
    conversationId.current = undefined;
    setError(null);
  }, []);

  return { messages, setMessages, isStreaming, error, send, resume, stop, reset, conversationId: conversationId.current };
}
