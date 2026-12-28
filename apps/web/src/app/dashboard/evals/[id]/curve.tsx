'use client';
// A retrieval run's metrics at each k: plain SVG, a table of the same numbers, and up to
// one more run beside it. Colour and the label name the metric; line and point shape the run.
import { EVAL_KS, runKind, type EvalK } from '@cortex/shared/eval-metrics';
import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { Select, SelectOption } from '@/components/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { coincidences, comparableRuns, curveOf, meansOver, missingFrom, runLabel, spreadLabels, type Curve, type CurveKey } from '@/lib/eval-curve';
import { DEFAULT_K, differences, pickRuns, type Run } from '@/lib/evals';
import { useLoaded } from '@/lib/use-loaded';
import { Missing, Notes } from '../parts';
import { useView } from '../use-view';

const NONE = 'none';
const COLORS: Record<CurveKey, string> = {
  hit_rate_at_k: 'stroke-data-1 fill-data-1',
  recall_at_k: 'stroke-data-2 fill-data-2',
  precision_at_k: 'stroke-data-3 fill-data-3',
  ndcg_at_k: 'stroke-data-4 fill-data-4',
};
const format = (key: CurveKey, value: number) => (key === 'ndcg_at_k' ? value.toFixed(3) : `${(value * 100).toFixed(1)}%`);

type Drawn = { run: Run; curve: Curve };

export function CurveSection({ run, repositoryId, curve, k }: {
  run: Run;
  repositoryId: string;
  curve: Curve | null;
  k: EvalK;
}) {
  if (curve) return <Chart run={run} repositoryId={repositoryId} curve={curve} k={k} />;
  return (
    <p className="text-label text-secondary">
      {runKind(run.config) === 'agent'
        ? 'No curve by k for this run: an agent run joins the results of several searches, so their order is not one ranking.'
        : 'No curve by k for this run: it stored no retrieval means.'}
    </p>
  );
}

