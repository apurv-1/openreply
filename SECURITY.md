# Security policy

OpenReply handles Instagram access tokens, webhook payloads, and campaign data. Please report security issues responsibly.

## Supported versions

The active branch is `main`. Security fixes target `main` unless a maintainer asks otherwise.

## Reporting a vulnerability

Do not open a public GitHub issue for a vulnerability. Send a private report to the repository owner through GitHub, or email the address on the maintainer's GitHub profile.

Include a description, steps to reproduce, the impact, whether tokens or user data may be exposed, and a suggested fix if you have one.

## Sensitive areas

The parts most worth scrutiny:

- Instagram OAuth state verification
- Encrypted Instagram access tokens
- Meta webhook signature verification
- Workspace isolation
- Closed sign-up: only an existing user can sign in (`lib/auth-gate.ts`)
- The internal `/api/v1` API
- Public report pages
- Tracked link redirects
- Queue retry and dedupe behavior (`lib/queue/runner.ts`)
- Secret handling

## How the internal API is reached

`/api/v1` is for the reel publisher only.
The publisher reaches it through a service binding to the Worker's `InternalApi` entrypoint, which the internet cannot reach.
A request to `/api/v1` from the internet gets a 404 before Next.js sees it.
A request through the service binding must also carry `OPENREPLY_API_KEY` as its bearer token.
The key must be at least 32 characters, and a missing or short key refuses every request.
`cloudflare/worker.ts` and `lib/internal-auth.ts` hold both checks.

## Outbound writes

The Worker writes to Instagram, Facebook and YouTube only when `OUTBOUND_ENABLED` in `wrangler.jsonc` is `"true"`.
With any other value, those writes are logged as `[dry run]` and not sent.

## Secrets

Production secrets are set only with `npx wrangler secret put <NAME>`.
`npm run cf:build` refuses to build while a `.env` file exists in the project, because OpenNext would bundle it into the Worker.
Local secrets for `wrangler dev` go in `.dev.vars`, which git ignores.

Never commit any of these, and rotate one if it is exposed anywhere it could be logged:

- `NEXTAUTH_SECRET`, `ENCRYPTION_KEY`
- `OPENREPLY_API_KEY`
- `RESEND_API_KEY`
- `INSTAGRAM_APP_SECRET`, `FACEBOOK_APP_SECRET`, `WEBHOOK_VERIFY_TOKEN`
- `GOOGLE_CLIENT_SECRET`
- `ADAPTION_API_KEY`
- Cloudflare API tokens used to run Wrangler
- Live webhook payloads that contain user data

## Disclosure

Valid reports get acknowledged quickly, and fixes are prioritized by severity.
