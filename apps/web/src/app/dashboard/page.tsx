import { auth, signOut } from '@/lib/auth';
import { redirect } from 'next/navigation';
import { db, workspaces } from '@cortex/db';
import { eq } from 'drizzle-orm';

export default async function Dashboard() {
  const session = await auth();
  if (!session?.user?.id) redirect('/');

  const userWorkspaces = await db
    .select()
    .from(workspaces)
    .where(eq(workspaces.ownerId, session.user.id));

  return (
    <main className="p-8 max-w-4xl mx-auto">
      <div className="flex justify-between items-center mb-8">
        <h1 className="text-2xl font-semibold">Cortex</h1>
        <form
          action={async () => {
            'use server';
            await signOut({ redirectTo: '/' });
          }}
        >
          <button type="submit" className="text-sm text-gray-500 hover:text-gray-800">
            Sign out
          </button>
        </form>
      </div>
      <div className="mb-6">
        <p className="font-medium">{session.user?.name}</p>
        <p className="text-sm text-gray-500">{session.user?.email}</p>
      </div>
      {userWorkspaces.length > 0 && (
        <div className="mb-8">
          <p className="text-sm font-medium text-gray-700 mb-2">Workspace</p>
          <p className="text-sm text-gray-500">{userWorkspaces[0].name}</p>
        </div>
      )}
      <div>
        <p className="text-gray-400">No repositories yet. Add one to get started.</p>
      </div>
    </main>
  );
}
