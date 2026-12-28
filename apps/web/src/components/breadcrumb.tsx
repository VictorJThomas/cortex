import Link from 'next/link';

/** The way back to a parent page that the main navigation does not link to. */
export function Breadcrumb({ href, children }: { href: string; children: string }) {
  return (
    <>
      <nav aria-label="Breadcrumb" className="min-w-0">
        <Link href={href} className="focus-ring transition-state block truncate rounded-badge py-1 text-label text-secondary hover:text-primary hover:underline">
          {children}
        </Link>
      </nav>
      <span aria-hidden className="text-muted">/</span>
    </>
  );
}
