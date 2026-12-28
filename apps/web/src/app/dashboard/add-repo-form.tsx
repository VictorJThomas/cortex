'use client';
import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { apiFetch } from '@/lib/api';
import { load } from '@/lib/load';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';

const pickRepository = (body: unknown) => (body as { repository?: unknown } | null)?.repository;

export function AddRepoForm() {
  const [url, setUrl] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const router = useRouter();

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (loading) return;
    setLoading(true);
    setError(null);
    const result = await load(
      () => apiFetch('/repositories', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ githubUrl: url }),
      }),
      pickRepository,
    );
    setLoading(false);
    if (!result.ok) {
      setError(result.message);
      // The repository was saved as failed: show it, with its retry button.
      if (result.status === 503) router.refresh();
      return;
    }
    setUrl('');
    router.refresh();
  }

  return (
    <form onSubmit={onSubmit}>
      <Field label="GitHub repository URL" error={error}>
        <div className="flex flex-col gap-2 sm:flex-row">
          <Input
            type="url"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="https://github.com/honojs/hono"
            className="min-w-0 sm:flex-1"
            required
          />
          <Button type="submit" variant="primary" loading={loading}>Add</Button>
        </div>
      </Field>
    </form>
  );
}
