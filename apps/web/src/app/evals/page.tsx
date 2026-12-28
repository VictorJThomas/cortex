import type { Metadata } from 'next';
import Link from 'next/link';
import { Button } from '@/components/ui/button';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { EVAL_GROUPS, RECORDED_MODELS, type EvalGroup } from '@/lib/eval-figures';

export const metadata: Metadata = {
  title: 'Eval results · Cortex',
  description: 'Recorded eval results of Cortex, each with the run or document it comes from.',
};

const DOCUMENTS = 'https://github.com/VictorJThomas/cortex/blob/release/';

// Public and static: it must never read a session, the API or the database.
export default function PublicEvalsPage() {
  return (
    <main className="min-h-dvh bg-canvas">
      {/* Sign-in lives behind /dashboard. Not prefetched: that would run the session check. */}
      <header className="flex items-center justify-between gap-3 border-b border-subtle px-4 py-2 md:px-6">
        <Link href="/" className="focus-ring inline-flex min-h-6 items-center rounded-badge text-label font-medium text-secondary hover:text-primary">
          Cortex
        </Link>
        <Button asChild variant="ghost" size="sm">
          <Link href="/dashboard" prefetch={false}>Sign in</Link>
        </Button>
      </header>
      <div className="mx-auto flex max-w-6xl flex-col gap-10 px-4 py-6 md:px-6 md:py-10">
        <div className="flex max-w-3xl flex-col gap-3 text-body break-words text-secondary">
          <h1 className="text-heading text-primary">Eval results</h1>
          <p>
            How Cortex did on two sets of questions about public repositories. Every figure here is copied from{' '}
            <Source path="docs/findings.md" />, not computed for this page.
          </p>
          <p className="font-medium text-primary">
            The Hono and FastAPI runs use different agent models. They are not comparable, so they are not ranked against
            each other.
          </p>
          <p>
            <span className="font-medium text-primary">Hit rate at 5</span> is 1 for a question when any expected passage
            is in the top 5 results. The documents called it recall@5.{' '}
            <span className="font-medium text-primary">Recall at 5</span> is the share of the expected passages found
            there; the documents called it Hit@5. <span className="font-medium text-primary">MRR</span> is 1 divided by the
            rank of the first relevant result.
          </p>
          <p>
            {RECORDED_MODELS.text} Source: <Source path={RECORDED_MODELS.source} />.
          </p>
        </div>
        {EVAL_GROUPS.map((group) => <Group key={group.id} group={group} />)}
      </div>
    </main>
  );
}

function Group({ group: { id, title, about, source, rowsAre, columns, rows, caveats } }: { group: EvalGroup }) {
  return (
    <section aria-labelledby={id} className="flex min-w-0 flex-col gap-3">
      <div className="flex max-w-3xl flex-col gap-1">
        <h2 id={id} className="text-title text-primary">{title}</h2>
        <p className="text-label break-words text-secondary">{about}</p>
      </div>
      <Table label={`${title}, table`} density="compact" stickyHeader={false}>
        <TableHeader>
          <TableRow>
            <TableHead pinned>{rowsAre}</TableHead>
            {columns.map((column) => <TableHead key={column} numeric className="px-2">{column}</TableHead>)}
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row) => (
            <TableRow key={row.label}>
              <TableCell pinned rowHeader className="py-1.5">
                {/* The width keeps the pinned column under half of a phone screen. */}
                <div className="w-24 sm:w-44">{row.label}</div>
              </TableCell>
              {row.values.map((value, i) => (
                <TableCell key={columns[i]} numeric className="px-2 whitespace-nowrap">
                  {value === '—'
                    ? <><span aria-hidden className="text-muted">—</span><span className="sr-only">Not recorded</span></>
                    : value}
                </TableCell>
              ))}
            </TableRow>
          ))}
        </TableBody>
      </Table>
      <p className="text-caption text-muted">
        Source: <Source path={source} />
      </p>
      <ul aria-label={`Caveats for ${title}`} className="flex max-w-3xl list-disc flex-col gap-1 pl-4 text-label break-words text-secondary">
        {caveats.map((caveat) => <li key={caveat}>{caveat}</li>)}
      </ul>
    </section>
  );
}

function Source({ path }: { path: string }) {
  return (
    <a
      href={`${DOCUMENTS}${path}`}
      target="_blank"
      rel="noopener noreferrer"
      className="focus-ring rounded-badge font-mono whitespace-nowrap text-accent underline"
    >
      {path}
      <span className="sr-only"> (opens in a new tab)</span>
    </a>
  );
}
