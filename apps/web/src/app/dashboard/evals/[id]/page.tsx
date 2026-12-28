'use client';
import { runKind, type EvalK } from '@cortex/shared/eval-metrics';
import { Check, CircleDashed, TriangleAlert, X } from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useRef, type ReactNode } from 'react';
import { Breadcrumb } from '@/components/breadcrumb';
import { FocusHandoff } from '@/components/focus-handoff';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Select, SelectOption } from '@/components/ui/select';
import { Skeleton, SkeletonGroup } from '@/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import {
  coverageOf, DEFAULT_K, fieldToThreshold, filterQuestions, formatMetric, isPercent, matchCount, metricLabel, metricsPresent, pickRun,
  questionValues, runValues, scoringOf, sortBy, tally, thresholdOf, thresholdToField, topKOf, unresolvedOf,
  type MetricKey, type Question, type RunData, type Scoring,
} from '@/lib/evals';
import { curveOf, cutOff } from '@/lib/eval-curve';
import { count, formatDay } from '@/lib/format';
import { repoName } from '@/lib/repo';
import { useLoaded } from '@/lib/use-loaded';
import { LoadFailure, MetricHint, Missing, Notes, SortHead, toggleSort } from '../parts';
import { useDraft, useRunsHref, useView } from '../use-view';
import { CurveSection } from './curve';

// The ones read at k.
const AT_K: MetricKey[] = ['hit5', 'recall5'];
// The ones a threshold makes sense for.
const SCORES: MetricKey[] = ['hit5', 'recall5', 'mrr', 'faithfulness', 'relevance', 'citation'];
const ANY = 'any';

export default function RunPage() {
  const { id } = useParams<{ id: string }>();
  const runsHref = useRunsHref();
  const { result, retrying, retry } = useLoaded(`/evals/runs/${encodeURIComponent(id)}`, pickRun);

  return (
    <div className="mx-auto max-w-7xl space-y-4 p-4 sm:p-8">
      <div className="flex flex-wrap items-center gap-x-2">
        <Breadcrumb href={runsHref}>Eval runs</Breadcrumb>
        <h1 className="min-w-0 text-heading break-words text-primary">{result?.ok ? result.data.run.name : 'Run'}</h1>
      </div>
      {!result ? (
        <SkeletonGroup label="Loading the run" className="space-y-3">
          <Skeleton shape="text" className="w-64 max-w-full" />
          <Skeleton className="h-16" />
          <Skeleton className="h-64" />
        </SkeletonGroup>
      ) : !result.ok ? (
        <LoadFailure
          what="run"
          status={result.status}
          message={result.message}
          back={{ href: runsHref, label: 'Back to eval runs' }}
          retry={retry}
          retrying={retrying}
        />
      ) : (
        <Run data={result.data} />
      )}
    </div>
  );
}

