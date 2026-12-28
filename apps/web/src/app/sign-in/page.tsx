import { SignIn } from '@/components/sign-in';

export const metadata = { title: 'Sign in · Cortex' };

export default async function SignInPage({ searchParams }: { searchParams: Promise<{ reason?: string | string[] }> }) {
  return <SignIn refused={(await searchParams).reason === 'refused'} />;
}
