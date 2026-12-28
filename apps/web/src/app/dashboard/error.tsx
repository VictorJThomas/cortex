'use client';
import { ErrorState } from '@/components/error';

export default function DashboardError({ error, reset }: { error: Error; reset: () => void }) {
  return (
    <div className="max-w-4xl mx-auto p-4 sm:p-8">
      <ErrorState message={error.message} onRetry={reset} />
    </div>
  );
}
