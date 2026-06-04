import type { NextConfig } from "next";
import path from "path";

const nextConfig: NextConfig = {
  transpilePackages: ['@cortex/db', '@cortex/shared'],
  turbopack: {
    root: path.resolve(__dirname, '../..'),
  },
  // Same-origin proxy to the Railway API. Browser hits /api/proxy/* on the
  // Vercel domain (so the session cookie is sent), Vercel forwards to Railway.
  // Avoids cross-site cookie blocking and CORS for client-side calls.
  async rewrites() {
    let api = (process.env.API_URL ?? '').trim().replace(/\/$/, '');
    if (!api) return [];
    // External rewrite destination must be an absolute URL with a protocol.
    if (!/^https?:\/\//.test(api)) api = `https://${api}`;
    return [
      { source: '/api/proxy/:path*', destination: `${api}/:path*` },
    ];
  },
  async headers() {
    // The browser only talks to the same-origin proxy, so connect-src 'self'
    // is sufficient. img-src keeps GitHub avatars + data URIs. Next.js needs
    // 'unsafe-inline'/'unsafe-eval' for its runtime (nonce-CSP is out of scope).
    const csp = [
      "default-src 'self'",
      "script-src 'self' 'unsafe-inline' 'unsafe-eval'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: https://avatars.githubusercontent.com",
      "font-src 'self' data:",
      "connect-src 'self'",
      "frame-ancestors 'none'",
      "base-uri 'self'",
      "form-action 'self'",
    ].join('; ');
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'Content-Security-Policy', value: csp },
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains; preload' },
        ],
      },
    ];
  },
};

export default nextConfig;
