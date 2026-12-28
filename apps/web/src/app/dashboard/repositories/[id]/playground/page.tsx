'use client';

import { useRef, useState, type RefObject } from 'react';
import { useParams } from 'next/navigation';
import { CircleAlert, SearchX, TriangleAlert } from 'lucide-react';
import { apiFetch } from '@/lib/api';
import { load, type Loaded } from '@/lib/load';
import { useRepoMeta } from '@/lib/use-repo-meta';
import { columnHeading, pickRetrieval, scoreLabel, searchAnnouncement } from '@/lib/retrieval';
import { Breadcrumb } from '@/components/breadcrumb';
import { ErrorState } from '@/components/error';
import { FocusHandoff } from '@/components/focus-handoff';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Select, SelectOption } from '@/components/ui/select';
import { Skeleton, SkeletonGroup } from '@/components/ui/skeleton';

// The modes POST /retrieve accepts, in column order, with their headings.
const MODE_LABEL = { vector: 'Vector', bm25: 'BM25', hybrid: 'Hybrid', full: 'Hybrid + rerank' } as const;

type Mode = keyof typeof MODE_LABEL;
const MODES = Object.keys(MODE_LABEL) as Mode[];

type ModeResult = Loaded<NonNullable<ReturnType<typeof pickRetrieval>>>;

type Search = { query: string; topK: number };

