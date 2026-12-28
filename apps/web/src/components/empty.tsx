import type { ReactNode } from 'react';
import { EmptyState as BaseEmptyState } from '@/components/ui/empty-state';

export function EmptyState({
  title,
  message,
  action,
}: {
  title: string;
  message?: string;
  action?: ReactNode;
}) {
  return <BaseEmptyState title={title} description={message} actions={action} />;
}
