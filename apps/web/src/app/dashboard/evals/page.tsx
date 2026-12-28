'use client';
import { runKind } from '@cortex/shared/eval-metrics';
import Link from 'next/link';
import { EmptyState } from '@/components/empty';
import { Badge } from '@/components/ui/badge';
import { Field } from '@/components/ui/field';
import { Select, SelectOption } from '@/components/ui/select';
import { Skeleton, SkeletonGroup } from '@/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHeader, TableRow } from '@/components/ui/table';
import {
  coverageOf, coverageText, DEFAULT_K, differences, formatMetric, METRICS, pickRuns, runValues, scoringOf, sortBy, topKOf, type MetricKey, type RunRow,
} from '@/lib/evals';
import { formatDay } from '@/lib/format';
import { repoName } from '@/lib/repo';
import { useLoaded } from '@/lib/use-loaded';
import { LoadFailure, MetricHint, Missing, Notes, SortHead, toggleSort } from './parts';
import { useRememberRunsView, useView } from './use-view';

// In the order they are read: what was found, then how good the answer was, then what it took.
const SCORES: MetricKey[] = ['hit5', 'recall5', 'mrr', 'faithfulness', 'relevance', 'citation'];
const SPENT: MetricKey[] = ['cost', 'p50', 'p95'];
const JUDGED: MetricKey[] = ['faithfulness', 'relevance', 'citation'];
const ALL = 'all';
// The API returns no more than this.
const LIMIT = 50;

export default function EvalsPage() {
  const { result, retrying, retry } = useLoaded('/evals/runs', pickRuns);

  return (
    <div className="mx-auto max-w-7xl space-y-4 p-4 sm:p-8">
      <h1 className="text-heading text-primary">Eval runs</h1>
      {!result ? (
        <SkeletonGroup label="Loading eval runs" className="space-y-3">
          <Skeleton className="h-9 w-64 max-w-full" />
          <Skeleton className="h-48" />
        </SkeletonGroup>
      ) : !result.ok ? (
        <LoadFailure what="runs" status={result.status} message={result.message} retry={retry} retrying={retrying} />
      ) : result.data.length === 0 ? (
        <EmptyState title="No eval runs yet" message="Run your first eval from the CLI to see retrieval and judge metrics here." />
      ) : (
        <Runs rows={result.data} />
      )}
    </div>
  );
}

function setup({ run }: RunRow): string {
  const config = (run.config ?? {}) as { agentModel?: string; mode?: string; topK?: number };
  if (runKind(config) === 'agent') return config.agentModel ?? '';
  return [config.mode, config.topK && `top ${config.topK}`].filter(Boolean).join(', ');
}

