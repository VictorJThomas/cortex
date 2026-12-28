// Who is signed in, for the proxy and the sign-in page. They must agree: if one sends a
// visitor to the other while the other sends them back, the browser loops.

/** auth() can answer with an error object, which is truthy and has no user. */
export function isSignedIn(session: unknown): boolean {
  return Boolean((session as { user?: unknown } | null | undefined)?.user);
}

/**
 * The sign-in page for a visitor whose session the API did not accept. The web app may still
 * accept it, so this page must not send them back to the dashboard.
 */
export const REFUSED_SIGN_IN = '/sign-in?reason=refused';

/** Where the sign-in page sends a visitor, or null to show the button. */
export function signInPageRedirect(session: unknown, refused: boolean): '/dashboard' | null {
  return isSignedIn(session) && !refused ? '/dashboard' : null;
}

/** Where the proxy sends a request for a dashboard page, or null to let it through. */
export function signInRedirect(session: unknown, method: string): '/sign-in' | null {
  // A post carries a server action, which runs its own checks.
  if (method !== 'GET' && method !== 'HEAD') return null;
  return isSignedIn(session) ? null : '/sign-in';
}
