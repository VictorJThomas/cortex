import { auth } from '@/lib/auth';
import { redirect } from 'next/navigation';
import { cookies } from 'next/headers';
import Link from 'next/link';
import { SERVER_API_URL } from '@/lib/api';

async function fetchRepo(id: string) {
  const cookieStore = await cookies();
  const res = await fetch(`${SERVER_API_URL}/repositories/${id}`, {
    headers: { Cookie: cookieStore.toString() },
    cache: 'no-store',
  });
  if (!res.ok) return null;
  const data = await res.json();
  return data.repository;
}

async function fetchChunks(id: string, page: number) {
  const cookieStore = await cookies();
  const res = await fetch(`${SERVER_API_URL}/chunks/${id}?page=${page}`, {
    headers: { Cookie: cookieStore.toString() },
    cache: 'no-store',
  });
  if (!res.ok) return { chunks: [], total: 0 };
  return res.json();
}

export default async function RepoPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ page?: string }>;
}) {
  const session = await auth();
  if (!session?.user?.id) redirect('/');

  const { id } = await params;
  const { page: pageParam } = await searchParams;
  const page = Number(pageParam ?? '0');

  const [repo, { chunks, total, limit }] = await Promise.all([
    fetchRepo(id),
    fetchChunks(id, page),
  ]);

  if (!repo) redirect('/dashboard');

  return (
    <main className="max-w-4xl mx-auto p-8">
      <div className="mb-8">
        <Link href="/dashboard" className="text-sm text-gray-500 hover:underline">
          ← Dashboard
        </Link>
        <div className="flex items-center justify-between mt-2">
          <h1 className="text-2xl font-semibold">{repo.githubFullName}</h1>
          {repo.status === 'ready' && (
            <div className="flex gap-2">
              <Link
                href={`/dashboard/repositories/${id}/playground`}
                className="text-sm bg-blue-600 text-white px-4 py-1.5 rounded-md hover:bg-blue-700"
              >
                Playground
              </Link>
              <Link
                href={`/dashboard/repositories/${id}/chat`}
                className="text-sm bg-black text-white px-4 py-1.5 rounded-md hover:bg-gray-800"
              >
                Chat
              </Link>
            </div>
          )}
        </div>
        <p className="text-sm text-gray-500 mt-1">
          Status: <span className="font-medium">{repo.status}</span>
          {repo.chunkCount != null && ` · ${repo.fileCount} files · ${repo.chunkCount} chunks`}
        </p>
      </div>

      <h2 className="text-lg font-medium mb-4">Chunks ({total})</h2>

      {chunks.length === 0 ? (
        <p className="text-gray-500">No chunks yet — ingestion may still be running.</p>
      ) : (
        <div className="space-y-3">
          {chunks.map((chunk: {
            id: string;
            filePath: string;
            symbolName: string | null;
            symbolKind: string | null;
            startLine: number;
            endLine: number;
            tokenCount: number | null;
            preview: string;
          }) => (
            <div key={chunk.id} className="border rounded-md p-4 font-mono text-sm">
              <div className="flex justify-between items-start mb-2">
                <span className="text-blue-700">{chunk.filePath}</span>
                <span className="text-gray-400 text-xs ml-4">
                  L{chunk.startLine}–{chunk.endLine}
                  {chunk.tokenCount != null && ` · ~${chunk.tokenCount}t`}
                </span>
              </div>
              {chunk.symbolName && (
                <p className="text-gray-600 text-xs mb-1">
                  {chunk.symbolKind}: {chunk.symbolName}
                </p>
              )}
              <pre className="text-xs text-gray-700 whitespace-pre-wrap overflow-hidden">
                {chunk.preview}
                {chunk.preview.length >= 200 && '…'}
              </pre>
            </div>
          ))}
        </div>
      )}

      <div className="flex gap-4 mt-8">
        {page > 0 && (
          <Link href={`/dashboard/repositories/${id}?page=${page - 1}`} className="text-sm underline">
            ← Previous
          </Link>
        )}
        {(page + 1) * limit < total && (
          <Link href={`/dashboard/repositories/${id}?page=${page + 1}`} className="text-sm underline">
            Next →
          </Link>
        )}
      </div>
    </main>
  );
}
