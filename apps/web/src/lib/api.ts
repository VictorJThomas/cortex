import { REFUSED_SIGN_IN } from './session-gate';

// Normalize an API base URL: strip trailing slash, prepend https:// if protocol missing.
// Without a protocol, fetch() treats the value as a relative path and resolves it
// against the current origin (e.g. vercel.app/api-host/repositories → 404).
function normalize(url: string | undefined): string {
  if (!url) return '';
  const trimmed = url.trim().replace(/\/$/, '');
  if (!trimmed) return '';
  if (/^https?:\/\//.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

export const API_URL = normalize(process.env.NEXT_PUBLIC_API_URL);
export const SERVER_API_URL = normalize(process.env.API_URL);

// Same-origin proxy path for client-side calls (see next.config.ts rewrites).
// Keeps the session cookie attached — no cross-site cookie or CORS issues.
export const PROXY_BASE = '/api/proxy';

export class OfflineError extends Error {
  constructor() { super("Couldn't reach Cortex. Check your connection and try again."); this.name = 'OfflineError'; }
}

/**
 * Client-side fetch through the proxy. Redirects to the sign-in page on 401,
 * and converts network failures into a friendly OfflineError. `path` is relative
 * to PROXY_BASE (e.g. '/workspaces/current/usage').
 */
export async function apiFetch(path: string, init?: RequestInit): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(`${PROXY_BASE}${path}`, { credentials: 'include', ...init });
  } catch {
    throw new OfflineError();
  }
  if (res.status === 401 && typeof window !== 'undefined') {
    window.location.href = REFUSED_SIGN_IN;
    throw new Error('Unauthorized');
  }
  return res;
}
