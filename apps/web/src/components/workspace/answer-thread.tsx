'use client';
import { Check, ChevronRight, CircleStop, LoaderCircle, TriangleAlert, X } from 'lucide-react';
import { memo, useEffect, useId, useRef, useState, type Dispatch, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { cn } from '@/components/ui/lib/cn';
import { evidenceId, matchCitations, type Citation, type Evidence } from '@/lib/evidence';
import type { ChatMessage, ToolCall } from '@/lib/use-cortex-chat';
import { AnswerMarkdown } from './answer-markdown';
import { answerStatus, callFailed, costParts, evidenceKnown, parseEvidenceId, stepItemIds, stepLabel } from './model';
import type { Selection, SelectionAction } from './selection';

export type AnswerThreadProps = {
  messages: ChatMessage[];
  /** By assistant message id. */
  evidence: Record<string, Evidence[]>;
  selection: Selection;
  dispatch: Dispatch<SelectionAction>;
  /** Offered under a cut-short answer. Omit where nothing can be asked. Keep it stable. */
  onAskAgain?: (question: string) => void;
};

const NONE: Evidence[] = [];

export function AnswerThread({ messages, evidence, selection, dispatch, onAskAgain }: AnswerThreadProps) {
  let question: string | undefined;
  return messages.map((m) => {
    if (m.role === 'user') {
      question = m.content;
      return (
        <h2 key={m.id} className="text-title break-words whitespace-pre-wrap text-primary not-first:border-t not-first:border-subtle not-first:pt-6">
          <span className="sr-only">Question: </span>
          {m.content}
        </h2>
      );
    }
    const shown = selection.answerId === m.id;
    return (
      <Answer
        key={m.id}
        message={m}
        question={question}
        evidence={evidence[m.id] ?? NONE}
        selectedId={shown ? selection.evidenceId : null}
        stepId={shown ? selection.stepId : null}
        dispatch={dispatch}
        onAskAgain={onAskAgain}
      />
    );
  });
}

const INTERRUPTED = {
  stopped: 'This answer was stopped, so its evidence was not saved.',
  failed: 'This answer failed before it finished, so its evidence was not saved.',
};

type AnswerProps = {
  message: ChatMessage;
  /** The question it answers. */
  question: string | undefined;
  evidence: Evidence[];
  /** Null unless the selection is in this answer. */
  selectedId: string | null;
  stepId: string | null;
  dispatch: Dispatch<SelectionAction>;
  onAskAgain?: (question: string) => void;
};

// Memoized: typing and streaming must not parse every earlier answer again.
const Answer = memo(function Answer({ message, question, evidence, selectedId, stepId, dispatch, onAskAgain }: AnswerProps) {
  const status = answerStatus(message, evidence);
  const citations = matchCitations(message.content, evidence);
  const askAgain = onAskAgain && question !== undefined && (
    <Button size="sm" onClick={() => onAskAgain(question)}>Ask again</Button>
  );

  function select(c: Citation, elementId: string) {
    const exact = evidenceId(c.path, c.startLine, c.endLine);
    dispatch({
      type: 'evidence',
      answerId: message.id,
      evidenceId: !c.matched || c.evidenceIds.includes(exact) ? exact : c.evidenceIds[0],
      lines: { startLine: c.startLine, endLine: c.endLine },
      from: 'answer',
      returnFocusId: elementId,
    });
  }

  return (
    <article aria-label="Answer" data-answer={message.id} className="flex min-w-0 flex-col gap-3">
      {message.toolCalls && message.toolCalls.length > 0 && (
        <Steps message={message} calls={message.toolCalls} selectedId={selectedId} stepId={stepId} dispatch={dispatch} />
      )}
      {message.content && (
        <AnswerMarkdown text={message.content} citations={citations} selectedId={selectedId} evidenceKnown={evidenceKnown(message)} onSelect={select} />
      )}
      {status === 'streaming' && !message.content && !message.toolCalls?.length && (
        <p className="text-body text-muted">Thinking…</p>
      )}
      {(status === 'stopped' || status === 'failed') && (
        <Note icon={status === 'stopped' ? <CircleStop aria-hidden /> : <TriangleAlert aria-hidden />} warn={status === 'failed'} action={askAgain}>
          {evidence.length
            ? `This answer ${status === 'stopped' ? 'was stopped' : 'failed'}. Its evidence was not saved, so it will be gone after a reload.`
            : INTERRUPTED[status]}
        </Note>
      )}
      {status === 'unfinished' && (
        <Note icon={<TriangleAlert aria-hidden />} warn action={askAgain}>{message.reason ?? 'This answer ended before it finished.'}</Note>
      )}
      {status === 'dropped' && (
        <Note icon={<TriangleAlert aria-hidden />} warn>
          The connection was lost, so this answer may be incomplete. Reload the page to see what was saved.
        </Note>
      )}
      {status === 'search-failed' && <Note icon={<TriangleAlert aria-hidden />} warn>Searching the repository failed, so this answer has no evidence.</Note>}
      {status === 'no-search' && <Note>This answer did not search the repository.</Note>}
      {status === 'no-results' && <Note>The search returned no results.</Note>}
      <CostLine message={message} />
    </article>
  );
});

function Note({ icon, warn = false, action, children }: { icon?: ReactNode; warn?: boolean; action?: ReactNode; children: ReactNode }) {
  return (
    <div className={cn('flex flex-wrap items-center gap-x-3 gap-y-2 text-label [&_svg]:size-4 [&_svg]:shrink-0', warn ? 'text-status-warning-text' : 'text-secondary')}>
      <p className="flex min-w-0 items-start gap-2">
        {icon && <span className="mt-0.5">{icon}</span>}
        <span>{children}</span>
      </p>
      {action}
    </div>
  );
}

function CostLine({ message }: { message: ChatMessage }) {
  const parts = costParts(message);
  if (!parts.length) return null;
  return (
    <ul aria-label="Cost and time" className="flex flex-wrap gap-x-3 text-caption tabular-nums text-muted">
      {parts.map((p) => <li key={p}>{p}</li>)}
    </ul>
  );
}

/** One line until opened; then every step with its results. */
function Steps({ message, calls, selectedId, stepId, dispatch }: {
  message: ChatMessage;
  calls: ToolCall[];
  selectedId: string | null;
  stepId: string | null;
  dispatch: Dispatch<SelectionAction>;
}) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  const list = useRef<HTMLOListElement>(null);
  const last = calls[calls.length - 1];
  const running = message.streaming && !message.content;
  // The whole answer's time, known once it is done.
  const took = message.usage?.latencyMs;
  const summary = running
    ? `${stepLabel(last)}${last.status === 'running' ? '…' : ''}`
    : `${calls.length} ${calls.length === 1 ? 'step' : 'steps'}${took ? `, ${(took / 1000).toFixed(1)} s` : ''}`;

  useEffect(() => {
    if (stepId) list.current?.querySelector('[data-step][aria-pressed=true]')?.scrollIntoView({ block: 'nearest' });
  }, [stepId]);

  return (
    <div className="min-w-0">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        onClick={() => setOpen(!open)}
        className="focus-ring transition-state flex min-h-control-sm max-w-full cursor-pointer items-center gap-1.5 rounded-item pr-2 text-label text-secondary hover:bg-hover hover:text-primary"
      >
        <ChevronRight aria-hidden className={cn('size-4 shrink-0', open && 'rotate-90')} />
        {running && <LoaderCircle aria-hidden className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none" />}
        <span className="truncate tabular-nums">{summary}</span>
      </button>
      {open && (
        <ol ref={list} id={listId} className="mt-1 ml-2 flex flex-col gap-1 border-l border-subtle pl-2">
          {calls.map((call) => {
            const pressed = stepId === call.toolUseId;
            const ids = stepItemIds(call);
            const Icon = call.status === 'running' ? LoaderCircle : callFailed(call) ? X : Check;
            return (
              <li key={call.toolUseId} className="min-w-0">
                <button
                  type="button"
                  data-step
                  aria-pressed={pressed}
                  onClick={() => dispatch({ type: 'step', answerId: message.id, stepId: call.toolUseId })}
                  className={cn(
                    'focus-ring-inset transition-state flex min-h-control-sm w-full cursor-pointer items-start gap-2 rounded-item px-2 py-1 text-left text-label text-secondary hover:bg-hover',
                    pressed && 'bg-accent-subtle text-primary hover:bg-accent-subtle',
                  )}
                >
                  <Icon
                    aria-hidden
                    className={cn('mt-0.5 size-3.5 shrink-0', call.status === 'running' && 'animate-spin motion-reduce:animate-none', callFailed(call) && 'text-status-danger-text')}
                  />
                  <span className="min-w-0 flex-1 break-words">
                    {callFailed(call) && <span className="sr-only">Failed: </span>}
                    {stepLabel(call)}
                  </span>
                  {call.latencyMs != null && <span className="shrink-0 text-caption tabular-nums text-muted">{call.latencyMs} ms</span>}
                </button>
                {ids.length > 0 && (
                  <ul aria-label="Results" className="ml-7 flex flex-col">
                    {ids.map((id) => {
                      const range = parseEvidenceId(id)!;
                      const elementId = `${listId}-${call.toolUseId}-${id}`;
                      const selected = selectedId === id;
                      return (
                        <li key={id}>
                          <button
                            type="button"
                            id={elementId}
                            aria-pressed={selected}
                            onClick={() => dispatch({ type: 'evidence', answerId: message.id, evidenceId: id, from: 'answer', returnFocusId: elementId })}
                            className={cn(
                              'focus-ring-inset transition-state min-h-6 w-full cursor-pointer rounded-mark px-1 text-left font-mono text-caption break-all text-secondary hover:bg-hover hover:text-primary',
                              selected && 'bg-accent-subtle text-primary hover:bg-accent-subtle',
                            )}
                          >
                            {range.path}:{range.startLine}-{range.endLine}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
}
