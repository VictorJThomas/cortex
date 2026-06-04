'use client';
import { useEffect, useState } from 'react';
import { PROXY_BASE } from '@/lib/api';
import { formatCost } from '@/lib/pricing';

type DayRow = { day: string; costUsd: number; requestCount: number };
type UsageResponse = { days: DayRow[]; dailyCapUsd: number };

export default function UsagePage() {
  const [data, setData] = useState<UsageResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetch(`${PROXY_BASE}/workspaces/current/usage?days=30`, { credentials: 'include' })
      .then((r) => { if (!r.ok) throw new Error(`Failed (${r.status})`); return r.json(); })
      .then((d: UsageResponse) => setData(d))
      .catch((e) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setLoading(false));
  }, []);

  if (loading) return <div className="p-8 text-gray-400">Loading usage…</div>;
  if (error) return <div className="p-8 text-red-600">{error}</div>;
  if (!data) return null;

  const todayKey = new Date().toISOString().slice(0, 10);
  const today = data.days.find((d) => d.day === todayKey)?.costUsd ?? 0;
  const total30 = data.days.reduce((s, d) => s + d.costUsd, 0);
  const activeDays = data.days.filter((d) => d.costUsd > 0).length;
  const avg = activeDays > 0 ? total30 / activeDays : 0;
  const capPct = data.dailyCapUsd > 0 ? Math.round((today / data.dailyCapUsd) * 100) : 0;

  return (
    <main className="max-w-3xl mx-auto p-8 space-y-6">
      <h1 className="text-2xl font-semibold">Usage</h1>

      {capPct >= 75 && (
        <div className={`rounded-lg p-3 text-sm ${capPct >= 100 ? 'bg-red-50 text-red-700' : 'bg-amber-50 text-amber-700'}`}>
          {capPct >= 100
            ? `Daily cap reached (${formatCost(today)} / ${formatCost(data.dailyCapUsd)}). New chats are paused until tomorrow (UTC).`
            : `You've used ${capPct}% of today's $${data.dailyCapUsd} cap.`}
        </div>
      )}

      <div className="grid grid-cols-3 gap-4">
        <Card label="Today" value={formatCost(today)} sub={`of $${data.dailyCapUsd} cap`} />
        <Card label="Last 30 days" value={formatCost(total30)} sub={`${data.days.reduce((s, d) => s + d.requestCount, 0)} requests`} />
        <Card label="Avg / active day" value={formatCost(avg)} sub={`${activeDays} active days`} />
      </div>

      <div className="border rounded-lg overflow-hidden">
        <table className="w-full text-sm">
          <thead className="bg-gray-50 text-gray-500 text-left">
            <tr>
              <th className="px-4 py-2 font-medium">Day (UTC)</th>
              <th className="px-4 py-2 font-medium text-right">Requests</th>
              <th className="px-4 py-2 font-medium text-right">Cost</th>
            </tr>
          </thead>
          <tbody>
            {data.days.length === 0 && (
              <tr><td colSpan={3} className="px-4 py-6 text-center text-gray-400">No usage yet.</td></tr>
            )}
            {[...data.days].reverse().map((d) => (
              <tr key={d.day} className="border-t">
                <td className="px-4 py-2">{d.day}</td>
                <td className="px-4 py-2 text-right">{d.requestCount}</td>
                <td className="px-4 py-2 text-right">{formatCost(d.costUsd)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </main>
  );
}

function Card({ label, value, sub }: { label: string; value: string; sub: string }) {
  return (
    <div className="border rounded-lg p-4">
      <div className="text-xs text-gray-500">{label}</div>
      <div className="text-2xl font-semibold mt-1">{value}</div>
      <div className="text-xs text-gray-400 mt-1">{sub}</div>
    </div>
  );
}
