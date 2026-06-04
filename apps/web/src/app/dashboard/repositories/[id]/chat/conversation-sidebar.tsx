'use client';
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { PROXY_BASE } from '@/lib/api';

type Conv = { id: string; title: string | null; updatedAt: string };

export function ConversationSidebar({ repositoryId, activeId }: { repositoryId: string; activeId?: string }) {
  const [convs, setConvs] = useState<Conv[]>([]);

  useEffect(() => {
    fetch(`${PROXY_BASE}/conversations?repositoryId=${repositoryId}`, { credentials: 'include' })
      .then((r) => r.json())
      .then((d: { conversations: Conv[] }) => setConvs(d.conversations))
      .catch(() => {});
  }, [repositoryId, activeId]);

  return (
    <aside className="w-64 border-r bg-gray-50 p-3 overflow-y-auto hidden md:block">
      <Link
        href={`/dashboard/repositories/${repositoryId}/chat`}
        className="block w-full text-center text-sm bg-black text-white py-2 rounded mb-3"
      >
        New chat
      </Link>
      <div className="space-y-1">
        {convs.length === 0 ? (
          <p className="px-2 py-4 text-xs text-gray-400 text-center">No conversations yet.</p>
        ) : convs.map((c) => (
          <Link
            key={c.id}
            href={`/dashboard/repositories/${repositoryId}/chat?conversation=${c.id}`}
            className={`block px-2 py-1.5 text-xs rounded truncate ${c.id === activeId ? 'bg-white border' : 'hover:bg-white'}`}
          >
            {c.title ?? '(untitled)'}
          </Link>
        ))}
      </div>
    </aside>
  );
}
