'use client';
import { ArrowLeft, ExternalLink, Info, TriangleAlert } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode, type Ref } from 'react';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { cn } from '@/components/ui/lib/cn';
import { Skeleton, SkeletonGroup } from '@/components/ui/skeleton';
import type { Evidence } from '@/lib/evidence';
import { githubUrl, PAGE_LINES, sourceRows, sourceStart, whyRetrieved, type RepoRef, type SourceFile, type SourceLoader } from './model';

export type SourceTarget = { path: string; startLine: number; endLine: number };

export type SourcePaneProps = {
  /** The lines to show and highlight; null when nothing is selected. Lines 0–0 show the file with no highlight. */
  target: SourceTarget | null;
  /** What to do when nothing is selected. */
  emptyText?: string;
  /** Text to put above a line, by line number. */
  marks?: ReadonlyMap<number, string>;
  /** Controls for the open file, under the back button. */
  tools?: ReactNode;
  /** The retrieved item the target belongs to, when there is one. */
  evidence: Evidence | null;
  /** Why there is none, to say so: the lines were not retrieved, or that is not known. */
  missing?: 'not-returned' | 'not-saved' | 'unknown';
  repo: RepoRef | null;
  loadSource: SourceLoader;
  /** Scrolling to the range only works while the pane is on screen. */
  visible: boolean;
  back: { label: string; onBack: () => void };
  backRef?: Ref<HTMLButtonElement>;
  headingRef?: Ref<HTMLHeadingElement>;
};

export function SourcePane(props: SourcePaneProps) {
  const { target, back, backRef, emptyText = 'Select a citation in the answer, or an item in the map.' } = props;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="border-b border-subtle px-2 py-1.5 md:hidden">
        <Button ref={backRef} variant="ghost" size="sm" icon={<ArrowLeft aria-hidden />} onClick={back.onBack}>
          {back.label}
        </Button>
      </div>
      {props.tools}
      {target ? (
        <FileView key={`${target.path}:${target.startLine}-${target.endLine}`} {...props} target={target} />
      ) : (
        <EmptyState media={null} title="No source selected" headingLevel={2} description={emptyText} />
      )}
    </div>
  );
}

type Result = { key: string; file?: SourceFile | null; failed?: boolean; reason?: string };

