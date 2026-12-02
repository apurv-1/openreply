# Stack

This page lists what OpenReply is built with and the Cloudflare pieces it runs on.
For the step-by-step setup, see [setup.md](setup.md).
For how the pieces fit together, see [cloudflare.md](cloudflare.md).

## Application

| Layer | Tool |
| --- | --- |
| Framework | Next.js 16 (App Router) and React 19 |
| Language | TypeScript 5 |
| Cloudflare build | OpenNext (`@opennextjs/cloudflare`) and Wrangler 4 |
| ORM and database | Prisma 7 with the `@prisma/adapter-d1` driver, Cloudflare D1 |
| Queues | Cloudflare Queues |
| Counters, locks, OAuth verifiers | A Durable Object, `Coordinator` |
| Auth | Auth.js / NextAuth 5 (email magic links) |
| Email | Resend (login links) |
| Validation | Zod 4 |
| Charts | Recharts 3 |
| Styling | Tailwind CSS 4 |
| Tests | Vitest 4 |
| Instagram | Official Meta Graph API (Instagram Login) |
| YouTube | YouTube Data API v3 (Google OAuth), public comment replies only |

## Runtime

Everything runs in one Cloudflare Worker named `openreply`, on the Workers free plan.
`cloudflare/worker.ts` is the entry point.

| Piece | What it does |
| --- | --- |
| `fetch` handler | Serves the dashboard, the OAuth callbacks and the Instagram webhook. |
| `InternalApi` entrypoint | Serves `/api/v1` to the reel publisher's service binding only. |
| Queue `openreply-dm` | Webhook jobs: matching a comment and sending the DM and public reply. |
| Queue `openreply-jobs` | Scheduled jobs: attaching the next reel, the YouTube sweep, token refresh, follower snapshots. |
| Queue `openreply-dead` | Dead-letter queue for both consumers. |
| Cron Trigger | One tick every 15 minutes; `cloudflare/schedule.ts` decides which jobs are due. |
| D1 database `openreply` | Campaigns, DM logs, accounts, sessions, tracked links, click events and the YouTube poll state. |
| `Coordinator` Durable Object | The per-account rate limiter, job leases, OAuth verifiers and other short-lived counters. |

Bindings, queue settings and the cron schedule are in `wrangler.jsonc`.
The free plan limits that shaped the code are in [cloudflare.md](cloudflare.md#free-plan-limits-that-shaped-the-code).

## Outside services

| Piece | Service | Free tier |
| --- | --- | --- |
| Login email | Resend | Free (3k emails/mo) |
| Instagram API | Meta app with Instagram Login | Free |
| YouTube API | Google Cloud project with the YouTube Data API v3 | 10,000 units a day |

## Environment variables

Names only.
Secrets are set with `npx wrangler secret put <NAME>`, and never live in the repository or in a `.env` file.
Full descriptions are in [setup.md](setup.md#environment-variables).

Plain settings in `wrangler.jsonc` under `vars`: `NEXTAUTH_URL`, `OUTBOUND_ENABLED`.

Secrets: `NEXTAUTH_SECRET`, `ENCRYPTION_KEY`, `OPENREPLY_API_KEY`, `RESEND_API_KEY`, `EMAIL_FROM`, `META_GRAPH_API_VERSION`, `INSTAGRAM_APP_ID`, `INSTAGRAM_APP_SECRET`, `FACEBOOK_APP_SECRET`, `WEBHOOK_VERIFY_TOKEN`.

For YouTube reply campaigns: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI`, and optionally `YOUTUBE_DAILY_QUOTA_CAP` and `YOUTUBE_MAX_REPLIES_PER_SWEEP`.

For written public replies: `ADAPTION_API_KEY`, and optionally `ADAPTION_MODEL`.
