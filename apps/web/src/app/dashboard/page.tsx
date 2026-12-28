import { auth } from '@/lib/auth';
import { redirect } from 'next/navigation';
import { AddRepoForm } from './add-repo-form';
import { RepoList, type Repo } from './repo-list';
import { LoadError } from './load-error';
import { cookies } from 'next/headers';
import { SERVER_API_URL } from '@/lib/api';
import { listOf, load, type Loaded } from '@/lib/load';

async function fetchRepos(): Promise<Loaded<Repo[]>> {
  if (!SERVER_API_URL) return { ok: false, status: null, message: 'The API address is not configured.' };
  const cookieStore = await cookies();
  return load(
    () => fetch(`${SERVER_API_URL}/repositories`, {
      headers: { Cookie: cookieStore.toString() },
      cache: 'no-store',
    }),
    listOf<Repo>('repositories'),
  );
}

export default async function Dashboard() {
  const session = await auth();
  if (!session?.user?.id) redirect('/');

  const repositories = await fetchRepos();

  return (
    <div className="mx-auto max-w-4xl space-y-8 p-4 sm:p-8">
      <h1 className="text-heading text-primary">Repositories</h1>

      <section className="space-y-3">
        <h2 className="text-title text-primary">Add a repository</h2>
        <AddRepoForm />
      </section>

      <section className="space-y-3">
        <h2 className="text-title text-primary">Your repositories</h2>
        {repositories.ok ? (
          <RepoList repositories={repositories.data} />
        ) : (
          <LoadError title="Couldn't load your repositories" message={repositories.message} />
        )}
      </section>
    </div>
  );
}
