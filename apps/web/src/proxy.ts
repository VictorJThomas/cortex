import { NextResponse } from 'next/server';
import { auth } from './lib/auth';
import { signInRedirect } from './lib/session-gate';

// The home page may show the public demo, so a visitor without a session is sent to
// the page that signs them in. The dashboard layout still checks the session itself.
export const proxy = auth((req) => {
  const to = signInRedirect(req.auth, req.method);
  if (to) return NextResponse.redirect(new URL(to, req.nextUrl));
});

export const config = {
  matcher: ['/dashboard/:path*'],
};
