'use client';
import { useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import { PROXY_BASE } from '@/lib/api';

type RunDetail = {
  run: {
    id: string;
    name: string;
    startedAt: string;
    gitSha?: string | null;
    summary?: {
      retrieval?: { recall_at_5_mean?: number; mrr_mean?: number };
      judge?: { faithfulness_mean?: number; citation_accuracy_mean?: number };
    };
  };
  results: {
    result: {
      id: string;
      retrievalMetrics?: { recall_at_5?: number; mrr?: number };
      judgeScores?: { faithfulness?: number; relevance?: number; citation_accuracy?: number };
      latencyMs?: number;
    };
    example: { question: string; difficulty?: string };
  }[];
};

export default function RunDetailPage() {
  const { id } = useParams<{ id: string }>();
  const [data, setData] = useState<RunDetail | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetch(`${PROXY_BASE}/evals/runs/${id}`, { credentials: 'include' })
      .then((r) => {
        if (!r.ok) throw new Error(`Failed to load run (${r.status})`);
        return r.json();
      })
      .then(setData)
      .catch((e) => setError(e.message));
  }, [id]);

  if (error) return <div className="p-8 text-sm text-red-600">{error}</div>;
  if (!data) return <div className="p-8">Loading...</div>;

  const { run, results } = data;
  const misses = results.filter((r) => r.result.retrievalMetrics?.recall_at_5 === 0);

  return (
    <main className="max-w-6xl mx-auto p-8">
      <h1 className="text-2xl font-semibold mb-2">{run.name}</h1>
      <div className="text-sm text-gray-500 mb-6">
        {new Date(run.startedAt).toLocaleString()} · {results.length} examples · git {run.gitSha?.slice(0, 7) ?? '—'}
      </div>

      <div className="grid grid-cols-4 gap-4 mb-8">
        <SummaryCard label="Recall@5" value={run.summary?.retrieval?.recall_at_5_mean != null ? `${(run.summary.retrieval.recall_at_5_mean * 100).toFixed(1)}%` : undefined} />
        <SummaryCard label="MRR" value={run.summary?.retrieval?.mrr_mean?.toFixed(3)} />
        <SummaryCard label="Faithfulness" value={run.summary?.judge?.faithfulness_mean?.toFixed(2)} />
        <SummaryCard label="Citation acc." value={run.summary?.judge?.citation_accuracy_mean?.toFixed(2)} />
      </div>

      <h2 className="text-lg font-medium mb-3">Misses (recall@5 = 0): {misses.length}</h2>
      <ul className="space-y-2 mb-8">
        {misses.slice(0, 10).map((r) => (
          <li key={r.result.id} className="text-sm">
            <span className="text-gray-500">[{r.example.difficulty}]</span> {r.example.question}
          </li>
        ))}
      </ul>

      <h2 className="text-lg font-medium mb-3">All examples</h2>
      <table className="w-full text-xs">
        <thead><tr className="text-left text-gray-500 border-b">
          <th className="py-2">Question</th><th>R@5</th><th>MRR</th><th>Faith</th><th>Rel</th><th>Cite</th><th>Latency</th>
        </tr></thead>
        <tbody>
          {results.map(({ result, example }) => (
            <tr key={result.id} className="border-b">
              <td className="py-1 max-w-md truncate">{example.question}</td>
              <td>{result.retrievalMetrics?.recall_at_5}</td>
              <td>{result.retrievalMetrics?.mrr?.toFixed(2)}</td>
              <td>{result.judgeScores?.faithfulness?.toFixed(2)}</td>
              <td>{result.judgeScores?.relevance?.toFixed(2)}</td>
              <td>{result.judgeScores?.citation_accuracy?.toFixed(2)}</td>
              <td>{result.latencyMs}ms</td>
            </tr>
          ))}
        </tbody>
      </table>
    </main>
  );
}

function SummaryCard({ label, value }: { label: string; value: string | undefined }) {
  return (
    <div className="border rounded-lg p-4">
      <div className="text-xs text-gray-500">{label}</div>
      <div className="text-2xl font-semibold mt-1">{value ?? '—'}</div>
    </div>
  );
}