function Runs({ rows }: { rows: RunRow[] }) {
  const { view, query, setView } = useView();
  useRememberRunsView(query);
  const repos = [...new Map(rows.map((r) => [r.repo.id, repoName(r.repo)]))];
  // A link may name a repository that has no run in this list.
  const repo = repos.some(([id]) => id === view.repo) ? view.repo : null;
  const shown = repo ? rows.filter((r) => r.repo.id === repo) : rows;
  const sort = view.sort ?? 'date';
  const dir = view.sort ? view.dir : 'desc';
  const sorted = sortBy(
    shown,
    (r) => (sort === 'name' ? r.run.name : sort === 'date' ? r.run.startedAt : runValues(r.run.summary, DEFAULT_K, topKOf(r.run))[sort as MetricKey]),
    dir,
  );
  const scorings = new Set(shown.map((r) => scoringOf(r.run)));
  const sorting = (column: string, first?: 'asc') => ({
    sorted: sort === column ? dir : null,
    onSort: () => setView(toggleSort({ sort, dir }, column, first)),
  });
  const head = (key: MetricKey) => (
    <SortHead
      key={key}
      numeric
      // The longest label would otherwise break into three lines.
      className={key === 'hit5' ? 'min-w-30 px-2' : 'px-2'}
      label={METRICS[key].label}
      hint={<MetricHint metric={key} scorings={scorings} />}
      {...sorting(key)}
    />
  );

  return (
    <>
      <div className="flex flex-wrap items-end gap-x-4 gap-y-2">
        <Field label="Repository" className="w-72 max-w-full">
          <Select value={repo ?? ALL} onValueChange={(value) => setView({ repo: value === ALL ? null : value })}>
            <SelectOption value={ALL} label="All repositories" />
            {repos.map(([id, name]) => <SelectOption key={id} value={id} label={name} />)}
          </Select>
        </Field>
        <p role="status" className="py-1.5 text-label text-secondary tabular-nums">
          {shown.length} of {rows.length} {rows.length === 1 ? 'run' : 'runs'}
        </p>
      </div>
      <Notes
        notes={[
          ...differences(shown),
          ...(rows.length >= LIMIT ? [`Only the ${LIMIT} latest runs are listed.`] : []),
        ]}
      />
      {/* A height of its own, so that the header can stay while the rows scroll. */}
      <Table label="Eval runs" density="compact" regionClassName="max-h-[max(18rem,75dvh)]">
        <TableHeader>
          <TableRow>
            <SortHead pinned label="Run" {...sorting('name', 'asc')} />
            {SCORES.map(head)}
            <SortHead label="Date" className="px-2" {...sorting('date')} />
            {SPENT.map(head)}
          </TableRow>
        </TableHeader>
        <TableBody>
          {sorted.map((row) => <Run key={row.run.id} row={row} />)}
        </TableBody>
      </Table>
    </>
  );
}

function Run({ row }: { row: RunRow }) {
  const { run, dataset, repo } = row;
  const topK = topKOf(run);
  const values = runValues(run.summary, DEFAULT_K, topK);
  const cut = topK !== undefined && topK < DEFAULT_K;
  const { judged } = coverageOf(run);
  const agent = runKind(run.config) === 'agent';
  const cell = (key: MetricKey) => (
    <TableCell key={key} numeric className="px-2 whitespace-nowrap">
      {cut && (key === 'hit5' || key === 'recall5')
        ? <><Missing label="Not measured" /><Caption>{`top-k ${topK}`}</Caption></>
        : formatMetric(key, values[key]) ?? <Missing />}
      {JUDGED.includes(key) && values[key] !== undefined && (
        <Caption>{judged === undefined ? 'judged unknown' : `${judged} judged`}</Caption>
      )}
    </TableCell>
  );
  return (
    <TableRow>
      <TableCell pinned rowHeader className="py-1.5 align-top">
        {/* The width keeps the pinned column under half of a phone screen. */}
        <div className="w-28 break-words sm:w-56">
          <Link href={`/dashboard/evals/${run.id}`} className="focus-ring-inset rounded-badge font-medium text-accent hover:underline">
            {run.name}
          </Link>
          {/* Here, where it is always in view: without it an incomplete run looks complete. */}
          <span className="block text-caption font-medium text-primary tabular-nums">{coverageText(run)}</span>
          <span className="block text-caption text-secondary">{repoName(repo)}</span>
          <span className="block text-caption text-muted">{dataset.name}</span>
          <span className="block text-caption text-muted">{[agent ? 'Agent' : 'Retrieval', setup(row)].filter(Boolean).join(', ')}</span>
          <span className="flex flex-wrap gap-1">
            {scoringOf(run) === 'old' && <Badge>Old scoring</Badge>}
            {!run.summary && <Badge>Unfinished</Badge>}
          </span>
        </div>
      </TableCell>
      {SCORES.map(cell)}
      <TableCell className="px-2 whitespace-nowrap tabular-nums text-secondary">{formatDay(run.startedAt)}</TableCell>
      {SPENT.map(cell)}
    </TableRow>
  );
}

function Caption({ children }: { children: string }) {
  return <span className="block text-caption text-muted">{children}</span>;
}
