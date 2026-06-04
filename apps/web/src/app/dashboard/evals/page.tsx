'use client';
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { PROXY_BASE } from '@/lib/api';
import { EmptyState } from '@/components/empty';

type RunRow = {
  run: {
    id: string;
    name: string;
    startedAt: string;
    summary?: {
      retrieval?: { recall_at_5_mean?: number; mrr_mean?: number };
      judge?: { faithfulness_mean?: number; relevance_mean?: number; citation_accuracy_mean?: number };
      latency_p50_ms?: number;
      latency_p95_ms?: number;
      cost_per_query_usd?: number;
    };
  };
  dataset: { id: string; name: string };
  repo: { githubFullName: string };
};

export default function EvalsPage() {
  const [runs, setRuns] = useState<RunRow[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetch(`${PROXY_BASE}/evals/runs`, { credentials: 'include' })
      .then((r) => {
        if (!r.ok) throw new Error(`Failed to load runs (${r.status})`);
        return r.json();
      })
      .then((d) => setRuns(d.runs ?? []))
      .catch((e) => setError(e.message));
  }, []);

  return (
    <main className="max-w-7xl mx-auto p-8">
      <h1 className="text-2xl font-semibold mb-6">Eval runs</h1>
      {error && <p className="text-sm text-red-600 mb-4">{error}</p>}
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-gray-500 border-b">
            <th className="py-2">Run</th>
            <th>Repo</th>
            <th>Recall@5</th>
            <th>MRR</th>
            <th>Faithful</th>
            <th>Relevant</th>
            <th>Cite</th>
            <th>p50</th>
            <th>p95</th>
            <th>$/q</th>
            <th>Date</th>
          </tr>
        </thead>
        <tbody>
          {runs.map(({ run, repo }) => (
            <tr key={run.id} className="border-b hover:bg-gray-50">
              <td className="py-2">
                <Link href={`/dashboard/evals/${run.id}`} className="text-blue-600 hover:underline">{run.name}</Link>
              </td>
              <td>{repo.githubFullName}</td>
              <Metric value={run.summary?.retrieval?.recall_at_5_mean} format="pct" />
              <Metric value={run.summary?.retrieval?.mrr_mean} format="num" />
              <Metric value={run.summary?.judge?.faithfulness_mean} format="num" />
              <Metric value={run.summary?.judge?.relevance_mean} format="num" />
              <Metric value={run.summary?.judge?.citation_accuracy_mean} format="num" />
              <td>{run.summary?.latency_p50_ms != null ? `${run.summary.latency_p50_ms}ms` : '—'}</td>
              <td>{run.summary?.latency_p95_ms != null ? `${run.summary.latency_p95_ms}ms` : '—'}</td>
              <td>{run.summary?.cost_per_query_usd != null ? `$${run.summary.cost_per_query_usd.toFixed(4)}` : '—'}</td>
              <td className="text-gray-500">{new Date(run.startedAt).toLocaleDateString()}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {runs.length === 0 && !error && (
        <EmptyState title="No eval runs yet" message="Run your first eval from the CLI to see retrieval and judge metrics here." />
      )}
    </main>
  );
}

function Metric({ value, format }: { value: number | undefined; format: 'pct' | 'num' }) {
  if (value == null) return <td>—</td>;
  const display = format === 'pct' ? `${(value * 100).toFixed(1)}%` : value.toFixed(3);
  return <td>{display}</td>;
}
