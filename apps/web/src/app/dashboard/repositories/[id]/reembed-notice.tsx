'use client';
import { CircleAlert, CircleCheck, Info } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { FocusHandoff } from '@/components/focus-handoff';
import { Button } from '@/components/ui/button';
import { apiFetch } from '@/lib/api';
import { load } from '@/lib/load';
import { embedState, pollDelay } from '@/lib/repository';

export type EmbedFields = {
  status: string;
  statusMessage: string | null;
  lastError: string | null;
  canReembed: boolean;
  embedEnabled: boolean;
};

const pickStatus = (body: unknown) =>
  typeof (body as EmbedFields | null)?.status === 'string' ? (body as EmbedFields) : undefined;
const pickAccepted = () => true;

/**
 * For a ready repository whose text semantic search partly misses. `onStatus` must be stable.
 */
export function ReembedNotice({ id, canReembed, embedEnabled, statusMessage, lastError, onStatus }: Omit<EmbedFields, 'status'> & {
  id: string;
  onStatus: (status: EmbedFields) => void;
}) {
  const [requested, setRequested] = useState<{ at: number; lastError: string | null } | null>(null);
  const [now, setNow] = useState(0);
  const [sending, setSending] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const state = embedState({ canReembed, embedEnabled, statusMessage, lastError, requested, now });
  const delay = pollDelay(state);

  useEffect(() => {
    if (delay === null) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      const result = await load(() => apiFetch(`/repositories/${id}/status`), pickStatus);
      if (!active) return;
      setPollError(result.ok ? null : result.message);
      if (result.ok) onStatus(result.data);
      setNow(Date.now());
      timer = setTimeout(poll, delay!);
    }
    timer = setTimeout(poll, delay);
    return () => { active = false; clearTimeout(timer); };
  }, [delay, id, onStatus]);

  async function start() {
    setSending(true);
    setRefused(null);
    const result = await load(() => apiFetch(`/repositories/${id}/retry-embedding`, { method: 'POST' }), pickAccepted);
    if (result.ok) {
      const at = Date.now();
      setRequested({ at, lastError });
      setNow(at);
    } else {
      setRefused(result.status === 429 ? `${result.message} Embedding can be started 5 times an hour.` : result.message);
      // A 409 says there is nothing to run, so nothing is under way either.
      if (result.status === 409) setRequested(null);
      // A refusal often means the repository has moved on.
      const current = await load(() => apiFetch(`/repositories/${id}/status`), pickStatus);
      if (current.ok) onStatus(current.data);
    }
    setSending(false);
  }

  if (state === 'none' && !refused) return null;
  const Icon = state === 'done' ? CircleCheck : Info;

  return (
    <div ref={box} tabIndex={-1} className="focus-ring flex items-start gap-2 rounded-card border border-default bg-surface px-3 py-2 text-label">
      <Icon aria-hidden className={`mt-0.5 size-4 shrink-0 ${state === 'done' ? 'text-status-success-text' : 'text-status-warning-text'}`} />
      <div className="min-w-0 flex-1 space-y-1 break-words">
        <p role="status" className="font-medium text-primary">
          {state === 'done' ? 'Semantic search covers the whole repository again.'
            : state === 'running' ? `Embedding is under way. ${statusMessage ?? 'Waiting for the worker to report progress.'}`
            : state === 'stalled' ? 'No progress has been reported. The worker may be busy, or the attempt failed.'
            : state === 'failed' ? 'An embedding attempt failed.'
            : state === 'off' || (state === 'none' && !embedEnabled) ? 'Embeddings were turned off for this repository, so semantic search may still miss part of it.'
            : state === 'none' ? 'There is nothing to embed now.'
            : 'Semantic search is missing part of this repository.'}
        </p>
        {state !== 'done' && state !== 'none' && state !== 'off' && (
          <p className="text-secondary">
            Semantic search skips the missing text until the repository is embedded again. This uses the Voyage account and costs money. A repository indexed by an earlier version is first cloned and indexed again, which takes longer and picks up its latest commit.
          </p>
        )}
        {lastError && state !== 'done' && state !== 'off' && !statusMessage && (
          <p className="text-status-danger-text">Last error: {lastError}</p>
        )}
        {pollError && delay !== null && <p role="alert" className="text-status-danger-text">Couldn&apos;t check progress. {pollError}</p>}
        {refused && state !== 'done' && (
          <p role="alert" className="flex items-start gap-1.5 text-status-danger-text">
            <CircleAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
            <span className="min-w-0">Couldn&apos;t start embedding. {refused}</span>
          </p>
        )}
        {(state === 'idle' || state === 'failed' || state === 'stalled') && (
          <FocusHandoff to={box}>
            <Button size="sm" onClick={start} loading={sending}>Embed again</Button>
          </FocusHandoff>
        )}
      </div>
    </div>
  );
}
