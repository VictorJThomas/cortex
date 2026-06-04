'use client';
import { ErrorState } from '@/components/error';

export default function DashboardError({ error, reset }: { error: Error; reset: () => void }) {
  return (
    <main className="max-w-4xl mx-auto p-8">
      <ErrorState message={error.message} onRetry={reset} />
    </main>
  );
}
