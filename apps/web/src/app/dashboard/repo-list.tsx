'use client';
import { useEffect, useRef, useState } from 'react';
import { PROXY_BASE } from '@/lib/api';
import Link from 'next/link';
import { EmptyState } from '@/components/empty';

type Repo = {
  id: string;
  githubFullName: string;
  status: string;
  statusMessage: string | null;
  chunkCount: number | null;
  fileCount: number | null;
};

const TERMINAL = new Set(['ready', 'failed']);

export function RepoList({ repositories }: { repositories: Repo[] }) {
  const [repos, setRepos] = useState(repositories);
  const pollCount = useRef(0);

  useEffect(() => {
    setRepos(repositories);
  }, [repositories]);

  useEffect(() => {
    const hasInProgress = repos.some((r) => !TERMINAL.has(r.status));
    if (!hasInProgress) return;

    const interval = setInterval(async () => {
      pollCount.current += 1;
      const res = await fetch(`${PROXY_BASE}/repositories`, {
        credentials: 'include',
      });
      if (res.ok) {
        const data = await res.json();
        setRepos(data.repositories);
      }
    }, 2000);
    return () => clearInterval(interval);
  }, [repos]);

  function handleRetry(repoId: string) {
    setRepos((prev) =>
      prev.map((r) =>
        r.id === repoId ? { ...r, status: 'embedding', statusMessage: 'Retrying embedding...' } : r,
      ),
    );
  }

  if (repos.length === 0) {
    return (
      <EmptyState
        title="No repositories yet"
        message="Add a GitHub repository above to start asking questions about its code."
      />
    );
  }

  return (
    <div className="space-y-2">
      {repos.map((repo) => (
        <RepoRow key={repo.id} repo={repo} onRetry={handleRetry} />
      ))}
    </div>
  );
}

function RepoRow({ repo, onRetry }: { repo: Repo; onRetry: (id: string) => void }) {
  const isTerminal = TERMINAL.has(repo.status);
  const isPending = repo.status === 'pending';
  const [stuckPolls, setStuckPolls] = useState(0);
  const prevMessage = useRef(repo.statusMessage);
  const [flash, setFlash] = useState(false);
  const [retrying, setRetrying] = useState(false);

  useEffect(() => {
    if (isTerminal) return;
    if (repo.statusMessage !== prevMessage.current) {
      prevMessage.current = repo.statusMessage;
      setStuckPolls(0);
      setFlash(true);
      setTimeout(() => setFlash(false), 600);
    } else {
      setStuckPolls((n) => n + 1);
    }
  }, [repo.statusMessage, repo.status, isTerminal]);

  async function handleRetryClick() {
    setRetrying(true);
    try {
      const res = await fetch(`${PROXY_BASE}/repositories/${repo.id}/retry-embedding`, {
        method: 'POST',
        credentials: 'include',
      });
      if (res.ok) {
        onRetry(repo.id);
      }
    } finally {
      setRetrying(false);
    }
  }

  return (
    <div className={`p-4 border rounded-md transition-colors ${flash ? 'bg-blue-50' : ''}`}>
      <div className="flex justify-between items-start">
        <div className="flex-1 min-w-0">
          <Link href={`/dashboard/repositories/${repo.id}`} className="font-medium hover:underline">
            {repo.githubFullName}
          </Link>

          {repo.status === 'ready' && repo.chunkCount != null ? (
            <p className="text-sm text-gray-500 mt-0.5">
              {repo.fileCount} files · {repo.chunkCount} chunks
            </p>
          ) : repo.status === 'failed' ? (
            <p className="text-sm text-red-600 mt-0.5 truncate">
              {repo.statusMessage ?? 'Ingestion failed'}
            </p>
          ) : (
            <p className={`text-sm mt-0.5 ${flash ? 'text-blue-700 font-medium' : 'text-gray-500'}`}>
              {repo.statusMessage ?? repo.status}
              {isPending && stuckPolls > 3 && (
                <span className="ml-2 text-yellow-600">— waiting for worker</span>
              )}
            </p>
          )}
        </div>

        <div className="ml-4 flex-shrink-0 flex items-center gap-2">
          {repo.status === 'failed' && (
            <button
              onClick={handleRetryClick}
              disabled={retrying}
              className="text-xs px-2 py-1 rounded border border-red-300 text-red-600 hover:bg-red-50 disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {retrying ? 'Queuing…' : 'Retry embedding'}
            </button>
          )}
          <StatusBadge status={repo.status} />
        </div>
      </div>

      {!isTerminal && (
        <ProgressBar status={repo.status} />
      )}
    </div>
  );
}

function ProgressBar({ status }: { status: string }) {
  const steps = ['pending', 'cloning', 'chunking', 'embedding', 'ready'];
  const idx = steps.indexOf(status);
  const pct = idx < 0 ? 0 : Math.round(((idx + 1) / steps.length) * 100);

  return (
    <div className="mt-2 h-1 bg-gray-100 rounded-full overflow-hidden">
      <div
        className="h-full bg-blue-500 rounded-full transition-all duration-500"
        style={{ width: `${pct}%` }}
      />
    </div>
  );
}

function StatusBadge({ status }: { status: string }) {
  const colors: Record<string, string> = {
    pending: 'bg-gray-100 text-gray-600',
    cloning: 'bg-blue-100 text-blue-700',
    chunking: 'bg-blue-100 text-blue-700',
    embedding: 'bg-purple-100 text-purple-700',
    ready: 'bg-green-100 text-green-700',
    failed: 'bg-red-100 text-red-700',
  };
  const isActive = !TERMINAL.has(status) && status !== 'pending';
  return (
    <span className={`inline-flex items-center gap-1.5 px-2 py-1 rounded text-xs ${colors[status] ?? colors.pending}`}>
      {isActive && (
        <span className="w-1.5 h-1.5 rounded-full bg-current animate-pulse" />
      )}
      {status}
    </span>
  );
}
