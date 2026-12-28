'use client';
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import Link from 'next/link';
import { CircleAlert, CircleCheck, CircleX, Clock, LoaderCircle } from 'lucide-react';
import { apiFetch } from '@/lib/api';
import { listOf, load } from '@/lib/load';
import { createSequence, progressOf, repoName, statusChanges, statusText, type RepoName } from '@/lib/repo';
import { EmptyState } from '@/components/empty';
import { FocusHandoff } from '@/components/focus-handoff';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { count } from '@/lib/format';

export type Repo = RepoName & {
  id: string;
  status: string;
  statusMessage: string | null;
  chunkCount: number | null;
  fileCount: number | null;
};

const TERMINAL = new Set(['ready', 'failed']);
const pickRepos = listOf<Repo>('repositories');
// Any success status will do: the list is read again right after.
const pickAccepted = () => true;

export function RepoList({ repositories }: { repositories: Repo[] }) {
  const [repos, setRepos] = useState(repositories);
  const [pollError, setPollError] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const [sequence] = useState(createSequence);
  const listRef = useRef<HTMLUListElement>(null);

  // New props from the server replace the list (polling updates it in between).
  const [prevRepositories, setPrevRepositories] = useState(repositories);
  if (prevRepositories !== repositories) {
    setPrevRepositories(repositories);
    setRepos(repositories);
    setPollError(null);
  }

  const [seen, setSeen] = useState(repos);
  if (seen !== repos) {
    setSeen(repos);
    const changes = statusChanges(seen, repos);
    if (changes) setAnnouncement(changes);
  }

  // A poll started before these props arrived is older than they are.
  useEffect(() => {
    sequence()();
  }, [repositories, sequence]);

  const refresh = useCallback(async () => {
    const isLatest = sequence();
    const result = await load(() => apiFetch('/repositories'), pickRepos);
    if (!isLatest()) return;
    if (result.ok) setRepos(result.data);
    setPollError(result.ok ? null : result.message);
  }, [sequence]);

  useEffect(() => {
    const hasInProgress = repos.some((r) => !TERMINAL.has(r.status));
    if (!hasInProgress) return;

    const interval = setInterval(refresh, 2000);
    return () => clearInterval(interval);
  }, [repos, refresh]);

  return (
    <div className="space-y-2">
      <p role="status" className="sr-only">{announcement}</p>
      {pollError && (
        <FocusHandoff to={listRef}>
          <div role="alert" className="flex flex-wrap items-center gap-2 text-label text-status-danger-text">
            <CircleAlert aria-hidden className="size-4 shrink-0" />
            <span className="min-w-0 break-words">Couldn&apos;t refresh, so this list may be out of date. {pollError}</span>
            <Button size="sm" onClick={refresh}>Try again</Button>
          </div>
        </FocusHandoff>
      )}
      {repos.length === 0 ? (
        <EmptyState
          title="No repositories yet"
          message="Add a public GitHub repository above to ask about its code."
        />
      ) : (
        <ul
          ref={listRef}
          tabIndex={-1}
          aria-label="Your repositories"
          className="focus-ring divide-y divide-subtle rounded-card border border-subtle bg-surface"
        >
          {repos.map((repo) => (
            <RepoRow key={repo.id} repo={repo} refresh={refresh} />
          ))}
        </ul>
      )}
    </div>
  );
}

const STUCK_AFTER_MS = 8000;

function RepoRow({ repo, refresh }: { repo: Repo; refresh: () => Promise<void> }) {
  const isTerminal = TERMINAL.has(repo.status);
  const isPending = repo.status === 'pending';
  const [stuck, setStuck] = useState(false);
  const linkRef = useRef<HTMLAnchorElement>(null);
  const name = repoName(repo);
  const progress = isTerminal ? null : progressOf(repo.statusMessage);

  // A job still pending after a while usually means nothing is picking it up.
  useEffect(() => {
    if (!isPending) return;
    const timer = setTimeout(() => setStuck(true), STUCK_AFTER_MS);
    return () => {
      clearTimeout(timer);
      setStuck(false);
    };
  }, [isPending]);

  return (
    <li className="space-y-2 p-3">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
        <div className="min-w-0">
          <Link
            ref={linkRef}
            href={`/dashboard/repositories/${repo.id}`}
            className="focus-ring hit-area rounded-badge font-medium break-words text-primary hover:underline"
          >
            {name}
          </Link>
          <p className="mt-0.5 text-label break-words text-secondary">
            {repo.status === 'ready' && repo.chunkCount != null
              ? `${count(repo.fileCount ?? 0, 'file')} · ${count(repo.chunkCount, 'chunk')}`
              : repo.status === 'failed'
                ? <span className="text-status-danger-text">{repo.statusMessage ?? 'Ingestion failed'}</span>
                : statusText(repo.status, repo.statusMessage, stuck)}
          </p>
        </div>

        <StatusBadge status={repo.status} />
      </div>

      <Retry repo={repo} name={name} refresh={refresh} focusTo={linkRef} />

      {progress && (
        <div
          role="progressbar"
          aria-label={`Progress for ${name}`}
          aria-valuemin={0}
          aria-valuemax={progress.total}
          aria-valuenow={progress.done}
          aria-valuetext={repo.statusMessage ?? undefined}
          className="h-1 overflow-hidden rounded-full bg-sunken"
        >
          <div
            className="h-full rounded-full bg-action-primary transition-[width] duration-150 motion-reduce:transition-none"
            style={{ width: `${(progress.done / progress.total) * 100}%` }}
          />
        </div>
      )}
    </li>
  );
}

/** The button for a failed repository, and why the last press was refused. */
export function Retry({ repo, name, refresh, focusTo }: {
  repo: Repo;
  name: string;
  refresh: () => Promise<void>;
  focusTo: RefObject<HTMLElement | null>;
}) {
  const [retrying, setRetrying] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onClick() {
    setRetrying(true);
    setError(null);
    const result = await load(
      () => apiFetch(`/repositories/${repo.id}/retry-embedding`, { method: 'POST' }),
      pickAccepted,
    );
    if (!result.ok) setError(result.message);
    // Read again either way: a refusal usually means the status has already moved on.
    await refresh();
    setRetrying(false);
  }

  const showError = error !== null && repo.status !== 'ready';
  if (repo.status !== 'failed' && !showError) return null;

  return (
    <div className="space-y-2">
      {repo.status === 'failed' && (
        <FocusHandoff to={focusTo}>
          <Button size="sm" onClick={onClick} loading={retrying} aria-label={`Try again: ${name}`}>
            Try again
          </Button>
        </FocusHandoff>
      )}
      {showError && (
        <p role="alert" className="flex items-start gap-1.5 text-label break-words text-status-danger-text">
          <CircleAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
          <span className="min-w-0">Couldn&apos;t retry. {error}</span>
        </p>
      )}
    </div>
  );
}

export function StatusBadge({ status }: { status: string }) {
  const [tone, Icon] =
    status === 'ready' ? (['success', CircleCheck] as const)
    : status === 'failed' ? (['danger', CircleX] as const)
    : status === 'pending' ? (['neutral', Clock] as const)
    : (['info', LoaderCircle] as const);
  return (
    <Badge tone={tone} className="self-start">
      <Icon aria-hidden className={`size-3.5 ${Icon === LoaderCircle ? 'animate-spin motion-reduce:animate-none' : ''}`} />
      {status}
    </Badge>
  );
}
