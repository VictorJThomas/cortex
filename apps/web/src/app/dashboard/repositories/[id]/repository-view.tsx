'use client';
import Link from 'next/link';
import { CircleAlert } from 'lucide-react';
import { useSearchParams } from 'next/navigation';
import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { FileTree, rowSelector } from '@/components/repository/file-tree';
import { EmptyState } from '@/components/empty';
import { ErrorState } from '@/components/error';
import { IngestionProgress, type IngestionStatus } from '@/components/ingestion-progress';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { cn } from '@/components/ui/lib/cn';
import { Skeleton, SkeletonGroup } from '@/components/ui/skeleton';
import type { SourceFile, SourceLoader } from '@/components/workspace/model';
import { SourcePane } from '@/components/workspace/source-pane';
import { apiFetch } from '@/lib/api';
import { filterFiles, type TreeFile } from '@/lib/file-tree';
import { count, formatDay } from '@/lib/format';
import { listOf, load } from '@/lib/load';
import { repoName } from '@/lib/repo';
import { chunkMarks, fileError, parseLines, repositorySearch, runEnded, type FileChunk } from '@/lib/repository';
import { useLoaded } from '@/lib/use-loaded';
import { Retry, StatusBadge } from '../../repo-list';
import { pickRepository, type Repository } from './pick-repository';
import { ReembedNotice } from './reembed-notice';

const pickFiles = listOf<TreeFile>('files');
const pickChunks = (body: unknown) => {
  const data = body as { chunks?: FileChunk[]; total?: number } | null;
  return Array.isArray(data?.chunks) ? { chunks: data.chunks, total: data.total ?? data.chunks.length } : undefined;
};

const PHONE = '(max-width: 767.98px)';
// The same text on the server and in the browser, whatever their time zones.

