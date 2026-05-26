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
    const api = (process.env.API_URL ?? '').replace(/\/$/, '');
    if (!api) return [];
    return [
      { source: '/api/proxy/:path*', destination: `${api}/:path*` },
    ];
  },
};

export default nextConfig;
