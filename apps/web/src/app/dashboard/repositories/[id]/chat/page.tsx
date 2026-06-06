'use client';
import { useState, useRef, useEffect, useCallback } from 'react';
import { useParams, useSearchParams, useRouter } from 'next/navigation';
import Link from 'next/link';
import { useCortexChat, type Provider, type ChatMessage } from '@/lib/use-cortex-chat';
import { useRepoMeta } from '@/lib/use-repo-meta';
import { ChatMessageView } from './chat-message';
import { ConversationSidebar } from './conversation-sidebar';
import { IngestionProgress } from '@/components/ingestion-progress';
import { PROXY_BASE } from '@/lib/api';

export default function ChatPage() {
  const { id } = useParams<{ id: string }>();
  const search = useSearchParams();
  const router = useRouter();
  const initialConv = search.get('conversation') ?? undefined;
  // Tracks which conversation's history we've already loaded this session, so the
  // load effect doesn't re-fetch (and clobber a live stream) when we ourselves
  // pin the URL after starting a new chat.
  const loadedRef = useRef<string | undefined>(undefined);

  // When a brand-new chat gets its conversation id from the server, pin it into
  // the URL immediately so a refresh lands back on the same (in-flight) turn.
  const onConversationStarted = useCallback((cid: string) => {
    loadedRef.current = cid;
    router.replace(`/dashboard/repositories/${id}/chat?conversation=${cid}`, { scroll: false });
  }, [id, router]);

  const repoMeta = useRepoMeta(id);
  const { messages, setMessages, isStreaming, error, send, resume, stop, conversationId } =
    useCortexChat(id, initialConv, onConversationStarted);
  const [input, setInput] = useState('');
  const [provider, setProvider] = useState<Provider>('anthropic');
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);

  useEffect(() => {
    if (!initialConv) { loadedRef.current = undefined; return; }
    if (initialConv === loadedRef.current) return; // already loaded (or we started it)
    loadedRef.current = initialConv;
    let cancelled = false;
    fetch(`${PROXY_BASE}/conversations/${initialConv}`, { credentials: 'include' })
      .then((r) => r.json())
      .then((d: { messages: any[] }) => {
        if (cancelled) return;
        const msgs: ChatMessage[] = d.messages.map((m) => ({
          id: m.id,
          role: m.role,
          content: m.content,
          model: m.model ?? undefined,
          streaming: m.role === 'assistant' && m.status === 'streaming',
          toolCalls: extractToolCallsFromTrace(m.trace),
          usage: m.role === 'assistant' && m.inputTokens != null ? {
            inputTokens: m.inputTokens ?? 0,
            outputTokens: m.outputTokens ?? 0,
            cacheReadTokens: m.cacheReadTokens ?? 0,
            iterations: m.iterations ?? 0,
            latencyMs: m.latencyMs ?? 0,
          } : undefined,
        }));
        setMessages(msgs);
        // If the latest assistant turn is still generating, reconnect to it and
        // keep rendering live until it completes.
        const live = msgs.find((m) => m.role === 'assistant' && m.streaming);
        if (live) resume(live.id, live.id);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [initialConv, setMessages, resume]);

  function onScroll() {
    const el = scrollRef.current;
    if (!el) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    stickToBottomRef.current = dist < 100;
  }
  useEffect(() => {
    if (stickToBottomRef.current) {
      scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: 'smooth' });
    }
  }, [messages]);

  const handleSend = useCallback(() => {
    if (!input.trim() || isStreaming) return;
    send(input, provider);
    setInput('');
  }, [input, isStreaming, send, provider]);

  return (
    <main className="flex h-screen">
      <ConversationSidebar repositoryId={id} activeId={conversationId} />
      <div className="flex flex-col flex-1 max-w-3xl mx-auto">
        <div className="px-4 py-3 border-b text-sm">
          <Link href={`/dashboard/repositories/${id}`} className="text-gray-500 hover:underline">← Repository</Link>
        </div>
        {repoMeta && repoMeta.status !== 'ready' ? (
          <div className="flex-1 overflow-y-auto px-4">
            <IngestionProgress repositoryId={id} />
          </div>
        ) : (
        <>
        <div ref={scrollRef} onScroll={onScroll} className="flex-1 overflow-y-auto px-4 py-8 space-y-6">
          {messages.length === 0 && (
            <div className="text-center text-gray-400 mt-20">
              <p className="text-lg">Ask anything about this repository.</p>
              <p className="text-sm mt-2">Try: &quot;How does the router work?&quot; or &quot;Where is auth handled?&quot;</p>
            </div>
          )}
          {messages.map((m) => <ChatMessageView key={m.id} message={m} />)}
          {error && <div className="text-red-600 text-sm">{error}</div>}
        </div>

        <div className="border-t p-4">
          <div className="flex gap-2 items-end">
            <textarea
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); handleSend(); } }}
              placeholder="Ask about this codebase..."
              rows={1}
              className="flex-1 px-4 py-3 border rounded-lg resize-none focus:outline-none focus:ring-2 focus:ring-black"
              disabled={isStreaming}
            />
            <select
              value={provider}
              onChange={(e) => setProvider(e.target.value as Provider)}
              disabled={isStreaming}
              aria-label="Model"
              title="DeepSeek is much cheaper; Claude is higher quality and supports web search"
              className="px-2 py-3 border rounded-lg text-sm text-gray-600 disabled:opacity-50"
            >
              <option value="anthropic">Claude</option>
              <option value="deepseek">DeepSeek</option>
            </select>
            {isStreaming ? (
              <button onClick={stop} className="px-5 py-3 bg-gray-200 rounded-lg">Stop</button>
            ) : (
              <button onClick={handleSend} disabled={!input.trim()} className="px-5 py-3 bg-black text-white rounded-lg disabled:opacity-40">Send</button>
            )}
          </div>
        </div>
        </>
        )}
      </div>
    </main>
  );
}

function extractToolCallsFromTrace(trace: any): any[] | undefined {
  if (!Array.isArray(trace)) return undefined;
  const calls: any[] = [];
  for (const ev of trace) {
    if (ev.type === 'tool_call') {
      calls.push({
        toolUseId: `${ev.toolName}-${calls.length}`,
        toolName: ev.toolName, input: ev.input, status: 'running',
      });
    } else if (ev.type === 'tool_result') {
      const last = [...calls].reverse().find((c) => c.toolName === ev.toolName && c.status === 'running');
      if (last) {
        last.status = ev.isError ? 'error' : 'done';
        last.latencyMs = ev.latencyMs;
        last.summary = { kind: 'generic', text: `${ev.toolName} completed` };
      }
    }
  }
  return calls.length ? calls : undefined;
}
