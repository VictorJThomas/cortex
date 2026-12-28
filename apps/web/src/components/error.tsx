'use client';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';

export function ErrorState({
  title = 'Something went wrong',
  message,
  onRetry,
  retrying = false,
}: {
  title?: string;
  message?: string;
  onRetry?: () => void;
  /** Keeps the button, and the focus on it, while the next attempt runs. */
  retrying?: boolean;
}) {
  return (
    <EmptyState
      role="alert"
      variant="error"
      className="break-words"
      title={title}
      description={message}
      actions={onRetry && <Button onClick={onRetry} loading={retrying}>Try again</Button>}
    />
  );
}