function Run({ data: { run, repository, results } }: { data: RunData }) {
  const { view, query, setView } = useView();
  const scoring = scoringOf(run);
  const scorings = new Set<Scoring>([scoring]);
  const kind = runKind(run.config);
  const config = (run.config ?? {}) as { agentModel?: string; mode?: string; topK?: number };
  const meta = [
    repoName(repository),
    kind === 'retrieval' ? 'Retrieval run' : 'Agent run',
    kind === 'agent' ? config.agentModel : [config.mode, config.topK && `top ${config.topK}`].filter(Boolean).join(', '),
    formatDay(run.startedAt),
    run.gitSha && `git ${run.gitSha.slice(0, 7)}`,
  ].filter(Boolean);

  const numbered = results.map((question, i) => ({ ...question, number: i + 1 }));
  const curve = curveOf(run);
  // Only a k the run stored: a link may ask an agent run, or an old one, for another.
  const k = view.k && (curve?.ks.includes(view.k) || curve?.unmeasured.includes(view.k)) ? view.k : DEFAULT_K;
  const topK = topKOf(run);
  const measured = topK === undefined || k <= topK;
  const present = metricsPresent(results.map((q) => questionValues(q.result, k)));
  const scores = present.filter((key) => SCORES.includes(key) && (measured || !AT_K.includes(key)));
  // A link may ask for a metric this run does not hold.
  const metric = view.metric && scores.includes(view.metric) ? view.metric : null;
  const threshold = metric ? thresholdOf(metric, view.below) : { value: null, error: null };
  const filtered = filterQuestions(numbered, { q: view.q, metric, below: threshold.value }, k) as typeof numbered;
  const sort = view.sort ?? 'question';
  const dir = view.sort ? view.dir : 'asc';
  const shown = sortBy(
    filtered,
    (q) => (sort === 'question' ? q.number : questionValues(q.result, k, topK)[sort as MetricKey]),
    dir,
  );
  const sorting = (column: string, first?: 'asc') => ({
    sorted: sort === column ? dir : null,
    onSort: () => setView(toggleSort({ sort, dir }, column, first)),
  });
  const withoutValue = metric && threshold.value !== null
    ? results.filter((q) => questionValues(q.result, k)[metric] === undefined).length
    : 0;

  const { completed, failed } = coverageOf(run);
  const notes = [
    ...(measured ? [] : [`Hit rate and recall at ${k} are not measured: ${cutOff(topK!)}.`]),
    ...(scoring === 'old'
      ? ['This run used the older scoring: it counted chunks instead of passages, and scored a question without expected passages as a miss.']
      : []),
    ...(scoring === 'old' && (config.mode === 'hybrid' || (run.config as { retrievalMode?: string })?.retrievalMode === 'hybrid')
      ? ['It was configured as "hybrid", which then meant full-text and vector search. It now means BM25 and vector search.']
      : []),
    ...(!run.summary ? ['This run has no summary: it did not finish. The questions below are the ones it stored.'] : []),
    ...(failed
      ? [`${failed} ${failed === 1 ? 'question' : 'questions'} failed: no result was stored, so they are not listed and not in the means.`]
      : []),
    ...(completed !== undefined && completed !== results.length
      ? [`The summary covers ${count(completed, 'question')} and ${results.length} ${results.length === 1 ? 'is' : 'are'} stored.`]
      : []),
  ];

  const searchRef = useRef<HTMLDivElement>(null);
  const filtering = view.q !== '' || metric !== null;
  const clear = () => setView({ q: '', metric: null, below: null });

  if (results.length === 0) {
    return (
      <>
        <p className="text-label text-secondary">{meta.join(' · ')}</p>
        <Notes notes={notes} />
        <EmptyState media={null} title="This run has no results" description="No question was answered and stored." />
      </>
    );
  }

  return (
    <>
      <p className="text-label break-words text-secondary">{meta.join(' · ')}</p>
      <Summary data={{ run, repository, results }} k={k} scorings={scorings} misses={metric === 'hit5' && threshold.value === 1}
        onMisses={(on) => setView(on ? { q: '', metric: 'hit5', below: '1' } : { metric: null, below: null })} />
      <Notes notes={notes} />

      <CurveSection run={run} repositoryId={repository.id} curve={curve} k={k} />

      {/* Aligned at the top: an error under one box must not move the others. */}
      <div ref={searchRef} tabIndex={-1} className="flex flex-wrap items-start gap-x-3 gap-y-2 focus:outline-transparent">
        <SearchField value={view.q} onChange={(q) => setView({ q })} />
        {scores.length > 0 && (
          <>
            <Field label="Metric" className="w-48 max-w-full">
              <Select
                value={metric ?? ANY}
                onValueChange={(value) =>
                  setView(value === ANY ? { metric: null, below: null } : { metric: value as MetricKey, below: '1' })}
              >
                <SelectOption value={ANY} label="Any metric" />
                {scores.map((key) => <SelectOption key={key} value={key} label={metricLabel(key, k)} />)}
              </Select>
            </Field>
            <BelowField key={metric ?? ANY} metric={metric} value={view.below} error={threshold.error} onChange={(below) => setView({ below })} />
          </>
        )}
        {filtering && (
          <FocusHandoff to={searchRef} className="mt-6">
            <Button variant="ghost" onClick={clear}>Clear filters</Button>
          </FocusHandoff>
        )}
      </div>

      <p role="status" className="text-label text-secondary tabular-nums">
        {threshold.error && 'Threshold not applied. '}
        {metric && view.below === null && 'No threshold set. '}
        {matchCount(shown.length, results.length)}
        {withoutValue > 0 && `. ${withoutValue} without a value for this metric ${withoutValue === 1 ? 'is' : 'are'} not listed.`}
      </p>

      {shown.length === 0 ? (
        <EmptyState variant="no-results" title="No question matches" description="Change the search or the threshold." />
      ) : (
        // A height of its own, so that the header can stay while the rows scroll.
        <Table label="Questions" density="compact" regionClassName="max-h-[max(18rem,75dvh)]">
          <TableHeader>
            <TableRow>
              <SortHead pinned label="Question" {...sorting('question', 'asc')} />
              {present.map((key) => (
                <SortHead
                  key={key}
                  numeric
                  className={key === 'hit5' ? 'min-w-30 px-2' : 'px-2'}
                  label={key === 'cost' ? 'Cost' : metricLabel(key, k)}
                  hint={SCORES.includes(key) ? <MetricHint metric={key} scorings={scorings} k={k} /> : undefined}
                  {...sorting(key)}
                />
              ))}
              {present.length === 0 && <TableHead>Scores</TableHead>}
            </TableRow>
          </TableHeader>
          <TableBody>
            {shown.map((q) => (
              <Row key={q.result.id} question={q} number={q.number} k={k} topK={topK} present={present} href={`/dashboard/evals/${run.id}/${q.result.id}${query}`} />
            ))}
          </TableBody>
        </Table>
      )}
    </>
  );
}