function Chart({ run, repositoryId, curve, k }: { run: Run; repositoryId: string; curve: Curve; k: EvalK }) {
  const { view, setView } = useView();
  const [asTable, setAsTable] = useState(false);
  const { result, retrying, retry } = useLoaded(`/evals/runs?repositoryId=${encodeURIComponent(repositoryId)}`, pickRuns);
  const rows = result?.ok ? result.data : [];
  const self = rows.find((r) => r.run.id === run.id);
  // Without this run in the list, its question set is unknown and nothing can be said about a pair.
  const candidates = self ? comparableRuns(rows, run.id) : [];
  const other = candidates.find((r) => r.run.id === view.vs);
  const drawn: Drawn[] = [{ run, curve }, ...(other ? [{ run: other.run, curve: curveOf(other.run)! }] : [])];
  const compared = drawn.length > 1;
  const listed = [run, ...candidates.map((r) => r.run)];
  // The k above the run's top-k stay in the list, marked, so that their absence has a reason.
  const options = EVAL_KS.filter((n) => curve.ks.includes(n) || curve.unmeasured.includes(n));
  const withNdcg = drawn.some((d) => d.curve.series.some((s) => s.key === 'ndcg_at_k'));

  const notes = [
    ...(compared && self && other ? differences([self, other]) : []),
    ...drawn.flatMap((d, i) =>
      [missingFrom(d.curve), coincidences(d.curve)]
        .filter((note) => note !== null)
        .map((note) => (compared ? `Run ${'AB'[i]}: ${note}` : note))),
    ...(result?.ok && view.vs && !other
      ? ['The run in the link cannot be compared: it is not among the retrieval runs of this repository that have a curve.']
      : []),
    ...(result?.ok && !self ? ['This run is older than the runs listed, so it cannot be compared here.'] : []),
    ...(self && candidates.length === 0 ? ['This repository has no other retrieval run to compare with.'] : []),
  ];

  return (
    <section aria-labelledby="curve-title" className="space-y-3">
      <div className="flex flex-wrap items-end gap-x-3 gap-y-2">
        <h2 id="curve-title" className="mr-auto self-center text-title text-primary">Retrieval by k</h2>
        {options.length > 1 && (
          <Field label="k for figures and questions" className="w-52 max-w-full">
            <Select value={String(k)} onValueChange={(v) => setView({ k: Number(v) === DEFAULT_K ? null : (Number(v) as EvalK) })}>
              {options.map((n) => (
                <SelectOption key={n} value={String(n)} label={curve.ks.includes(n) ? `k = ${n}` : `k = ${n} (not measured)`} />
              ))}
            </Select>
          </Field>
        )}
        {candidates.length > 0 && (
          <Field label="Compare with" className="w-72 max-w-full">
            <Select value={other?.run.id ?? NONE} onValueChange={(v) => setView({ vs: v === NONE ? null : v })}>
              <SelectOption value={NONE} label="No other run" />
              {candidates.map((r) => (
                <SelectOption key={r.run.id} value={r.run.id} label={runLabel(r.run, listed).option} />
              ))}
            </Select>
          </Field>
        )}
        <Button aria-pressed={asTable} onClick={() => setAsTable(!asTable)}>View as table</Button>
      </div>

      {!result && <p role="status" className="text-label text-secondary">Loading the runs to compare with.</p>}
      {result && !result.ok && (
        <p role="alert" className="flex flex-wrap items-center gap-2 text-label text-secondary">
          Couldn&apos;t load the runs to compare with. {result.message}
          <Button size="sm" loading={retrying} onClick={retry}>Try again</Button>
        </p>
      )}

      <ul className="space-y-1 text-label text-secondary">
        {drawn.map((d, i) => (
          <li key={d.run.id} className="flex items-start gap-2">
            {compared && <Sample second={i === 1} />}
            <span className="min-w-0 wrap-anywhere">
              {compared && `${'AB'[i]}, ${i ? 'dashed line, rings' : 'solid line, dots'}: `}
              <span className="text-primary">{runLabel(d.run, listed).legend}</span>, {meansOver(d.curve, d.run)}
            </span>
          </li>
        ))}
      </ul>
      <Notes notes={notes} />

      <p aria-live="polite" className="text-label text-primary tabular-nums">
        At k = {k}. {drawn.map((d, i) => (
          <span key={d.run.id} className="block">
            {compared && `${'AB'[i]}: `}
            {d.curve.unmeasured.includes(k)
              ? `Not measured: top-k ${d.curve.topK}`
              : d.curve.series.map((s) => `${s.label} ${s.values[k] === undefined ? 'not recorded' : format(s.key, s.values[k])}`).join(', ')}
          </span>
        ))}
      </p>

      {asTable ? <Numbers drawn={drawn} /> : <Plot drawn={drawn} k={k} />}
      <p className="text-caption text-muted">
        Measured at k = 1, 3, 5 and 10 only; the lines join those points.
        {withNdcg && ' nDCG is drawn on the same scale, where 100% is 1.'}
      </p>
    </section>
  );
}

function Sample({ second }: { second: boolean }) {
  return (
    <svg aria-hidden viewBox="0 0 24 10" className="mt-1 h-2.5 w-6 shrink-0 stroke-current">
      <line x1="0" y1="5" x2="24" y2="5" strokeWidth={2} strokeDasharray={second ? '5 4' : undefined} />
      <circle cx="12" cy="5" r={second ? 4 : 3} className={second ? 'fill-none' : 'fill-current'} strokeWidth={1.5} />
    </svg>
  );
}

function Numbers({ drawn }: { drawn: Drawn[] }) {
  const compared = drawn.length > 1;
  return (
    <Table label="Retrieval metrics by k" density="compact" stickyHeader={false}>
      <TableHeader>
        <TableRow>
          <TableHead>Metric</TableHead>
          {EVAL_KS.map((k) => <TableHead key={k} numeric className="px-2">k = {k}</TableHead>)}
        </TableRow>
      </TableHeader>
      <TableBody>
        {drawn.flatMap((d, i) => d.curve.series.map((s) => (
          <TableRow key={`${d.run.id} ${s.key}`}>
            <TableCell rowHeader>{compared ? `${s.label}, run ${'AB'[i]}` : s.label}</TableCell>
            {EVAL_KS.map((k) => (
              <TableCell key={k} numeric className="px-2 whitespace-nowrap">
                {s.values[k] === undefined
                  ? <Missing label={d.curve.unmeasured.includes(k) ? 'Not measured' : undefined} />
                  : format(s.key, s.values[k])}
              </TableCell>
            ))}
          </TableRow>
        )))}
      </TableBody>
    </Table>
  );
}

