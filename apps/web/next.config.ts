import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  transpilePackages: ['@cortex/db'],
};

export default nextConfig;