function SearchField({ value, onChange }: { value: string; onChange: (q: string) => void }) {
  const [text, setText] = useDraft(value, (t) => t, (v) => v);
  return (
    <Field label="Search questions" className="w-72 max-w-full">
      <Input
        type="search"
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          onChange(e.target.value);
        }}
      />
    </Field>
  );
}

function BelowField({ metric, value, error, onChange }: {
  metric: MetricKey | null;
  value: string | null;
  error: string | null;
  onChange: (below: string | null) => void;
}) {
  const [text, setText] = useDraft(
    value,
    (typed) => (metric ? fieldToThreshold(metric, typed) : null),
    (raw) => (metric ? thresholdToField(metric, raw) : ''),
  );
  return (
    <Field label={metric && isPercent(metric) ? 'Below (%)' : 'Below (0 to 1)'} error={error} className="w-36">
      <Input
        inputMode="decimal"
        numeric
        value={metric ? text : ''}
        unavailableReason={metric ? undefined : 'Choose a metric first'}
        onChange={(e) => {
          setText(e.target.value);
          if (metric) onChange(fieldToThreshold(metric, e.target.value));
        }}
      />
    </Field>
  );
}

function Summary({ data: { run, results }, k, scorings, misses, onMisses }: {
  data: RunData;
  k: EvalK;
  scorings: ReadonlySet<Scoring>;
  misses: boolean;
  onMisses: (on: boolean) => void;
}) {
  const counts = tally(results, k);
  const values = runValues(run.summary, k);
  const topK = topKOf(run);
  const measured = topK === undefined || k <= topK;
  const coverage = coverageOf(run);
  const total = coverage.total ?? 'unknown';
  const stored = (run.summary ?? {}) as { unresolved_anchors?: number };
  const perQuestion = results.map((q) => unresolvedOf(q.result.retrievalMetrics)).filter((u) => u !== null);
  const unresolved = stored.unresolved_anchors
    ?? (perQuestion.length ? perQuestion.reduce((sum, u) => sum + u.anchors.length, 0) : undefined);
  // The older scoring counted a question it could not score as a miss, so its rows cannot tell.
  const unscored = coverage.unscored ?? (scorings.has('old') ? 'unknown' : counts.unscored);
  const shown = (['hit5', 'recall5', 'mrr', 'faithfulness', 'relevance', 'citation', 'p50', 'p95', 'cost'] as const)
    .filter((key) => values[key] !== undefined);
  const scored = measured ? counts.hits + counts.misses : 0;
  const judged = coverage.judged === undefined
    ? 'judged unknown'
    : `${coverage.judged} of ${coverage.completed ?? results.length} judged`;

  return (
    <section aria-label="Summary" className="border-y border-subtle py-3">
      <dl className="flex flex-wrap gap-x-6 gap-y-3">
        {run.summary
          ? <Figure label="Completed">{coverage.completed ?? 'unknown'} of {total}</Figure>
          : <Figure label="Stored so far">{results.length} of {total}</Figure>}
        {/* A retrieval run is stored only when every question ran. */}
        {runKind(run.config) === 'agent' && <Figure label="Failed">{coverage.failed ?? 'unknown'}</Figure>}
        {unscored !== 0 && <Figure label="Not scored">{unscored}</Figure>}
        {shown.map((key) => (
          <Figure
            key={key}
            label={metricLabel(key, k)}
            hint={<MetricHint metric={key} scorings={scorings} k={k} />}
            note={key === 'faithfulness' || key === 'relevance' || key === 'citation' ? judged
              : !measured && AT_K.includes(key) ? `top-k ${topK}` : undefined}
          >
            {!measured && AT_K.includes(key) ? 'Not measured' : formatMetric(key, values[key])}
          </Figure>
        ))}
        {scored > 0 && <Figure label={`Misses at ${k}`}>{counts.misses} of {scored}</Figure>}
        {unresolved !== undefined && <Figure label="Unresolved anchors">{unresolved}</Figure>}
      </dl>
      {measured && counts.misses > 0 && (
        <Button size="sm" className="mt-3" onClick={() => onMisses(!misses)}>
          {misses ? 'Show all questions' : `Show ${counts.misses} ${counts.misses === 1 ? 'miss' : 'misses'}`}
        </Button>
      )}
    </section>
  );
}

