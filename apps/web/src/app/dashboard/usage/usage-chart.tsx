import { chartScale, formatDollars, type DayRow } from '@/lib/usage';
import { count } from '@/lib/format';

const shortDay = (day: string) =>
  new Date(day).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

/** Daily cost bars with the cap as a line. The table beside it holds the same numbers. */
export function UsageChart({ days, capUsd }: { days: DayRow[]; capUsd: number }) {
  const scale = chartScale(days.map((d) => d.costUsd), capUsd);
  const used = days.filter((d) => d.costUsd > 0);
  const peak = used.reduce<DayRow | null>((max, d) => (!max || d.costUsd > max.costUsd ? d : max), null);
  const summary = [
    `Daily cost over ${days.length} days, in UTC.`,
    peak ? `Days with cost: ${used.length}. Highest: ${formatDollars(peak.costUsd)} on ${peak.day}.` : 'No cost recorded.',
    capUsd > 0 ? `Daily cap: ${formatDollars(capUsd)}.` : '',
    'The table below lists each day with usage.',
  ].join(' ');

  return (
    <figure>
      <figcaption className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <span className="text-title text-primary">Daily cost (UTC)</span>
        {scale.capRatio !== null && (
          // Named here and not on the line, where a tall bar would be behind the label.
          <span className="flex items-center gap-1.5 text-caption text-secondary tabular-nums">
            <span aria-hidden className="w-4 border-t border-dashed border-strong" />
            Daily cap {formatDollars(capUsd)}
          </span>
        )}
      </figcaption>
      <div role="img" aria-label={summary} className="relative mt-3 h-40">
        <div className="flex h-full gap-px border-b border-default sm:gap-1">
          {days.map((d) => (
            <div
              key={d.day}
              title={`${d.day}: ${formatDollars(d.costUsd)}, ${count(d.requestCount, 'request')}`}
              className="flex h-full min-w-0 flex-1 items-end"
            >
              <div
                className={`w-full rounded-t-mark ${capUsd > 0 && d.costUsd >= capUsd ? 'bg-status-danger' : 'bg-data-1'}`}
                // A small cost still shows: without a minimum it would read as a day off.
                style={{ height: d.costUsd > 0 ? `max(2px, ${scale.ratio(d.costUsd) * 100}%)` : 0 }}
              />
            </div>
          ))}
        </div>
        {scale.capRatio !== null && (
          <div className="absolute inset-x-0 border-t border-dashed border-strong" style={{ bottom: `${scale.capRatio * 100}%` }} />
        )}
      </div>
      <div aria-hidden className="mt-1 flex justify-between text-caption text-secondary tabular-nums">
        {[days[0], days[Math.floor(days.length / 2)], days[days.length - 1]].map((d) => (
          <span key={d.day}>{shortDay(d.day)}</span>
        ))}
      </div>
    </figure>
  );
}
