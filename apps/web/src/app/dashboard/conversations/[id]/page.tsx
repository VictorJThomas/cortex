'use client';
import { useRef } from 'react';
import { useParams } from 'next/navigation';
import { ArrowLeft, ArrowRight, CircleAlert, CircleX, LoaderCircle } from 'lucide-react';
import { EmptyState } from '@/components/empty';
import { ErrorState } from '@/components/error';
import { FocusHandoff } from '@/components/focus-handoff';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Skeleton, SkeletonGroup } from '@/components/ui/skeleton';
import { AnswerMarkdown } from '@/components/workspace/answer-markdown';
import { count } from '@/lib/format';
import { listOf } from '@/lib/load';
import { useLoaded } from '@/lib/use-loaded';

type TraceEvent = { type: string; [k: string]: unknown };

type Message = {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  status?: string;
  trace?: TraceEvent[] | null;
  iterations?: number | null;
  inputTokens?: number | null;
  cacheReadTokens?: number | null;
  outputTokens?: number | null;
  latencyMs?: number | null;
};

// Nothing to select: with no citations, none of them is a button.
const noSelect = () => {};
const pickMessages = listOf<Message>('messages');

export default function ConversationView() {
  const { id } = useParams<{ id: string }>();
  const { result, retrying, retry } = useLoaded(`/conversations/${encodeURIComponent(id)}`, pickMessages);
  const headingRef = useRef<HTMLHeadingElement>(null);

  return (
    <div className="mx-auto max-w-4xl space-y-6 p-4 sm:p-8">
      <h1 ref={headingRef} tabIndex={-1} className="focus-ring rounded-badge text-heading text-primary">Conversation trace</h1>
      {!result ? (
        <SkeletonGroup label="Loading conversation" className="space-y-4">
          <Skeleton className="h-16" />
          <Skeleton className="h-40" />
        </SkeletonGroup>
      ) : !result.ok ? (
        <FocusHandoff to={headingRef}>
          <ErrorState
            title="Couldn't load this conversation"
            message={result.message}
            // Asking again for something that is not there gets the same answer.
            onRetry={result.status === 404 ? undefined : retry}
            retrying={retrying}
          />
        </FocusHandoff>
      ) : result.data.length === 0 ? (
        <EmptyState title="No messages" message="This conversation has no messages yet." />
      ) : (
        <div className="divide-y divide-subtle">
          {result.data.map((m) => <MessageBlock key={m.id} message={m} />)}
          {result.data.some((m) => m.status === 'streaming') && (
            <FocusHandoff to={headingRef} className="py-4">
              <Button size="sm" onClick={retry} loading={retrying}>Refresh</Button>
            </FocusHandoff>
          )}
        </div>
      )}
    </div>
  );
}

function MessageBlock({ message: m }: { message: Message }) {
  const answer = m.role === 'assistant';
  const trace = Array.isArray(m.trace) ? m.trace : [];
  return (
    <article className="space-y-2 py-4 first:pt-0">
      <div className="flex items-center gap-2">
        <h2 className="text-label font-medium text-secondary">{answer ? 'Answer' : 'Question'}</h2>
        {m.status === 'error' && (
          <Badge tone="danger"><CircleX aria-hidden className="size-3.5" />Failed</Badge>
        )}
        {m.status === 'streaming' && (
          <Badge tone="info"><LoaderCircle aria-hidden className="size-3.5" />Still being written</Badge>
        )}
      </div>
      {m.content && answer ? (
        // No evidence here, so citations read as plain text.
        <AnswerMarkdown text={m.content} citations={[]} selectedId={null} evidenceKnown={false} onSelect={noSelect} />
      ) : m.content ? (
        <p className="text-reading break-words whitespace-pre-wrap text-primary">{m.content}</p>
      ) : (
        <p className="text-body text-muted">No answer text was saved.</p>
      )}

      {answer && m.status !== 'streaming' && (trace.length === 0 ? (
        <p className="text-label text-muted">No trace was saved for this answer.</p>
      ) : (
        <details>
          <summary className="focus-ring cursor-pointer rounded-badge py-1 text-label text-secondary tabular-nums hover:text-primary">
            Trace · {count(m.iterations ?? 0, 'iteration')} · {m.inputTokens ?? 0} in ({m.cacheReadTokens ?? 0} cached) · {m.outputTokens ?? 0} out · {m.latencyMs ?? 0} ms
          </summary>
          <ol className="mt-2 space-y-1 rounded-card bg-sunken p-3 font-mono text-caption break-all text-secondary">
            {trace.map((ev, i) => <TraceLine key={i} ev={ev} />)}
          </ol>
        </details>
      ))}
    </article>
  );
}

function TraceLine({ ev }: { ev: TraceEvent }) {
  switch (ev.type) {
    case 'turn_start':
      return <li className="pt-1 font-medium text-primary">Turn {String(ev.iteration)}</li>;
    case 'tool_call':
      return (
        <li className="flex gap-1.5 text-primary">
          <ArrowRight role="img" aria-label="Call" className="mt-0.5 size-3.5 shrink-0" />
          <span className="min-w-0">{String(ev.toolName)}({JSON.stringify(ev.input ?? null).slice(0, 100)})</span>
        </li>
      );
    case 'tool_result':
      return (
        <li className={`flex gap-1.5 ${ev.isError ? 'text-status-danger-text' : ''}`}>
          {ev.isError
            ? <CircleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0" />
            : <ArrowLeft role="img" aria-label="Result" className="mt-0.5 size-3.5 shrink-0" />}
          <span className="min-w-0">{String(ev.toolName)} {ev.isError ? 'failed' : ''} ({String(ev.latencyMs)} ms)</span>
        </li>
      );
    case 'turn_end':
      return (
        <li>
          stop={String(ev.stopReason)} · in={String(ev.tokensIn)} (cache={String(ev.cacheReadTokens)}) out={String(ev.tokensOut)} · {String(ev.latencyMs)} ms
        </li>
      );
    case 'final_answer':
      return <li className="font-medium text-primary">Final answer</li>;
    case 'error':
      return (
        <li className="flex gap-1.5 text-status-danger-text">
          <CircleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0" />
          <span className="min-w-0">Error: {String(ev.message)}</span>
        </li>
      );
    default:
      return <li>{ev.type}</li>;
  }
}
