'use client';
import { useEffect, useState } from 'react';
import { PROXY_BASE } from '@/lib/api';

type RepoMeta = { githubFullName: string; defaultBranch: string; status: string };

export function useRepoMeta(repositoryId: string) {
  const [meta, setMeta] = useState<RepoMeta | null>(null);
  useEffect(() => {
    fetch(`${PROXY_BASE}/repositories/${repositoryId}`, { credentials: 'include' })
      .then((r) => r.json())
      .then((d) => setMeta({
        githubFullName: d.repository.githubFullName,
        defaultBranch: d.repository.defaultBranch ?? 'main',
        status: d.repository.status,
      }))
      .catch(() => {});
  }, [repositoryId]);
  return meta;
}