const HEIGHT = 260;
// The right margin holds the direct labels.
const M = { top: 12, right: 92, bottom: 24, left: 40 };

/** A picture of the numbers: the same ones are in the line above and in the table. */
function Plot({ drawn, k }: { drawn: Drawn[]; k: EvalK }) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => setWidth(Math.round(entry.contentRect.width)));
    observer.observe(box.current!);
    return () => observer.disconnect();
  }, []);

  const right = Math.max(M.left + 1, width - M.right);
  const bottom = HEIGHT - M.bottom;
  // Evenly spaced, as categories: the distance between two k means nothing.
  const x = (n: EvalK) => M.left + 8 + (EVAL_KS.indexOf(n) / (EVAL_KS.length - 1)) * (right - M.left - 16);
  const y = (v: number) => bottom - v * (bottom - M.top);
  const lines = drawn.flatMap((d, i) => d.curve.series.map((s) => {
    const points = EVAL_KS.filter((n) => s.values[n] !== undefined).map((n) => ({ n, x: x(n), y: y(s.values[n]!) }));
    return { id: `${d.run.id} ${s.key}`, key: s.key, second: i === 1, points, label: drawn.length > 1 ? `${s.label} ${'AB'[i]}` : s.label };
  }));
  const ends = lines.map((l) => l.points.at(-1)!);
  const labels = spreadLabels(ends.map((p) => p.y), 14, M.top, bottom);

  return (
    <div ref={box} className="w-full">
      {width > 0 && (
        <svg width={width} height={HEIGHT} role="img" aria-label="Line chart of the metrics by k. The table view has the same numbers." className="block">
          {[0, 0.25, 0.5, 0.75, 1].map((t) => (
            <g key={t}>
              <line x1={M.left} x2={right} y1={y(t)} y2={y(t)} className="stroke-current text-muted opacity-25" />
              <text x={M.left - 6} y={y(t)} textAnchor="end" dominantBaseline="middle" className="fill-current text-caption text-muted tabular-nums">
                {t * 100}%
              </text>
            </g>
          ))}
          <line x1={x(k)} x2={x(k)} y1={M.top} y2={bottom} strokeDasharray="2 3" className="stroke-current text-secondary" />
          {EVAL_KS.map((n) => (
            <text key={n} x={x(n)} y={HEIGHT - 6} textAnchor="middle" className={`fill-current text-caption tabular-nums ${n === k ? 'font-medium text-primary' : 'text-muted'}`}>
              k={n}
            </text>
          ))}
          {lines.map((l) => (
            <g key={l.id} className={COLORS[l.key]}>
              <path d={`M${l.points.map((p) => `${p.x},${p.y}`).join('L')}`} fill="none" strokeWidth={2} strokeDasharray={l.second ? '5 4' : undefined} />
              {/* A ring stays visible around the other run's dot when the two values are equal. */}
              {l.points.map((p) => (
                <circle key={p.n} cx={p.x} cy={p.y} r={l.second ? 6 : 3.5} strokeWidth={1.5} style={l.second ? { fill: 'none' } : undefined} />
              ))}
            </g>
          ))}
          {lines.map((l, i) => (
            <g key={l.id}>
              {/* A line that stops before the last k gets no connector: it would read as a flat line to k = 10. */}
              <path d={ends[i].n === EVAL_KS.at(-1) ? `M${ends[i].x + 7},${ends[i].y}L${right + 6},${labels[i]}h8` : `M${right + 6},${labels[i]}h8`} style={{ fill: 'none' }} strokeWidth={2}
                strokeDasharray={l.second ? '3 2' : undefined} className={COLORS[l.key]} />
              <text x={right + 17} y={labels[i]} dominantBaseline="middle" className="fill-current text-caption text-primary">{l.label}</text>
            </g>
          ))}
        </svg>
      )}
    </div>
  );
}
