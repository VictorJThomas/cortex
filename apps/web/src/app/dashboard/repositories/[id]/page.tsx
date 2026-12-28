import { cookies } from 'next/headers';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { EmptyState } from '@/components/empty';
import { Button } from '@/components/ui/button';
import { SERVER_API_URL } from '@/lib/api';
import { auth } from '@/lib/auth';
import { load } from '@/lib/load';
import { REFUSED_SIGN_IN } from '@/lib/session-gate';
import { LoadError } from '../../load-error';
import { RepositoryView } from './repository-view';
import { pickRepository } from './pick-repository';

export default async function RepoPage({ params }: { params: Promise<{ id: string }> }) {
  const session = await auth();
  if (!session?.user?.id) redirect('/');

  const { id } = await params;
  const cookie = (await cookies()).toString();
  const result = await load(
    () => fetch(`${SERVER_API_URL}/repositories/${encodeURIComponent(id)}`, { headers: { Cookie: cookie }, cache: 'no-store' }),
    pickRepository,
  );

  if (!result.ok) {
    if (result.status === 401) redirect(REFUSED_SIGN_IN);
    return result.status === 404 ? (
      <EmptyState
        title="Repository not found"
        message="It may have been removed, or it belongs to a workspace you are not in."
        action={<Button asChild><Link href="/dashboard">All repositories</Link></Button>}
      />
    ) : (
      <LoadError title="This repository could not be loaded" message={result.message} />
    );
  }

  return <RepositoryView key={result.data.id} initial={result.data} />;
}
