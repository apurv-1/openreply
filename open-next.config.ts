import { defineCloudflareConfig } from "@opennextjs/cloudflare";
import staticAssetsIncrementalCache from "@opennextjs/cloudflare/overrides/incremental-cache/static-assets-incremental-cache";

// The prerendered public pages (privacy, terms, templates) are served from the
// Worker's static assets, read-only, and cache interception answers them
// without starting Next.js. Every other page reads the database per request,
// so nothing needs revalidation, and no queue or tag cache is configured.
export default defineCloudflareConfig({
  incrementalCache: staticAssetsIncrementalCache,
  enableCacheInterception: true,
});
