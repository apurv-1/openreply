import type { NextConfig } from "next";
import { initOpenNextCloudflareForDev } from "@opennextjs/cloudflare";

const nextConfig: NextConfig = {
  reactCompiler: true,
  turbopack: {
    root: process.cwd(),
  },
  // Build and dev tools that Next.js would otherwise trace into the server
  // bundle. OpenNext packs every .wasm it finds there into the Worker, and
  // these alone added about 16 MB (gzip) of engines that never run.
  outputFileTracingExcludes: {
    "*": [
      "node_modules/prisma/**",
      "node_modules/@prisma/dev/**",
      "node_modules/@prisma/schema-engine-wasm/**",
      "node_modules/@electric-sql/**",
      "node_modules/miniflare/**",
      "node_modules/wrangler/**",
      "node_modules/@cloudflare/workerd-*/**",
    ],
  },
};

// Gives `next dev` the Cloudflare bindings from wrangler.jsonc (local D1 and
// queues), so getCloudflareContext works in development. Not during builds,
// which need no bindings.
if (process.env.NODE_ENV === "development") {
  initOpenNextCloudflareForDev();
}

export default nextConfig;
