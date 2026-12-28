import type { Recording } from '@cortex/shared/demo-recording';
import type { Metadata } from 'next';
import Link from 'next/link';
import { Button } from '@/components/ui/button';
import { LICENSES, SITE_URL } from '@/lib/demo';
import { formatCost } from '@/lib/pricing';
import { DemoWorkspace } from './demo-workspace';

const HEADING = 'See which code an answer came from';

export function demoMetadata(title: string, path: string): Metadata {
  const description = 'A recorded answer about a public repository, with the code it came from. No sign-in.';
  return { metadataBase: new URL(SITE_URL), title, description, alternates: { canonical: path } };
}

/** Gives its height to the map or the source on a phone. */
const ANSWER_ONLY = 'max-md:group-data-[pane=map]/demo:hidden max-md:group-data-[pane=source]/demo:hidden';

const date = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

/** `next`: the page of the following question, when there is more than one. */
export function DemoPage({ recording, next }: { recording: Recording; next?: string }) {
  const { fullName, commitSha } = recording.repository;
  const license = LICENSES[fullName];

  // Sign-in lives behind /dashboard. Not prefetched: that would run the session check.
  const header = (
    <header className="flex shrink-0 flex-col gap-1.5 border-b border-subtle bg-canvas px-4 py-2 md:px-6 md:py-3">
      <div className="flex items-center justify-between gap-3">
        <p className="text-label font-medium text-secondary">Cortex</p>
        <div className="flex gap-1">
          <Button asChild variant="ghost" size="sm">
            <Link href="/evals">Eval results</Link>
          </Button>
          <Button asChild variant="ghost" size="sm">
            <Link href="/dashboard" prefetch={false}>Sign in</Link>
          </Button>
        </div>
      </div>
      {recording.synthetic && (
        <p className="text-label font-medium text-status-warning-text">Synthetic test data: this was not recorded.</p>
      )}
      <h1 className="text-title text-primary md:text-heading">{HEADING}</h1>
      <p className={`max-w-3xl text-label text-secondary ${ANSWER_ONLY}`}>
        Cortex answers questions about a repository and shows the evidence it used. This is a recorded answer about{' '}
        {license.project}. Select a citation to follow it.
      </p>
      <div className={`flex flex-wrap gap-2 ${ANSWER_ONLY}`}>
        {next && (
          <Button asChild variant="primary" size="sm">
            <Link href={next}>Try another question</Link>
          </Button>
        )}
        <Button asChild size="sm">
          <Link href="/dashboard" prefetch={false}>Ask about your own repository</Link>
        </Button>
      </div>
      <ul aria-label="About this recording" className="flex flex-wrap items-center gap-x-3 text-caption tabular-nums text-muted">
        <li>Recorded <time dateTime={recording.recordedAt}>{date.format(new Date(recording.recordedAt))}</time></li>
        <li><span className="sr-only">Model: </span>{recording.model}</li>
        <li><span className="sr-only">Cost: </span>{formatCost(recording.costUsd)}</li>
        <li><span className="sr-only">Time: </span>{(recording.latencyMs / 1000).toFixed(1)} s</li>
        <li>
          Source excerpts from {fullName} at{' '}
          <a
            href={`https://github.com/${fullName}/tree/${commitSha}`}
            target="_blank"
            rel="noopener noreferrer"
            className="focus-ring inline-flex min-h-6 items-center rounded-badge font-mono text-accent hover:underline"
          >
            <span className="sr-only">commit </span>
            {commitSha.slice(0, 7)}
            <span className="sr-only"> (opens in a new tab)</span>
          </a>
        </li>
      </ul>
      {recording.struggled && (
        <p className="max-w-3xl text-label break-words text-primary">
          <span className="font-medium">Where Cortex struggled:</span> {recording.struggled}
        </p>
      )}
      <details className="text-caption text-secondary">
        <summary className="focus-ring min-h-6 w-fit cursor-pointer rounded-badge py-1">
          Source excerpts from {license.project}: {license.name}
        </summary>
        <div
          tabIndex={0}
          role="group"
          aria-label={`${license.project} license`}
          className="focus-ring-inset flex max-h-32 max-w-3xl flex-col gap-2 overflow-y-auto py-1"
        >
          <p>{license.copyright}</p>
          {license.terms.map((term) => <p key={term}>{term}</p>)}
        </div>
      </details>
    </header>
  );

  return (
    // Short screens scroll the page: below this height the panes would be too small to read.
    <main className="flex h-dvh min-h-144 flex-col">
      <DemoWorkspace key={recording.slug} recording={recording} header={header} />
    </main>
  );
}