function Figure({ label, hint, note, children }: { label: string; hint?: ReactNode; note?: string; children: ReactNode }) {
  return (
    <div>
      <dt className="flex min-h-6 items-center gap-0.5 text-label text-secondary">{label}{hint}</dt>
      <dd className="text-title text-primary tabular-nums">{children}</dd>
      {note && <dd className="text-caption text-muted tabular-nums">{note}</dd>}
    </div>
  );
}

function Row({ question: { result, example }, number, k, topK, present, href }: {
  question: Question;
  number: number;
  k: EvalK;
  topK: number | undefined;
  present: MetricKey[];
  href: string;
}) {
  const values = questionValues(result, k, topK);
  const measured = topK === undefined || k <= topK;
  const anchors = unresolvedOf(result.retrievalMetrics)?.anchors.length ?? 0;
  return (
    <TableRow>
      <TableCell pinned rowHeader className="py-1.5 sm:w-full">
        {/* On a phone the width keeps the pinned column under half the screen; wider, it takes what is free. */}
        <div className="w-28 sm:w-auto sm:min-w-64">
          <Link href={href} className="focus-ring-inset flex min-h-6 items-center gap-2 rounded-badge text-primary hover:underline">
            <span className="shrink-0 text-muted tabular-nums">{number}.</span>
            {/* Anywhere, not break-word: a long identifier must not set the width of the column. */}
            <span className="line-clamp-4 min-w-0 wrap-anywhere sm:line-clamp-3">{example.question}</span>
          </Link>
          {anchors > 0 && (
            <span className="flex items-start gap-1 text-caption text-status-warning-text">
              <TriangleAlert aria-hidden className="mt-px size-3.5 shrink-0" />
              {anchors} unresolved {anchors === 1 ? 'anchor' : 'anchors'}
            </span>
          )}
        </div>
      </TableCell>
      {present.map((key) => (
        <TableCell key={key} numeric className="px-2 whitespace-nowrap">
          {!measured && AT_K.includes(key) ? <Missing label="Not measured" />
            : key === 'hit5' ? <Hit value={values.hit5} /> : formatMetric(key, values[key]) ?? <Missing />}
        </TableCell>
      ))}
      {present.length === 0 && <TableCell className="text-secondary">Not scored</TableCell>}
    </TableRow>
  );
}

function Hit({ value }: { value: number | undefined }) {
  const [Icon, word, color] = value === undefined
    ? [CircleDashed, 'Not scored', 'text-muted'] as const
    : value > 0
      ? [Check, 'Hit', 'text-status-success-text'] as const
      : [X, 'Miss', 'text-status-danger-text'] as const;
  return (
    <span className="inline-flex items-center gap-1">
      <Icon aria-hidden className={`size-3.5 shrink-0 ${color}`} />
      {word}
    </span>
  );
}
