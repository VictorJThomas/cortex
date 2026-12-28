'use client';
// A retrieval run stores a ranking and no answer: the ranked ranges, beside the source pane.
import { Check, Minus } from 'lucide-react';
import { useRef, useState } from 'react';
import { EmptyState } from '@/components/ui/empty-state';
import { cn } from '@/components/ui/lib/cn';
import type { RepoRef, SourceLoader } from '@/components/workspace/model';
import { SourcePane } from '@/components/workspace/source-pane';
import type { rankingEvidence } from '@/lib/evals';

export function RankingView({ ranking, scored, repo, loadSource }: {
  ranking: ReturnType<typeof rankingEvidence>;
  /** False when the question had nothing to find, so no result can be called relevant. */
  scored: boolean;
  repo: RepoRef | null;
  loadSource: SourceLoader;
}) {
  const [rank, setRank] = useState<number | null>(null);
  const backButton = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLOListElement>(null);
  const selected = ranking.find((r) => r.rank === rank) ?? null;

  function select(next: number) {
    setRank(next);
    // Only shown on a phone, where the list is hidden behind the source.
    requestAnimationFrame(() => backButton.current?.focus());
  }

  function back() {
    const from = rank;
    setRank(null);
    requestAnimationFrame(() => list.current?.querySelector<HTMLButtonElement>(`[data-rank="${from}"]`)?.focus());
  }

  if (!ranking.length) return <EmptyState media={null} title="The search returned no results" />;

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-surface md:flex-row">
      <div
        tabIndex={0}
        role="group"
        aria-label="Ranked results"
        className={cn('focus-ring-inset min-h-0 flex-1 overflow-y-auto px-2 py-3 md:max-w-md', selected && 'max-md:hidden')}
      >
        <ol ref={list} className="flex flex-col gap-1">
          {ranking.map((r) => {
            const pressed = r.rank === rank;
            const Icon = r.relevant ? Check : Minus;
            return (
              <li key={r.rank}>
                <button
                  type="button"
                  data-rank={r.rank}
                  aria-pressed={pressed}
                  onClick={() => select(r.rank)}
                  className={cn(
                    'focus-ring-inset transition-state flex w-full cursor-pointer gap-2 rounded-item px-2 py-1.5 text-left hover:bg-hover',
                    pressed && 'bg-accent-subtle hover:bg-accent-subtle',
                  )}
                >
                  <span className="w-6 shrink-0 text-right text-label text-muted tabular-nums">{r.rank}.</span>
                  <span className="min-w-0 flex-1">
                    <span className="block font-mono text-label break-all text-primary">
                      {r.evidence.path}:{r.evidence.startLine}-{r.evidence.endLine}
                    </span>
                    {scored && (
                      <span className={cn('flex items-center gap-1 text-caption', r.relevant ? 'text-primary' : 'text-secondary')}>
                        <Icon aria-hidden className="size-3.5 shrink-0" />
                        {r.relevant ? 'Relevant' : 'Not relevant'}
                      </span>
                    )}
                  </span>
                </button>
              </li>
            );
          })}
        </ol>
      </div>
      <div className={cn('flex min-h-0 min-w-0 flex-1 flex-col border-subtle md:border-l', !selected && 'max-md:hidden')}>
        {selected ? (
          <SourcePane
            target={selected.evidence}
            evidence={selected.evidence}
            repo={repo}
            loadSource={loadSource}
            visible
            back={{ label: 'Back to results', onBack: back }}
            backRef={backButton}
          />
        ) : (
          // The pane's own empty text points at citations and a map, which this view does not have.
          <EmptyState media={null} title="No source selected" description="Select a result to read its lines." />
        )}
      </div>
    </div>
  );
}
