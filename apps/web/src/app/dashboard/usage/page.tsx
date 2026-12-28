'use client';
import { OctagonAlert, TriangleAlert } from 'lucide-react';
import { ErrorState } from '@/components/error';
import { EmptyState } from '@/components/empty';
import { Badge } from '@/components/ui/badge';
import { Skeleton, SkeletonGroup } from '@/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { capState, dailySeries, formatDollars, pickUsage, type Usage } from '@/lib/usage';
import { useLoaded } from '@/lib/use-loaded';
import { UsageChart } from './usage-chart';

const DAYS = 30;
// The API counts back `days` from today and includes both ends.
const PATH = `/workspaces/current/usage?days=${DAYS - 1}`;

export default function UsagePage() {
  const { result, retrying, retry } = useLoaded(PATH, pickUsage);

  return (
    <div className="mx-auto max-w-3xl space-y-6 p-4 sm:p-8">
      <h1 className="text-heading text-primary">Usage</h1>
      {!result ? (
        <SkeletonGroup label="Loading usage" className="space-y-6">
          <Skeleton className="h-16" />
          <Skeleton className="h-48" />
          <Skeleton className="h-32" />
        </SkeletonGroup>
      ) : !result.ok ? (
        <ErrorState title="Couldn't load usage" message={result.message} onRetry={retry} retrying={retrying} />
      ) : (
        <UsageReport usage={result.data} />
      )}
    </div>
  );
}

function UsageReport({ usage: { days, dailyCapUsd } }: { usage: Usage }) {
  const todayKey = new Date().toISOString().slice(0, 10);
  const today = days.find((d) => d.day === todayKey)?.costUsd ?? 0;
  const total = days.reduce((s, d) => s + d.costUsd, 0);
  const requests = days.reduce((s, d) => s + d.requestCount, 0);
  const activeDays = days.filter((d) => d.costUsd > 0).length;
  const state = capState(today, dailyCapUsd);
  const cap = formatDollars(dailyCapUsd);

  return (
    <>
      {state !== 'under' && (
        <div role="status" className="flex items-start gap-2 rounded-card border border-default bg-surface p-3 text-body text-primary">
          {state === 'reached' ? (
            <>
              <OctagonAlert aria-hidden className="mt-0.5 size-4 shrink-0 text-status-danger-text" />
              <span>Daily cap reached ({formatDollars(today)} of {cap}). New chats are paused until the cap resets at midnight UTC.</span>
            </>
          ) : (
            <>
              <TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0 text-status-warning-text" />
              <span>You&apos;ve used {Math.floor((today / dailyCapUsd) * 100)}% of today&apos;s {cap} cap. It resets at midnight UTC.</span>
            </>
          )}
        </div>
      )}

      <dl className="grid gap-y-3 border-y border-subtle py-3 sm:grid-cols-3 sm:gap-x-4">
        <Figure label="Today" value={formatDollars(today)} note={`of ${cap} cap`} />
        <Figure label={`Last ${DAYS} days`} value={formatDollars(total)} note={`${requests} ${requests === 1 ? 'request' : 'requests'}`} />
        <Figure label="Average per active day" value={formatDollars(activeDays > 0 ? total / activeDays : 0)} note={`${activeDays} active ${activeDays === 1 ? 'day' : 'days'}`} />
      </dl>

      {days.length === 0 ? (
        <EmptyState
          title="No usage yet"
          message={`Nothing was spent in the last ${DAYS} days. The daily cap is ${cap} and resets at midnight UTC.`}
        />
      ) : (
        <>
          <UsageChart days={dailySeries(days, todayKey, DAYS)} capUsd={dailyCapUsd} />
          <Table label="Usage by day" density="compact" stickyHeader={false}>
            <TableHeader>
              <TableRow>
                <TableHead>Day (UTC)</TableHead>
                <TableHead numeric>Requests</TableHead>
                <TableHead numeric>Cost</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {[...days].reverse().map((d) => (
                <TableRow key={d.day}>
                  <TableCell>
                    <span className="flex flex-wrap items-center gap-x-2">
                      <span className="whitespace-nowrap tabular-nums">{d.day}</span>
                      {capState(d.costUsd, dailyCapUsd) === 'reached' && (
                        <Badge tone="danger">
                          <OctagonAlert aria-hidden className="size-3.5" />
                          Cap reached
                        </Badge>
                      )}
                    </span>
                  </TableCell>
                  <TableCell numeric>{d.requestCount}</TableCell>
                  <TableCell numeric>{formatDollars(d.costUsd)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </>
      )}
    </>
  );
}

function Figure({ label, value, note }: { label: string; value: string; note: string }) {
  return (
    <div>
      <dt className="text-label text-secondary">{label}</dt>
      <dd className="text-heading text-primary tabular-nums">{value}</dd>
      <dd className="text-caption text-muted">{note}</dd>
    </div>
  );
}
