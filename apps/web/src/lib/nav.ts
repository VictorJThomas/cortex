// Repositories lives at /dashboard, which is also the prefix of every other
// section, so its child routes are listed instead of prefix-matched.
const REPOSITORY_ROUTES = ['/dashboard/repositories', '/dashboard/conversations'];

/** The aria-current value of a navigation link: the page itself, or its section. */
export function navCurrent(href: string, pathname: string): 'page' | 'true' | undefined {
  if (pathname === href) return 'page';
  const roots = href === '/dashboard' ? REPOSITORY_ROUTES : [href];
  return roots.some((root) => pathname.startsWith(`${root}/`)) ? 'true' : undefined;
}
