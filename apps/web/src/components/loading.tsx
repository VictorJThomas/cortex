import { Skeleton, SkeletonGroup } from '@/components/ui/skeleton';

export { Skeleton };

/** A title and a few rows: the outline most dashboard pages share. */
export function Loading({ label = 'Loading' }: { label?: string }) {
  return (
    <SkeletonGroup label={label} className="space-y-3">
      <Skeleton shape="text" className="h-6 w-40" />
      <Skeleton className="h-14" />
      <Skeleton className="h-14" />
      <Skeleton className="h-14" />
    </SkeletonGroup>
  );
}