export function RepositoryView({ initial }: { initial: Repository }) {
  const [repo, setRepo] = useState(initial);
  const { id } = repo;
  const name = repoName(repo);
  const indexing = repo.status !== 'ready' && repo.status !== 'failed';
  const heading = useRef<HTMLHeadingElement>(null);

  const merge = useCallback((status: Partial<Repository>) => setRepo((now) => ({ ...now, ...status })), []);
  const reload = useCallback(async () => {
    const result = await load(() => apiFetch(`/repositories/${id}`), pickRepository);
    if (result.ok) setRepo(result.data);
  }, [id]);
  // A run can fail after its sync: the status poll lacks lastSyncedAt, which the header shows.
  const progressed = useCallback((status: IngestionStatus) => {
    merge(status);
    if (status.status === 'failed') reload();
  }, [merge, reload]);

  // The open file and lines live in the URL. The History API updates it without asking the server.
  const params = useSearchParams();
  const path = params.get('path') || null;
  const { startLine, endLine } = parseLines(params.get('lines'));
  const target = useMemo(() => (path ? { path, startLine, endLine } : null), [path, startLine, endLine]);
  // True while the history entry below the open file is the tree, so Back can pop it.
  const pushed = useRef(false);

  const openFile = useCallback((file: string) => {
    const current = new URLSearchParams(window.location.search);
    if (current.get('path') === file) return;
    pushed.current = !current.get('path');
    window.history.pushState(null, '', repositorySearch(current.toString(), { path: file }) || window.location.pathname);
  }, []);

  function closeFile() {
    if (pushed.current) window.history.back();
    else window.history.pushState(null, '', repositorySearch(window.location.search, { path: null }) || window.location.pathname);
    pushed.current = false;
  }

  const [query, setQuery] = useState(() => params.get('q') ?? '');
  // Back and Forward change the URL under the field. Typing does not fire this.
  useEffect(() => {
    const follow = () => setQuery(new URLSearchParams(window.location.search).get('q') ?? '');
    window.addEventListener('popstate', follow);
    return () => window.removeEventListener('popstate', follow);
  }, []);
  const filterField = useRef<HTMLInputElement>(null);
  const filter = useDeferredValue(query.trim());
  function changeQuery(q: string) {
    setQuery(q);
    window.history.replaceState(null, '', repositorySearch(window.location.search, { q }) || window.location.pathname);
  }

  // On a phone the tree and the source are two views, so focus follows the one on screen.
  const tree = useRef<HTMLDivElement>(null);
  const sourceHeading = useRef<HTMLHeadingElement>(null);
  const previous = useRef(path);
  useEffect(() => {
    const before = previous.current;
    previous.current = path;
    if (before === path || !window.matchMedia(PHONE).matches) return;
    if (path) sourceHeading.current?.focus();
    else if (before) (tree.current?.querySelector<HTMLElement>(rowSelector(before)) ?? heading.current)?.focus();
  }, [path]);

  const listing = useLoaded(`/repositories/${id}/tree`, pickFiles);
  const reloadTree = listing.retry;
  // What was last listed stays on screen when a refresh fails.
  const [files, setFiles] = useState<TreeFile[] | null>(null);
  if (listing.result?.ok && listing.result.data !== files) setFiles(listing.result.data);
  const listError = listing.result && !listing.result.ok ? listing.result.message : null;

  // "Try again" goes away when it works, and would leave focus on the body.
  const retried = useRef(false);
  function retryTree() {
    retried.current = true;
    reloadTree();
  }
  useEffect(() => {
    if (!retried.current || !files || listError) return;
    retried.current = false;
    if (document.activeElement === document.body) (filterField.current ?? heading.current)?.focus();
  }, [files, listError]);

  // A ready repository that was ingested again has new files and header data. The open file is
  // in the URL, and stays.
  const seenRun = useRef(repo);
  useEffect(() => {
    const before = seenRun.current;
    seenRun.current = repo;
    if (!runEnded(before, repo)) return;
    reload();
    reloadTree();
  }, [repo, reload, reloadTree]);

  // The list grows while indexing runs, and changes when it ends.
  const seenStatus = useRef(repo.status);
  useEffect(() => {
    if (seenStatus.current !== repo.status) {
      seenStatus.current = repo.status;
      reloadTree();
    }
    if (!indexing) return;
    const timer = setInterval(reloadTree, 10_000);
    return () => clearInterval(timer);
  }, [repo.status, indexing, reloadTree]);

  const shown = useMemo(() => filterFiles(files ?? [], filter), [files, filter]);
  const fileCount = repo.fileCount ?? files?.length;
  const chunkCount = repo.chunkCount ?? files?.reduce((sum, f) => sum + f.chunks, 0);
  const indexedAt = repo.lastSyncedAt ?? repo.indexedAt;

  const loadSource = useCallback<SourceLoader>(async (file, start) => {
    const get = (from: number) => apiFetch(`/repositories/${id}/file?path=${encodeURIComponent(file)}&start=${from}`);
    let res = await get(start);
    // A link can name lines past the end of what was indexed.
    if (res.status === 400 && start > 1) res = await get(1);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(fileError(res.status, await res.json().catch(() => null), res.headers.get('Retry-After')));
    return (await res.json()) as SourceFile;
  }, [id]);
  const source = useMemo(
    () => (repo.githubFullName ? { fullName: repo.githubFullName, defaultBranch: repo.defaultBranch ?? 'main' } : null),
    [repo.githubFullName, repo.defaultBranch],
  );

  const [boundaries, setBoundaries] = useState(false);
  const chunks = useLoaded(boundaries && path ? `/chunks/${id}?path=${encodeURIComponent(path)}` : null, pickChunks);
  const chunkData = boundaries && path && chunks.result?.ok ? chunks.result.data : null;
  const marks = useMemo(() => (chunkData ? chunkMarks(chunkData.chunks) : undefined), [chunkData]);

  return (
    // Too short for its panes (zoom, a small phone on its side), the page scrolls: see their min-height.
    <div data-fill className="flex h-full flex-col">
      <header className="shrink-0 space-y-1 border-b border-subtle px-4 py-2 md:px-6">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <h1 ref={heading} tabIndex={-1} className="focus-ring min-w-0 rounded-badge text-title [overflow-wrap:anywhere] text-primary">{name}</h1>
          <StatusBadge status={repo.status} />
          {repo.status === 'ready' && (
            <div className={cn('flex flex-wrap gap-2 md:ml-auto', path && 'max-md:hidden')}>
              <Button asChild size="sm" variant="ghost"><Link href={`/dashboard/repositories/${id}/playground`}>Playground</Link></Button>
              <Button asChild size="sm" variant="primary"><Link href={`/dashboard/repositories/${id}/chat`}>Ask about this repository</Link></Button>
            </div>
          )}
        </div>
        <p className={cn('text-label tabular-nums text-secondary', path && 'max-md:hidden')}>
          {[
            fileCount !== undefined && count(fileCount, 'file'),
            chunkCount !== undefined && count(chunkCount, 'chunk'),
            indexedAt ? `Last indexed ${formatDay(indexedAt)}` : 'Not indexed yet',
          ].filter(Boolean).join(' · ')}
        </p>
      </header>

      {/* Kept mounted on a phone while a file is open, so that polling goes on. */}
      <div className={cn('max-h-[max(40%,10rem)] shrink-0 overflow-y-auto', path && 'max-md:hidden')}>
        {indexing && (
          <div className="border-b border-subtle px-4 py-2 md:px-6">
            <IngestionProgress compact repositoryId={id} onStatus={progressed} onReady={reload} />
            <p className="mt-1 text-label text-secondary">The file list may be incomplete.</p>
          </div>
        )}
        {repo.status === 'failed' && (
          <div className="space-y-2 border-b border-subtle px-4 py-2 text-label md:px-6">
            <p className="flex items-start gap-1.5 break-words text-status-danger-text">
              <CircleAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
              <span className="min-w-0">Ingestion failed. {repo.statusMessage}</span>
            </p>
            {/* Both ways of the retry-embedding route embed: the indexed text, or after a new ingestion. */}
            {repo.embedEnabled && (
              <p className="text-secondary">Trying again embeds the text. This uses the Voyage account and costs money.</p>
            )}
            <Retry repo={repo} name={name} refresh={reload} focusTo={heading} />
          </div>
        )}
        {repo.status === 'ready' && (
          <div className="px-4 py-2 empty:hidden md:px-6">
            <ReembedNotice id={id} canReembed={repo.canReembed} embedEnabled={repo.embedEnabled} statusMessage={repo.statusMessage} lastError={repo.lastError} onStatus={merge} />
          </div>
        )}
      </div>

      <div className={cn('flex flex-1 flex-col md:grid md:grid-cols-[18rem_minmax(0,1fr)] md:grid-rows-[minmax(0,1fr)] xl:grid-cols-[20rem_minmax(0,1fr)]', path ? 'min-h-112' : 'min-h-80')}>
        <section aria-label="File tree" className={cn('min-h-0 flex-1 flex-col border-subtle md:flex md:border-r', path ? 'hidden' : 'flex')}>
          {files && files.length > 0 && (
            <div className="shrink-0 space-y-1 border-b border-subtle px-3 py-2">
              <Input ref={filterField} type="search" size="md" aria-label="Filter files by name" placeholder="Filter files by name" value={query} onChange={(e) => changeQuery(e.target.value)} />
              <p role="status" className="text-caption tabular-nums text-muted">
                {filter ? `${shown.length.toLocaleString('en-US')} of ${count(files.length, 'file')}` : count(files.length, 'file')}
              </p>
            </div>
          )}
          <div ref={tree} className="min-h-0 flex-1 overflow-y-auto">
            {files && listError && (
              <div role="alert" className="flex flex-wrap items-center gap-2 px-3 py-2 text-label text-status-danger-text">
                <span className="min-w-0 break-words">Couldn&apos;t refresh the file list. {listError}</span>
                <Button size="sm" onClick={retryTree} loading={listing.retrying}>Try again</Button>
              </div>
            )}
            {!files && !listError && (
              <SkeletonGroup label="Loading files" className="flex flex-col gap-3 p-4">
                {[60, 45, 75, 50, 65, 40, 70, 55].map((w, i) => <Skeleton key={i} shape="text" style={{ width: `${w}%` }} />)}
              </SkeletonGroup>
            )}
            {!files && listError && (
              <ErrorState title="The files could not be listed" message={listError} onRetry={retryTree} retrying={listing.retrying} />
            )}
            {files?.length === 0 && (
              <EmptyState
                title={indexing ? 'No files yet' : 'No files'}
                message={indexing ? 'They appear here as they are indexed.'
                  : repo.status === 'failed' ? 'Indexing failed before any file was stored.'
                  : 'This repository has no indexed files.'}
              />
            )}
            {files && files.length > 0 && shown.length === 0 && (
              <EmptyState title="No file matches" message="Try part of a file name, or a path with a slash." action={<Button onClick={() => { changeQuery(''); filterField.current?.focus(); }}>Clear filter</Button>} />
            )}
            {/* Stays mounted with no match, so that the open folders survive the filter. */}
            {files && files.length > 0 && (
              <div hidden={shown.length === 0}><FileTree files={shown} filter={filter} selected={path} onOpen={openFile} /></div>
            )}
          </div>
        </section>

        <section aria-label="Source" className={cn('min-h-0 min-w-0 flex-1 flex-col bg-surface md:flex', path ? 'flex' : 'hidden')}>
          <SourcePane
            target={target}
            evidence={null}
            repo={source}
            loadSource={loadSource}
            visible={path !== null}
            back={{ label: 'Back to files', onBack: closeFile }}
            headingRef={sourceHeading}
            emptyText={files?.length === 0 ? 'There is nothing to show yet.' : 'Select a file in the tree to read it.'}
            marks={marks}
            tools={path && (
                <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-subtle px-4 py-1.5 text-label">
                  <label className="flex min-h-6 cursor-pointer items-center gap-2 text-primary">
                    <input type="checkbox" checked={boundaries} onChange={(e) => setBoundaries(e.target.checked)} className="focus-ring size-4 accent-accent-interactive" />
                    Show chunk boundaries
                  </label>
                  <span role="status" className="text-secondary">
                    {!boundaries ? ''
                      : !chunks.result ? 'Loading chunks…'
                      : !chunks.result.ok ? ''
                      : chunkData && chunkData.total > chunkData.chunks.length ? `The first ${chunkData.chunks.length} of ${count(chunkData.total, 'chunk')} marked`
                      : count(chunkData?.total ?? 0, 'chunk')}
                  </span>
                  {boundaries && chunks.result && !chunks.result.ok && (
                    <span role="alert" className="flex flex-wrap items-center gap-2 text-status-danger-text">
                      Couldn&apos;t load the chunks. {chunks.result.message}
                      <Button size="sm" onClick={chunks.retry} loading={chunks.retrying}>Try again</Button>
                    </span>
                  )}
                </div>
            )}
          />
        </section>
      </div>
    </div>
  );
}
