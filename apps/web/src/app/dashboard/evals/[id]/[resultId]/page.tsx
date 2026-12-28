'use client';
import { runKind } from '@cortex/shared/eval-metrics';
import { useParams, useSearchParams } from 'next/navigation';
import { useCallback, useMemo, useReducer, type ReactNode } from 'react';
import { Breadcrumb } from '@/components/breadcrumb';
import { EmptyState } from '@/components/ui/empty-state';
import { Skeleton, SkeletonGroup } from '@/components/ui/skeleton';
import { AnswerWorkspace } from '@/components/workspace/answer-workspace';
import { savedInterruption, savedReason, type RepoRef, type SourceFile, type SourceLoader } from '@/components/workspace/model';
import { initialSelection, selectionReducer } from '@/components/workspace/selection';
import { apiFetch } from '@/lib/api';
import {
  DEFAULT_K, formatMetric, METRICS, pickQuestion, questionValues, rankingEvidence, readView, scoringOf, topKOf,
  unresolvedOf, viewQuery,
  type MetricKey, type QuestionData,
} from '@/lib/evals';
import { cutOff } from '@/lib/eval-curve';
import { evidenceFromToolCalls, toolCallsFromTrace } from '@/lib/evidence';
import { fileError } from '@/lib/repository';
import type { ChatMessage } from '@/lib/use-cortex-chat';
import { useLoaded } from '@/lib/use-loaded';
import { LoadFailure, MetricHint, Notes } from '../../parts';
import { RankingView } from './ranking-view';

const SHOWN: MetricKey[] = ['hit5', 'recall5', 'mrr', 'faithfulness', 'relevance', 'citation', 'latency', 'cost'];

export default function QuestionPage() {
  const { id, resultId } = useParams<{ id: string; resultId: string }>();
  // The table's filters, so that the way back shows the same rows.
  const runHref = `/dashboard/evals/${encodeURIComponent(id)}${viewQuery(readView(useSearchParams()))}`;
  const { result, retrying, retry } = useLoaded(
    `/evals/runs/${encodeURIComponent(id)}/results/${encodeURIComponent(resultId)}`,
    pickQuestion,
  );

  if (result?.ok) return <Question data={result.data} runHref={runHref} />;

  return (
    <div className="mx-auto max-w-5xl space-y-4 p-4 sm:p-8">
      <div className="flex flex-wrap items-center gap-x-2">
        <Breadcrumb href={runHref}>Run</Breadcrumb>
        <h1 className="text-heading text-primary">Question</h1>
      </div>
      {!result ? (
        <SkeletonGroup label="Loading the question" className="space-y-3">
          <Skeleton shape="text" className="h-5 w-3/5" />
          <Skeleton className="h-24" />
          <Skeleton className="h-64" />
        </SkeletonGroup>
      ) : (
        <LoadFailure
          what="question"
          status={result.status}
          message={result.message}
          back={{ href: runHref, label: 'Back to the run' }}
          retry={retry}
          retrying={retrying}
        />
      )}
    </div>
  );
}

