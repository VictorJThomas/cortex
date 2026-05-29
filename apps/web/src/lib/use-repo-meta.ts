'use client';
import { useEffect, useState } from 'react';
import { PROXY_BASE } from '@/lib/api';

export function useRepoMeta(repositoryId: string) {
  const [meta, setMeta] = useState<{ githubFullName: string; defaultBranch: string } | null>(null);
  useEffect(() => {
    fetch(`${PROXY_BASE}/repositories/${repositoryId}`, { credentials: 'include' })
      .then((r) => r.json())
      .then((d) => setMeta({
        githubFullName: d.repository.githubFullName,
        defaultBranch: d.repository.defaultBranch ?? 'main',
      }))
      .catch(() => {});
  }, [repositoryId]);
  return meta;
}
