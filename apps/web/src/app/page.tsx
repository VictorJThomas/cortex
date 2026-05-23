import { auth, signIn } from '@/lib/auth';
import { redirect } from 'next/navigation';

export default async function Home() {
  const session = await auth();
  if (session) redirect('/dashboard');

  return (
    <main className="flex min-h-screen items-center justify-center bg-white">
      <div className="text-center">
        <h1 className="text-4xl font-semibold mb-2 text-black">Cortex</h1>
        <p className="text-gray-500 mb-8">Ask any GitHub repo anything.</p>
        <form
          action={async () => {
            'use server';
            await signIn('github', { redirectTo: '/dashboard' });
          }}
        >
          <button
            type="submit"
            className="px-6 py-3 bg-black text-white rounded-md hover:bg-gray-800 transition-colors"
          >
            Sign in with GitHub
          </button>
        </form>
      </div>
    </main>
  );
}