export default function PlaygroundPage() {
  const { id } = useParams<{ id: string }>();
  const repoMeta = useRepoMeta(id);
  const [query, setQuery] = useState('');
  const [topK, setTopK] = useState('5');
  // What was last searched: a retry repeats this, whatever the form holds by then.
  const [submitted, setSubmitted] = useState<Search | null>(null);
  const [results, setResults] = useState<Partial<Record<Mode, ModeResult>>>({});
  const [searching, setSearching] = useState<Mode[]>([]);
  // Counts submissions, so that answers to an earlier one are dropped.
  const generation = useRef(0);
  const resultsRef = useRef<HTMLDivElement>(null);

  async function run(search: Search, mode: Mode) {
    const mine = generation.current;
    setSearching((modes) => [...modes, mode]);
    const result: ModeResult = await load(
      () => apiFetch('/retrieve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ repositoryId: id, ...search, mode, rerank: mode === 'full' }),
      }),
      pickRetrieval,
    );
    if (mine !== generation.current) return;
    setResults((previous) => ({ ...previous, [mode]: result }));
    setSearching((modes) => modes.filter((m) => m !== mode));
  }

  const done = MODES.every((mode) => results[mode]);
  // A new search is under way, as opposed to the retry of one that has answered.
  const loading = !done && searching.length > 0;

  function submit() {
    if (loading || !query.trim()) return;
    const search = { query: query.trim(), topK: Number(topK) };
    generation.current += 1;
    setSubmitted(search);
    setResults({});
    setSearching([]);
    MODES.forEach((mode) => run(search, mode));
  }

  function retry(mode: Mode) {
    if (submitted && !searching.includes(mode)) run(submitted, mode);
  }

  const failures = MODES.flatMap((mode) => {
    const r = results[mode];
    return r && !r.ok ? [r.message] : [];
  });
  const announcement = searchAnnouncement(
    searching.map((mode) => MODE_LABEL[mode]),
    done ? MODES.map((mode) => {
      const r = results[mode];
      return { label: MODE_LABEL[mode], degraded: r?.ok ? r.data.degraded : [] };
    }) : null,
  );

  return (
    <div className="mx-auto max-w-screen-2xl space-y-6 p-4 sm:p-8">
      <div>
        <div className="flex flex-wrap items-center gap-x-2">
          <Breadcrumb href={`/dashboard/repositories/${id}`}>{repoMeta?.displayName ?? 'Repository'}</Breadcrumb>
          <h1 className="text-heading text-primary">Retrieval playground</h1>
        </div>
        <p className="mt-1 text-label text-secondary">Compare the retrieval modes side by side.</p>
      </div>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
        className="flex flex-col gap-3 sm:flex-row sm:items-end"
      >
        <Field label="Query" className="min-w-0 sm:flex-1">
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="e.g. how does route param type inference work"
            maxLength={1000}
            required
          />
        </Field>
        <Field label="Results per mode" className="sm:w-36">
          <Select value={topK} onValueChange={setTopK}>
            {['3', '5', '10'].map((n) => <SelectOption key={n} value={n} label={`Top ${n}`} />)}
          </Select>
        </Field>
        {/* The margin matches the gap Field keeps under its control for an error. */}
        <Button type="submit" variant="primary" loading={loading} className="sm:mb-1.5">Search</Button>
      </form>

      <p role="status" className="sr-only">{announcement}</p>

      <div ref={resultsRef} tabIndex={-1} aria-label="Results" role="group" className="focus-ring rounded-card">
        {!submitted ? (
          <p className="py-16 text-center text-body text-muted">Enter a query above to compare retrieval modes.</p>
        ) : done && failures.length === MODES.length ? (
          <FocusHandoff to={resultsRef}>
            <ErrorState
              title="The search failed"
              message={failures[0]}
              retrying={searching.length > 0}
              onRetry={() => MODES.forEach(retry)}
            />
          </FocusHandoff>
        ) : (
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-4">
            {MODES.map((mode) => (
              <ModeColumn
                key={mode}
                mode={mode}
                result={results[mode]}
                retrying={searching.includes(mode)}
                onRetry={() => retry(mode)}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function ModeColumn({ mode, result, retrying, onRetry }: {
  mode: Mode;
  result?: ModeResult;
  retrying: boolean;
  onRetry: () => void;
}) {
  const headingRef: RefObject<HTMLHeadingElement | null> = useRef(null);
  const degraded = result?.ok ? result.data.degraded : [];
  return (
    <section aria-labelledby={`mode-${mode}`} className="min-w-0 rounded-card border border-subtle bg-surface p-3">
      <div className="mb-3 flex items-baseline justify-between gap-2">
        <h2 ref={headingRef} id={`mode-${mode}`} tabIndex={-1} className="focus-ring rounded-badge text-title text-primary">
          {columnHeading(MODE_LABEL[mode], degraded)}
        </h2>
        {result?.ok && <span className="text-caption text-muted tabular-nums">{result.data.latencyMs} ms</span>}
      </div>

      {degraded.length > 0 && (
        <ul className="mb-3 space-y-1">
          {degraded.map((message) => (
            <li key={message} className="flex items-start gap-1.5 text-label break-words text-status-warning-text">
              <TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
              <span className="min-w-0">{message}</span>
            </li>
          ))}
        </ul>
      )}

      {!result && (
        <SkeletonGroup label={`Searching ${MODE_LABEL[mode]}`} className="space-y-3">
          <Skeleton className="h-24" />
          <Skeleton className="h-24" />
        </SkeletonGroup>
      )}

      {result && !result.ok && (
        <FocusHandoff to={headingRef} className="space-y-2">
          <p role="alert" className="flex items-start gap-1.5 text-label break-words text-status-danger-text">
            <CircleAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
            <span className="min-w-0">{result.message}</span>
          </p>
          <Button size="sm" onClick={onRetry} loading={retrying}>Try again</Button>
        </FocusHandoff>
      )}

      {result?.ok && result.data.results.length === 0 && (
        <p className="flex items-center gap-1.5 text-label text-muted">
          <SearchX aria-hidden className="size-4" />
          No results.
        </p>
      )}

      {result?.ok && (
        <ol className="divide-y divide-subtle">
          {result.data.results.map((chunk, i) => (
            <li key={chunk.id} className="space-y-1 py-3 first:pt-0 last:pb-0">
              <p className="font-mono text-caption break-all text-primary">
                {i + 1}. {chunk.filePath}:{chunk.startLine}-{chunk.endLine}
              </p>
              {chunk.symbolName && (
                <p className="text-caption break-words text-secondary">
                  {chunk.symbolKind}: <span className="font-mono">{chunk.symbolName}</span>
                </p>
              )}
              <p className="text-caption text-muted tabular-nums">
                {scoreLabel(chunk)} {chunk.score.toFixed(3)}
              </p>
              {/* Padding outside the clamp: inside it, the top of the next line would show. */}
              <div className="rounded-item bg-sunken p-2">
                <pre className="line-clamp-7 font-mono text-caption break-words whitespace-pre-wrap text-secondary">
                  {chunk.content.slice(0, 300)}{chunk.content.length > 300 && '…'}
                </pre>
              </div>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
