'use client';
import { useEffect, useState } from 'react';
import { apiFetch } from '@/lib/api';

type Status = { status: string; statusMessage: string | null; fileCount: number | null; chunkCount: number | null };

const STEPS = ['pending', 'cloning', 'chunking', 'embedding', 'ready'];

/**
 * Polls the repo's ingestion status every 2s until it reaches a terminal state.
 * Calls `onReady` once the repo is ready so the parent can unblock chat.
 */
export function IngestionProgress({ repositoryId, onReady }: { repositoryId: string; onReady?: () => void }) {
  const [status, setStatus] = useState<Status | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let active = true;
    async function poll() {
      try {
        const res = await apiFetch(`/repositories/${repositoryId}/status`);
        if (!res.ok || !active) return;
        const data: Status = await res.json();
        if (!active) return;
        setStatus(data);
        if (data.status === 'ready') { onReady?.(); return; }
        if (data.status === 'failed') { setFailed(true); return; }
      } catch {
        // transient — keep polling
      }
    }
    poll();
    const interval = setInterval(poll, 2000);
    return () => { active = false; clearInterval(interval); };
  }, [repositoryId, onReady]);

  const idx = status ? STEPS.indexOf(status.status) : 0;
  const pct = idx < 0 ? 0 : Math.round(((idx + 1) / STEPS.length) * 100);

  return (
    <div className="mx-auto mt-20 max-w-md text-center">
      <div className="text-base font-medium text-gray-700">
        {failed ? 'Ingestion failed' : 'Preparing this repository…'}
      </div>
      <div className="mt-1 text-sm text-gray-400">
        {status?.statusMessage ?? status?.status ?? 'Starting…'}
      </div>
      {!failed && (
        <div className="mt-4 h-1.5 overflow-hidden rounded-full bg-gray-100">
          <div className="h-full rounded-full bg-blue-500 transition-all duration-500" style={{ width: `${pct}%` }} />
        </div>
      )}
    </div>
  );
}
