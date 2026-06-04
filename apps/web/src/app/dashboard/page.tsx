import { auth, signOut } from '@/lib/auth';
import { redirect } from 'next/navigation';
import { AddRepoForm } from './add-repo-form';
import { RepoList } from './repo-list';
import { WorkspaceSwitcher } from '@/components/workspace-switcher';
import Link from 'next/link';
import { cookies } from 'next/headers';
import { SERVER_API_URL } from '@/lib/api';

async function fetchRepos() {
  if (!SERVER_API_URL) return [];
  try {
    const cookieStore = await cookies();
    const res = await fetch(`${SERVER_API_URL}/repositories`, {
      headers: { Cookie: cookieStore.toString() },
      cache: 'no-store',
    });
    if (!res.ok) return [];
    const data = await res.json();
    return data.repositories;
  } catch {
    return [];
  }
}

export default async function Dashboard() {
  const session = await auth();
  if (!session?.user?.id) redirect('/');

  const repositories = await fetchRepos();

  return (
    <main className="max-w-4xl mx-auto p-8">
      <header className="flex justify-between items-center mb-12">
        <h1 className="text-2xl font-semibold">Cortex</h1>
        <div className="flex items-center gap-4">
          <WorkspaceSwitcher />
          <Link href="/dashboard/usage" className="text-sm text-gray-600 hover:text-black underline">Usage</Link>
          <span className="text-sm text-gray-600">{session?.user?.email}</span>
          <form
            action={async () => {
              'use server';
              await signOut({ redirectTo: '/' });
            }}
          >
            <button
              type="submit"
              className="text-sm text-gray-600 hover:text-black underline"
            >
              Sign out
            </button>
          </form>
        </div>
      </header>

      <section className="mb-12">
        <h2 className="text-lg font-medium mb-4">Add a repository</h2>
        <AddRepoForm />
      </section>

      <section>
        <h2 className="text-lg font-medium mb-4">Your repositories</h2>
        <RepoList repositories={repositories} />
      </section>
    </main>
  );
}
