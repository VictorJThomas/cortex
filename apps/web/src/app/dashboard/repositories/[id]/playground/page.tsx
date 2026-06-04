'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { PROXY_BASE } from '@/lib/api';

type Mode = 'vector' | 'fts' | 'hybrid' | 'full';

interface ChunkResult {
  id: string;
  filePath: string;
  symbolName: string | null;
  symbolKind: string | null;
  startLine: number;
  endLine: number;
  content: string;
  tokenCount: number | null;
  score: number;
}

interface ModeResult {
  results: ChunkResult[];
  latencyMs: number;
  error?: string;
}

const MODES: Mode[] = ['vector', 'fts', 'hybrid', 'full'];

export default function PlaygroundPage() {
  const { id } = useParams<{ id: string }>();
  const [query, setQuery] = useState('');
  const [topK, setTopK] = useState(5);
  const [results, setResults] = useState<Partial<Record<Mode, ModeResult>>>({});
  const [loading, setLoading] = useState(false);

  async function runQuery() {
    if (!query.trim()) return;
    setLoading(true);
    setResults({});

    const runs = MODES.map(async (mode): Promise<[Mode, ModeResult]> => {
      try {
        const res = await fetch(`${PROXY_BASE}/retrieve`, {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ repositoryId: id, query: query.trim(), mode, topK, rerank: mode === 'full' }),
        });
        if (!res.ok) {
          const { error } = await res.json().catch(() => ({ error: res.statusText }));
          return [mode, { results: [], latencyMs: 0, error }];
        }
        const data = await res.json();
        return [mode, { results: data.results, latencyMs: data.latencyMs }];
      } catch (err) {
        return [mode, { results: [], latencyMs: 0, error: String(err) }];
      }
    });

    const settled = await Promise.all(runs);
    setResults(Object.fromEntries(settled));
    setLoading(false);
  }

  return (
    <main className="min-h-screen bg-gray-50 p-6">
      <div className="max-w-screen-2xl mx-auto">
        <div className="mb-6">
          <Link href={`/dashboard/repositories/${id}`} className="text-sm text-gray-500 hover:underline">
            ← Repository
          </Link>
          <h1 className="text-2xl font-semibold mt-2">Retrieval Playground</h1>
          <p className="text-sm text-gray-500 mt-1">
            Compare vector · FTS · hybrid · full (hybrid + rerank) side-by-side.
          </p>
        </div>

        <div className="flex gap-3 mb-6">
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && runQuery()}
            placeholder="e.g. how does route param type inference work"
            className="flex-1 border rounded-md px-4 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
          />
          <select
            value={topK}
            onChange={(e) => setTopK(Number(e.target.value))}
            className="border rounded-md px-3 py-2 text-sm"
          >
            {[3, 5, 10].map((n) => <option key={n} value={n}>top {n}</option>)}
          </select>
          <button
            onClick={runQuery}
            disabled={loading || !query.trim()}
            className="bg-blue-600 text-white px-5 py-2 rounded-md text-sm font-medium hover:bg-blue-700 disabled:opacity-50"
          >
            {loading ? 'Searching…' : 'Search'}
          </button>
        </div>

        {!loading && Object.keys(results).length === 0 ? (
          <div className="text-center text-sm text-gray-400 py-16">
            Enter a query above to compare retrieval modes.
          </div>
        ) : (
        <div className="grid grid-cols-1 lg:grid-cols-4 gap-4">
          {MODES.map((mode) => {
            const r = results[mode];
            return (
              <div key={mode} className="bg-white border rounded-lg p-4">
                <div className="flex justify-between items-center mb-3">
                  <h2 className="font-semibold text-sm uppercase tracking-wide text-gray-700">{mode}</h2>
                  {r && (
                    <span className="text-xs text-gray-400">{r.latencyMs}ms</span>
                  )}
                </div>

                {loading && !r && (
                  <p className="text-xs text-gray-400 animate-pulse">Searching…</p>
                )}

                {r?.error && (
                  <p className="text-xs text-red-500">{r.error}</p>
                )}

                {r && !r.error && r.results.length === 0 && (
                  <p className="text-xs text-gray-400">No results.</p>
                )}

                <div className="space-y-3">
                  {r?.results.map((chunk, i) => (
                    <div key={chunk.id} className="border-l-2 border-blue-200 pl-3">
                      <div className="flex justify-between items-start">
                        <span className="text-xs font-medium text-blue-700 truncate max-w-[80%]">
                          [{i + 1}] {chunk.filePath}
                        </span>
                        <span className="text-xs text-gray-400 ml-1 shrink-0">
                          {chunk.score.toFixed(3)}
                        </span>
                      </div>
                      {chunk.symbolName && (
                        <p className="text-xs text-gray-500">
                          {chunk.symbolKind}: {chunk.symbolName}
                        </p>
                      )}
                      <p className="text-xs text-gray-400">L{chunk.startLine}–{chunk.endLine}</p>
                      <pre className="text-xs text-gray-600 mt-1 whitespace-pre-wrap overflow-hidden max-h-32">
                        {chunk.content.slice(0, 300)}{chunk.content.length > 300 && '…'}
                      </pre>
                    </div>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
        )}
      </div>
    </main>
  );
}
