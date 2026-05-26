import type { NextConfig } from "next";
import path from "path";

const nextConfig: NextConfig = {
  transpilePackages: ['@cortex/db'],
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
};

export default nextConfig;
