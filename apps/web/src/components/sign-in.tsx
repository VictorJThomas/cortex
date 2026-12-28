import Link from 'next/link';
import { redirect } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { auth, signIn, signOut } from '@/lib/auth';
import { signInPageRedirect } from '@/lib/session-gate';

/** `refused`: the API did not accept the visitor's session. */
export async function SignIn({ refused = false }: { refused?: boolean }) {
  const session = await auth();
  const to = signInPageRedirect(session, refused);
  if (to) redirect(to);

  return (
    <main className="flex min-h-dvh items-center justify-center bg-canvas p-6">
      <div className="flex flex-col items-center gap-3 text-center">
        <h1 className="text-heading text-primary">Cortex</h1>
        <p className="text-body text-secondary">Ask any GitHub repo anything.</p>
        {refused && <p className="max-w-xs text-body text-primary">Your session was not accepted. Sign in again.</p>}
        <form
          action={async () => {
            'use server';
            // Signing in over a session keeps that session: end it first, for a new one.
            if (refused) await signOut({ redirect: false });
            await signIn('github', { redirectTo: '/dashboard' });
          }}
        >
          <Button type="submit" variant="primary" size="lg">Sign in with GitHub</Button>
        </form>
        <Button asChild variant="ghost" size="sm">
          <Link href="/evals">Eval results</Link>
        </Button>
      </div>
    </main>
  );
}
