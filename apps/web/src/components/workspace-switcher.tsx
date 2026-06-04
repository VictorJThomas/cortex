'use client';
import { useEffect, useState } from 'react';
import { apiFetch } from '@/lib/api';

type Workspace = { id: string; name: string; role: string };

export function WorkspaceSwitcher() {
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [switching, setSwitching] = useState(false);

  useEffect(() => {
    apiFetch('/workspaces')
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { workspaces: Workspace[]; activeWorkspaceId: string | null } | null) => {
        if (!d) return;
        setWorkspaces(d.workspaces);
        setActiveId(d.activeWorkspaceId);
      })
      .catch(() => {});
  }, []);

  // Single workspace → nothing to switch.
  if (workspaces.length <= 1) return null;

  async function onChange(workspaceId: string) {
    if (workspaceId === activeId) return;
    setSwitching(true);
    try {
      const res = await apiFetch('/workspaces/active', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspaceId }),
      });
      if (res.ok) window.location.reload();
    } finally {
      setSwitching(false);
    }
  }

  return (
    <select
      value={activeId ?? ''}
      onChange={(e) => onChange(e.target.value)}
      disabled={switching}
      className="rounded border px-2 py-1 text-sm text-gray-700 disabled:opacity-50"
      aria-label="Active workspace"
    >
      {workspaces.map((w) => (
        <option key={w.id} value={w.id}>{w.name}</option>
      ))}
    </select>
  );
}
