#!/usr/bin/env node
/**
 * Refuses to build for Cloudflare while a .env file sits in the project.
 *
 * OpenNext copies the variables from .env, .env.production and similar files
 * into the Worker bundle (next-env.mjs), where anyone with the bundle could
 * read them. On Cloudflare every secret comes from `wrangler secret put`, so a
 * .env file here is a mistake, not configuration.
 */

import { readdirSync } from "node:fs";

const found = readdirSync(process.cwd()).filter(
  (name) => /^\.env(\..+)?$/.test(name) && name !== ".env.example"
);
if (found.length > 0) {
  console.error(
    `Refusing to build: ${found.join(", ")} would be bundled into the Worker. Move secrets to \`wrangler secret put\` and remove the file.`
  );
  process.exit(1);
}
