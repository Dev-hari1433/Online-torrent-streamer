import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  // `export` produces plain files the API server can host itself (Render);
  // `standalone` is the separate Next.js server used by docker-compose.
  // Vercel packages the app itself.
  output: process.env.VERCEL ? undefined : process.env.NEXT_OUTPUT === 'export' ? 'export' : 'standalone',
  reactStrictMode: true,
};

export default nextConfig;
