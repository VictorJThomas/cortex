import type { NextConfig } from "next";
import path from "path";

const nextConfig: NextConfig = {
  transpilePackages: ['@cortex/db', '@cortex/queue'],
  turbopack: {
    root: path.resolve(__dirname, '../..'),
  },
  env: {
    API_URL: process.env.API_URL,
  },
};

export default nextConfig;
