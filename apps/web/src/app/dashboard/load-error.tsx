'use client';
import { useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { ErrorState } from '@/components/error';

/** For data a server component could not load: retrying renders the page again. */
export function LoadError({ title, message }: { title: string; message: string }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  return <ErrorState title={title} message={message} retrying={pending} onRetry={() => startTransition(() => router.refresh())} />;
}
