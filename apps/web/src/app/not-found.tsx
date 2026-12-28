import Link from 'next/link';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';

export const metadata = { title: 'Page not found · Cortex' };

export default function NotFound() {
  return (
    <main className="flex min-h-dvh items-center justify-center bg-canvas">
      <EmptyState
        variant="no-results"
        headingLevel={1}
        title="Page not found"
        description="There is nothing at this address."
        actions={<Button asChild><Link href="/">Back to the start</Link></Button>}
      />
    </main>
  );
}
