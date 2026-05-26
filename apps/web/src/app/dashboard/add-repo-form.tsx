'use client';
import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { PROXY_BASE } from '@/lib/api';

export function AddRepoForm() {
  const [url, setUrl] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const router = useRouter();

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setLoading(true);
    setError(null);
    const res = await fetch(`${PROXY_BASE}/repositories`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ githubUrl: url }),
    });
    setLoading(false);
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      setError(data.error ?? 'Failed to add repository');
      return;
    }
    setUrl('');
    router.refresh();
  }

  return (
    <form onSubmit={onSubmit} className="flex gap-2 flex-wrap">
      <input
        type="url"
        value={url}
        onChange={(e) => setUrl(e.target.value)}
        placeholder="https://github.com/honojs/hono"
        className="flex-1 px-4 py-2 border rounded-md min-w-64"
        required
      />
      <button
        type="submit"
        disabled={loading}
        className="px-6 py-2 bg-black text-white rounded-md disabled:opacity-50"
      >
        {loading ? 'Adding...' : 'Add'}
      </button>
      {error && <p className="w-full text-red-600 text-sm mt-1">{error}</p>}
    </form>
  );
}