function Question({ data: { run, result, example, repository }, runHref }: { data: QuestionData; runHref: string }) {
  const [selection, dispatch] = useReducer(selectionReducer, initialSelection);
  const kind = runKind(run.config);
  const values = questionValues(result);
  const unresolved = unresolvedOf(result.retrievalMetrics);
  const scorings = new Set([scoringOf(run)]);
  const scored = values.hit5 !== undefined;
  const topK = topKOf(run);
  const cut = topK !== undefined && topK < DEFAULT_K;
  const shown = SHOWN.filter((key) => values[key] !== undefined && !(cut && (key === 'hit5' || key === 'recall5')));
  const repo: RepoRef | null = repository.githubFullName
    ? { fullName: repository.githubFullName, defaultBranch: repository.defaultBranch ?? 'main' }
    : null;

  const loadSource = useCallback<SourceLoader>(async (path, start) => {
    const get = (from: number) => apiFetch(`/repositories/${repository.id}/file?path=${encodeURIComponent(path)}&start=${from}`);
    let res = await get(start);
    // A citation can name lines past the end of what was indexed.
    if (res.status === 400 && start > 1) res = await get(1);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(fileError(res.status, await res.json().catch(() => null), res.headers.get('Retry-After')));
    return (await res.json()) as SourceFile;
  }, [repository.id]);

  const { messages, evidence } = useMemo(() => {
    const toolCalls = toolCallsFromTrace(result.trace);
    const messages: ChatMessage[] = [
      { id: 'question', role: 'user', content: example.question },
      { id: result.id, role: 'assistant', content: result.answer ?? '', toolCalls, interrupted: savedInterruption('complete', result.trace), reason: savedReason(result.trace) },
    ];
    return { messages, evidence: { [result.id]: evidenceFromToolCalls(toolCalls ?? []) } };
  }, [result, example.question]);

  const notes = [
    ...(cut ? [`Hit rate and recall at ${DEFAULT_K} are not measured: ${cutOff(topK)}.`] : []),
    ...(values.hit5 === undefined ? ['This question was not scored for retrieval.'] : []),
    ...(unresolved?.anchors.map(
      (a) => `Unresolved anchor${a.reason ? ` (${a.reason})` : ''} in ${a.path}: “${a.quote.length > 120 ? `${a.quote.slice(0, 120)}…` : a.quote}”`,
    ) ?? []),
    ...(unresolved?.missingChunks
      ? [`${unresolved.missingChunks} expected ${unresolved.missingChunks === 1 ? 'chunk was' : 'chunks were'} no longer indexed.`]
      : []),
  ];

  const header = (
    <div className="flex shrink-0 flex-col gap-1 border-b border-subtle px-4 py-2 md:px-6">
      <div className="flex flex-wrap items-center gap-x-2">
        <Breadcrumb href={runHref}>{run.name}</Breadcrumb>
        <h1 className="text-title">Question</h1>
      </div>
      <dl className="flex flex-wrap items-center gap-x-4 text-caption">
        {shown.map((key) => (
          <div key={key} className="flex items-center gap-1">
            <dt className="text-secondary">{key === 'cost' ? 'Cost' : METRICS[key].label}</dt>
            <dd className="text-primary tabular-nums">
              {key === 'hit5' ? (values.hit5! > 0 ? 'Hit' : 'Miss') : formatMetric(key, values[key])}
            </dd>
            {(key === 'hit5' || key === 'recall5') && <MetricHint metric={key} scorings={scorings} />}
          </div>
        ))}
      </dl>
      <p className="text-caption text-muted">Source is read from the current index, which may differ from what the run saw.</p>
    </div>
  );
  const noteList = notes.length > 0 && <Notes notes={notes} />;

  const plain = (children: ReactNode) => (
    <div data-fill className="flex h-full min-h-0 flex-col">
      {header}
      {children}
    </div>
  );

  if (kind === 'retrieval') {
    return plain(
      <>
        <div className="max-h-32 shrink-0 space-y-2 overflow-y-auto border-b border-subtle px-4 py-3 md:px-6" tabIndex={0} role="group" aria-label="Question and notes">
          <h2 className="text-title break-words text-primary">{example.question}</h2>
          {noteList}
        </div>
        <RankingView ranking={rankingEvidence(result.trace)} scored={scored} repo={repo} loadSource={loadSource} />
      </>,
    );
  }

  // Without a trace the workspace would say the agent did not search, which nothing shows.
  if (!Array.isArray(result.trace) || result.trace.length === 0) {
    return plain(
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 md:px-6" tabIndex={0} role="group" aria-label="Question and answer">
        <div className="mx-auto max-w-2xl space-y-4">
          <h2 className="text-title break-words text-primary">{example.question}</h2>
          {result.answer && <p className="text-reading break-words whitespace-pre-wrap text-primary">{result.answer}</p>}
          {noteList}
          <EmptyState media={null} title="No trace was stored" description="The run kept no search steps for this question, so there is no evidence to show." headingLevel={3} />
        </div>
      </div>,
    );
  }

  return (
    <AnswerWorkspace
      header={header}
      messages={messages}
      evidence={evidence}
      selection={selection}
      dispatch={dispatch}
      repo={repo}
      loadSource={loadSource}
      notice={noteList}
      startAtTop
    />
  );
}
