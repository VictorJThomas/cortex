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
