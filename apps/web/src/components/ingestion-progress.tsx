'use client';
import { CircleAlert } from 'lucide-react';
import { useEffect, useState } from 'react';
import { apiFetch } from '@/lib/api';
import { load } from '@/lib/load';

export type IngestionStatus = {
  status: string;
  statusMessage: string | null;
  fileCount: number | null;
  chunkCount: number | null;
};

const STEPS = ['pending', 'cloning', 'chunking', 'embedding', 'ready'];

const pickStatus = (body: unknown) =>
  typeof (body as IngestionStatus | null)?.status === 'string' ? (body as IngestionStatus) : undefined;

/**
 * Polls the repo's ingestion status every 2s until it reaches a terminal state.
 * Calls `onReady` once the repo is ready so the parent can unblock chat, and `onStatus`
 * with every answer. Both must be stable.
 */
export function IngestionProgress({ repositoryId, onReady, onStatus, compact = false }: {
  repositoryId: string;
  onReady?: () => void;
  onStatus?: (status: IngestionStatus) => void;
  /** A strip above other content, instead of a page of its own. */
  compact?: boolean;
}) {
  const [status, setStatus] = useState<IngestionStatus | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    // The next request waits for this one, so a slow server is not asked twice at once.
    async function poll() {
      const result = await load(() => apiFetch(`/repositories/${repositoryId}/status`), pickStatus);
      if (!active) return;
      if (result.ok) {
        setError(null);
        setStatus(result.data);
        onStatus?.(result.data);
        if (result.data.status === 'ready') { onReady?.(); return; }
        if (result.data.status === 'failed') return;
      } else {
        setError(result.message);
        // Asking again would not find it.
        if (result.status === 404) return;
      }
      timer = setTimeout(poll, 2000);
    }
    poll();
    return () => { active = false; clearTimeout(timer); };
  }, [repositoryId, onReady, onStatus]);

  const failed = status?.status === 'failed';
  const idx = status ? STEPS.indexOf(status.status) : 0;
  const pct = idx < 0 ? 0 : Math.round(((idx + 1) / STEPS.length) * 100);

  return (
    <div className={compact ? 'min-w-0' : 'mx-auto mt-20 max-w-md text-center'}>
      <div className={compact ? 'text-label font-medium text-primary' : 'text-title text-primary'}>
        {failed ? 'Ingestion failed' : 'Preparing this repository…'}
      </div>
      <div role="status" className={compact ? 'text-label break-words text-secondary' : 'mt-1 text-body break-words text-secondary'}>
        {status?.statusMessage ?? status?.status ?? (error ? 'Status unknown' : 'Starting…')}
      </div>
      {error && (
        <p role="alert" className={`mt-1 flex items-start gap-1.5 text-label break-words text-status-danger-text ${compact ? '' : 'justify-center'}`}>
          <CircleAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
          <span className="min-w-0">Couldn&apos;t check progress. {error}</span>
        </p>
      )}
      {!failed && (
        <div aria-hidden className={`${compact ? 'mt-1 h-1' : 'mt-4 h-1.5'} overflow-hidden rounded-full bg-sunken`}>
          <div className="transition-state h-full rounded-full bg-action-primary" style={{ width: `${pct}%` }} />
        </div>
      )}
    </div>
  );
}
