import type { ReactNode } from 'react';

export function EmptyState({
  title,
  message,
  action,
}: {
  title: string;
  message?: string;
  action?: ReactNode;
}) {
  return (
    <div className="flex flex-col items-center justify-center gap-3 py-12 text-center">
      <div className="text-base font-medium text-gray-700">{title}</div>
      {message && <div className="max-w-sm text-sm text-gray-400">{message}</div>}
      {action}
    </div>
  );
}
