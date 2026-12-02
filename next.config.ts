import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  /* config options here */
  reactCompiler: true,
  // Cloudflare quick tunnels change hostnames; allow their origin for HMR/dev assets.
  allowedDevOrigins: ["openreply.clipkit.cloud"],
  turbopack: {
    root: process.cwd(),
  },
};

export default nextConfig;
