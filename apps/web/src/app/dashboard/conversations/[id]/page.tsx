'use client';
import { useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import { PROXY_BASE } from '@/lib/api';

type TraceEvent = { type: string; [k: string]: unknown };

type Message = {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  trace?: TraceEvent[] | null;
  iterations?: number | null;
  inputTokens?: number | null;
  cacheReadTokens?: number | null;
  outputTokens?: number | null;
  latencyMs?: number | null;
};

export default function ConversationView() {
  const { id } = useParams<{ id: string }>();
  const [msgs, setMsgs] = useState<Message[]>([]);

  useEffect(() => {
    fetch(`${PROXY_BASE}/conversations/${id}`, { credentials: 'include' })
      .then((r) => r.json())
      .then((d: { messages: Message[] }) => setMsgs(d.messages));
  }, [id]);

  return (
    <main className="max-w-4xl mx-auto p-8">
      {msgs.map((m) => (
        <div key={m.id} className="mb-8">
          <div className="text-xs text-gray-500 mb-1">{m.role}</div>
          <div className="prose prose-sm whitespace-pre-wrap">{m.content}</div>
          {m.trace && (
            <details className="mt-4 text-xs">
              <summary className="cursor-pointer text-gray-500">
                Trace · {m.iterations} iterations · {m.inputTokens} in ({m.cacheReadTokens} cached) · {m.outputTokens} out · {m.latencyMs}ms
              </summary>
              <div className="mt-2 font-mono space-y-1">
                {m.trace.map((ev, i) => <TraceLine key={i} ev={ev} />)}
              </div>
            </details>
          )}
        </div>
      ))}
    </main>
  );
}

function TraceLine({ ev }: { ev: TraceEvent }) {
  switch (ev.type) {
    case 'turn_start':
      return <div className="text-gray-600">━━ turn {String(ev.iteration)}</div>;
    case 'tool_call':
      return (
        <div className="text-blue-700">
          → {String(ev.toolName)}({JSON.stringify(ev.input).slice(0, 100)})
        </div>
      );
    case 'tool_result':
      return (
        <div className={ev.isError ? 'text-red-700' : 'text-green-700'}>
          ← {String(ev.toolName)} {ev.isError ? '[ERROR]' : ''} ({String(ev.latencyMs)}ms)
        </div>
      );
    case 'turn_end':
      return (
        <div className="text-gray-500">
          stop={String(ev.stopReason)} · in={String(ev.tokensIn)}(cache={String(ev.cacheReadTokens)}) out={String(ev.tokensOut)} · {String(ev.latencyMs)}ms
        </div>
      );
    case 'final_answer':
      return <div className="text-gray-600">━━ final answer</div>;
    case 'error':
      return <div className="text-red-700">[error] {String(ev.message)}</div>;
    default:
      return <div>{ev.type}</div>;
  }
}
