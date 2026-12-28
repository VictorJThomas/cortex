'use client';
// Pieces the three eval pages share.
import { Info } from 'lucide-react';
import Link from 'next/link';
import { useState, type ReactNode } from 'react';
import { ErrorState } from '@/components/error';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { TableHead } from '@/components/ui/table';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import type { EvalK } from '@cortex/shared/eval-metrics';
import { metricHint, metricLabel, storedName, type Direction, type MetricKey, type Scoring, type View } from '@/lib/evals';

/** What a metric means and what the database calls it. Opens on hover, focus and tap. */
export function MetricHint({ metric, scorings, k }: { metric: MetricKey; scorings: ReadonlySet<Scoring>; k?: EvalK }) {
  const [open, setOpen] = useState(false);
  const label = metricLabel(metric, k);
  return (
    <Tooltip open={open} onOpenChange={setOpen}>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={`About ${label}`}
          // Preventing the default keeps the tooltip from closing on the click or tap that asks for it.
          onPointerDown={(e) => e.preventDefault()}
          onClick={(e) => {
            e.preventDefault();
            setOpen(true);
          }}
          className="focus-ring-inset transition-state inline-grid size-6 shrink-0 cursor-pointer place-items-center rounded-item text-muted hover:text-primary"
        >
          <Info aria-hidden className="size-3.5" />
        </button>
      </TooltipTrigger>
      <TooltipContent className="font-regular">
        {metricHint(metric, k)} {storedName(metric, scorings, k)}
      </TooltipContent>
    </Tooltip>
  );
}

/** Flips the direction of the sorted column, or sorts by a new one. */
export function toggleSort(view: Pick<View, 'sort' | 'dir'>, column: string, first: Direction = 'desc'): Partial<View> {
  if (view.sort !== column) return { sort: column, dir: first };
  return { dir: view.dir === 'asc' ? 'desc' : 'asc' };
}

/** A sortable column header. */
export function SortHead({ label, sorted, onSort, numeric, hint, pinned, className }: {
  label: string;
  /** The direction when this column is the sorted one. */
  sorted: Direction | null;
  onSort: () => void;
  numeric?: boolean;
  hint?: ReactNode;
  pinned?: boolean;
  className?: string;
}) {
  return (
    <TableHead
      numeric={numeric}
      pinned={pinned}
      hint={hint}
      sort={sorted === 'asc' ? 'ascending' : sorted === 'desc' ? 'descending' : 'none'}
      onSort={onSort}
      className={className}
    >
      {label}
    </TableHead>
  );
}

/** A value the run does not hold. */
export function Missing({ label = 'Not recorded' }: { label?: string }) {
  return (
    <>
      <span aria-hidden className="text-muted">—</span>
      <span className="sr-only">{label}</span>
    </>
  );
}

export function Notes({ notes }: { notes: string[] }) {
  if (!notes.length) return null;
  return (
    <ul aria-label="Notes on these figures" className="space-y-1 text-label text-secondary">
      {notes.map((note) => (
        <li key={note} className="flex items-start gap-2">
          <Info aria-hidden className="mt-0.5 size-3.5 shrink-0" />
          <span className="min-w-0 break-words">{note}</span>
        </li>
      ))}
    </ul>
  );
}

/** A request that failed: a missing thing gets the way back, anything else a retry. */
export function LoadFailure({ status, message, what, back, retry, retrying }: {
  status: number | null;
  message: string;
  what: 'run' | 'question' | 'runs';
  back?: { href: string; label: string };
  retry: () => void;
  retrying: boolean;
}) {
  if (status === 404 && back) {
    return (
      <EmptyState
        role="alert"
        variant="no-results"
        title={`This ${what} was not found`}
        description="It may have been deleted, or it belongs to a workspace you are not a member of."
        actions={<Button asChild><Link href={back.href}>{back.label}</Link></Button>}
      />
    );
  }
  return <ErrorState title={`Couldn't load the ${what}`} message={message} onRetry={retry} retrying={retrying} />;
}