function FileView({ target, evidence, missing, repo, loadSource, visible, headingRef, marks }: SourcePaneProps & { target: SourceTarget }) {
  const { path, startLine, endLine } = target;
  const [start, setStart] = useState(() => (startLine ? sourceStart(startLine, endLine) : 1));
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<Result | null>(null);
  const key = `${start}:${attempt}`;
  const scroller = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let cancelled = false;
    loadSource(path, start).then(
      (file) => { if (!cancelled) setResult({ key, file }); },
      (error: unknown) => { if (!cancelled) setResult({ key, failed: true, reason: error instanceof Error ? error.message : undefined }); },
    );
    return () => { cancelled = true; };
  }, [loadSource, path, start, key]);

  const current = result?.key === key ? result : null;
  const file = current?.file;

  useEffect(() => {
    const box = scroller.current;
    const line = box?.querySelector<HTMLElement>('[data-selected]');
    if (visible && box && line) box.scrollTop = line.offsetTop - box.clientHeight / 4;
  }, [file, visible]);

  // The buttons are gone while the next page loads, so focus moves to the path first.
  function turnPage(button: HTMLElement, from: number) {
    button.closest('[data-source-header]')?.querySelector('h2')?.focus();
    setStart(from);
  }

  const ref = file?.commitSha ?? repo?.defaultBranch;
  const why = evidence ? whyRetrieved(evidence) : [];

  return (
    <>
      <div data-source-header className="flex flex-col gap-1.5 border-b border-subtle px-4 py-3">
        <h2 ref={headingRef} tabIndex={-1} className="focus-ring rounded-badge font-mono text-label font-medium break-all text-primary">{path}</h2>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-caption text-secondary">
          {startLine > 0 && (
            <span className="tabular-nums">
              {endLine > startLine ? `Lines ${startLine}–${endLine}` : `Line ${startLine}`}
              {evidence?.symbol ? ` · ${evidence.symbol}` : ''}
            </span>
          )}
          {/* A source that is not on GitHub has no full name. */}
          {repo?.fullName && ref && (
            <a
              href={githubUrl(repo.fullName, ref, path, startLine, endLine).replace(/#L0$/, '')}
              target="_blank"
              rel="noopener noreferrer"
              className="focus-ring inline-flex min-h-6 items-center gap-1 rounded-badge text-accent hover:underline"
            >
              View on GitHub
              <ExternalLink aria-hidden className="size-3.5" />
              <span className="sr-only">(opens in a new tab)</span>
            </a>
          )}
        </div>
        {why.length > 0 && (
          <ul aria-label="Why this was retrieved" className="text-caption break-words text-muted">
            {why.map((line) => <li key={line}>{line}</li>)}
          </ul>
        )}
        {missing === 'not-returned' && <Notice warn>The answer cites these lines, but no search or read returned them.</Notice>}
        {missing === 'not-saved' && <Notice>The evidence for this answer was not saved.</Notice>}
        {missing === 'unknown' && <Notice>The evidence for this answer is not available here.</Notice>}
        {file && file.totalLines === 0 && <Notice>This file has no lines.</Notice>}
        {file && !file.exact && <Notice>Rebuilt from the index; some lines may be missing.</Notice>}
        {file?.recording && <Notice>{file.recording.note}</Notice>}
        {file && (file.truncated || file.start > 1) && (
          <div className="flex flex-wrap items-center gap-2">
            <Notice>Long file: showing lines {file.start}–{file.end} of {file.totalLines}.</Notice>
            <span className="flex gap-1">
              {file.start > 1 && <Button size="sm" onClick={(e) => turnPage(e.currentTarget, Math.max(1, file.start - PAGE_LINES))}>Earlier lines</Button>}
              {file.truncated && <Button size="sm" onClick={(e) => turnPage(e.currentTarget, file.end + 1)}>Later lines</Button>}
            </span>
          </div>
        )}
      </div>

      {!current && (
        <SkeletonGroup label="Loading source" className="flex flex-col gap-2 p-4">
          {[70, 45, 85, 60, 75, 30, 65, 50].map((w, i) => <Skeleton key={i} shape="text" style={{ width: `${w}%` }} />)}
        </SkeletonGroup>
      )}
      {current?.failed && (
        <EmptyState
          variant="error"
          role="alert"
          title="The source could not be loaded"
          description={current.reason}
          headingLevel={3}
          actions={<Button onClick={() => setAttempt((n) => n + 1)}>Try again</Button>}
        />
      )}
      {file === null && <EmptyState media={null} variant="no-results" title="This file is not in the index" headingLevel={3} />}
      {file && (
        <div ref={scroller} tabIndex={0} role="group" aria-label={`Source of ${path}`} className="focus-ring-inset relative min-h-0 flex-1 overflow-auto py-2">
          <ol className="w-max min-w-full font-mono text-label">
            {sourceRows(file.lines, file.gaps).map((row) => {
              if (!('n' in row)) {
                return (
                  <li key={`gap-${row.start}`} className="my-1 border-y border-dashed border-default bg-sunken py-1 pl-16 font-sans text-caption text-secondary">
                    {row.end > row.start ? `Lines ${row.start}–${row.end} are` : `Line ${row.start} is`} not in the {file.recording ? 'recording' : 'index'}
                  </li>
                );
              }
              const selected = row.n >= startLine && row.n <= endLine;
              const mark = marks?.get(row.n);
              const line = (
                <li key={row.n} data-selected={selected || undefined} className={cn('flex', selected && 'bg-accent-subtle')}>
                  <span className={cn('sticky left-0 w-14 shrink-0 border-l-2 pr-3 text-right tabular-nums select-none', selected ? 'border-accent-interactive bg-accent-subtle text-primary' : 'border-transparent bg-surface text-muted')}>
                    {row.n}
                  </span>
                  <code className="pr-4 pl-2 whitespace-pre text-primary">
                    {selected && row.n === Math.max(startLine, file.start) && <span className="sr-only">Selected from here: </span>}
                    {row.text.replace(/\r$/, '') || ' '}
                  </code>
                </li>
              );
              return mark ? [
                <li key={`mark-${row.n}`} className="border-t border-dashed border-default">
                  <span className="sticky left-0 inline-block py-0.5 pl-16 font-sans text-caption text-secondary">{mark}</span>
                </li>,
                line,
              ] : line;
            })}
          </ol>
        </div>
      )}
    </>
  );
}

function Notice({ warn = false, children }: { warn?: boolean; children: ReactNode }) {
  const Icon = warn ? TriangleAlert : Info;
  return (
    <p className={cn('flex items-start gap-1.5 text-caption', warn ? 'text-status-warning-text' : 'text-secondary')}>
      <Icon aria-hidden className="mt-px size-3.5 shrink-0" />
      <span>{children}</span>
    </p>
  );
}
