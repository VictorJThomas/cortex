import { redirect } from 'next/navigation';
import { AppShell } from '@/components/app-shell';
import { auth, signOut } from '@/lib/auth';

// Layouts do not re-run on every navigation, so each page keeps its own check.
export default async function DashboardLayout({ children }: { children: React.ReactNode }) {
  const session = await auth();
  if (!session?.user?.id) redirect('/');

  async function signOutAction() {
    'use server';
    await signOut({ redirectTo: '/' });
  }

  return (
    <AppShell email={session.user.email ?? 'Signed in'} signOut={signOutAction}>
      {children}
    </AppShell>
  );
}
