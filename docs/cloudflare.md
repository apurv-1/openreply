# openreply on Cloudflare

openreply runs as one Cloudflare Worker named `openreply`, on the Workers free plan.
This page explains what runs where and why.
The cutover from the Mac stack is in [cloudflare-cutover.md](cloudflare-cutover.md).

## What replaced what

| On the Mac | On Cloudflare |
| --- | --- |
| Next.js container | The same Next.js app, built by OpenNext (`npm run cf:build`) |
| Postgres | D1 database `openreply`, through Prisma's D1 adapter |
| BullMQ worker + Redis queue | Queues `openreply-dm` (webhook jobs) and `openreply-jobs` (scheduled jobs) |
| Redis counters, locks, OAuth verifiers | The `Coordinator` Durable Object |
| Redis YouTube cursor and poll times | The `YouTubePollState` table in D1 |
| cron container calling `/api/cron/*` | One Cron Trigger every 15 minutes (`cloudflare/schedule.ts`) |
| cloudflared tunnel | The Worker's custom domain |

## The entry point

`cloudflare/worker.ts` wraps the Worker that OpenNext generates and adds the rest.

- `fetch` serves the public site, the dashboard and the Instagram webhook.
  It answers 404 to `/api/v1` and `/api/internal` before Next.js sees the request, and it strips the internal-call header from every request.
- `InternalApi` is a named entrypoint that only a service binding can reach.
  The reel publisher binds it as `OPENREPLY` and calls `/api/v1` through it.
  The entrypoint marks the request with a token that exists only in the Worker's memory, and `/api/v1` also still requires the `OPENREPLY_API_KEY` bearer.
- `queue` takes one message at a time from both queues and posts it, inside the Worker, to `/api/internal/jobs`.
  There `lib/queue/runner.ts` runs it.
- `scheduled` runs every 15 minutes and queues the jobs that are due (see below).
- `Coordinator` is exported here because Durable Object classes must be exported from the entry point.

## Jobs and their guarantees

Cloudflare Queues deliver every message at least once and have no job ids.
`lib/queue/runner.ts` restores what BullMQ gave:

- One consumer per job id at a time.
  Checking the done marker and taking the lease are one Coordinator call (`beginJob`), so two copies cannot both start.
  A copy that arrives while the lease is held is sent back with a five-minute delay.
- A job that succeeded is never run again for a week, through a done marker.
  A webhook that Meta delivers twice is dropped this way.
- A failed DM job is tried three times in all, 5, 15 and 45 minutes apart.
  After the last try, the failure is written to `OperationalEvent` and shows on the diagnostics page, and the job is marked done so no stray copy starts its retries over.
  The Coordinator also records which attempt comes next, so a stray older copy that arrives during the retries is dropped.
- A job that keeps getting killed by a Worker limit never reaches its error handling.
  The Coordinator counts its unfinished starts, and after four the job is recorded as failed and dropped instead of rerunning forever.
- A job that continues in a new message (`ContinueLater`) must make progress each time, and carries a count; after 40 continuations it is recorded as failed.

If the app cannot take a message at all, for example because D1 or the Coordinator is down or out of its daily quota, Cloudflare redelivers it.
The delay doubles from a minute to an hour, for about 15 hours, inside the free plan's 24-hour retention.
A message that still fails goes to `openreply-dead`, whose consumer logs its ids and records it as an `OperationalEvent`.

Within a job, the existing checks still apply.
`DmLog` holds one row per campaign and comment, and a comment whose DM is `SENT` is never sent again.
Instagram itself also accepts only one private reply per comment.
Every send is guarded by a marker written before it (`lib/queue/send-once.ts`): the comment's DM, public comment replies, written replies, and direct messages after a button tap.
If a run is killed after a send, the retry finds the marker and does not send again; a missing reply is preferred to a duplicate.
A marker is removed only when Instagram answered with an error, which means nothing was sent.
Button taps re-send the reveal on purpose, but they share one marker per campaign and person with the five-minute read fallback, so the fallback never adds a second reveal.

The cron tick queues these jobs, by the tick's scheduled time in UTC:

| Job | When |
| --- | --- |
| `attach-next-reel` | every tick (every 15 minutes) |
| `youtube-sweep` | the first tick of each hour |
| `refresh-tokens` | 05:00 |
| `snapshot-followers` | 07:00 |

`youtube-sweep` lists the due campaigns and queues one `youtube-campaign` job for each.
The campaigns of one sweep share its reply cap through the Coordinator.

## Free plan limits that shaped the code

**50 subrequests per invocation.**
Every D1 query, Durable Object call, queue send and fetch counts toward it, and going over fails the invocation partway through.
`cloudflare/worker.ts` counts them per invocation.
Jobs that can grow check the count through `lib/cloudflare/budget.ts`.
When they run low, they stop at a safe point and throw `ContinueLater`, and the runner sends the same job again at once.
The YouTube sweep, the DM job (one comment matching several campaigns) and the daily jobs all do this.
Each queue consumer takes one message per invocation, so messages never share a budget.

The job runner keeps five subrequests back from what jobs see, so it can always record a job's outcome.
Lock polling is short (about six tries) for the same reason.

**Daily quotas as an attack surface.**
D1 writes (100,000 a day) and Durable Object requests (100,000 a day) are shared with the DM jobs.
Routes anyone can call must not spend them per request.
`/r/<slug>` records one click per visitor and link per ten minutes, deduplicated in the edge cache.
An unsigned webhook is logged once per ten minutes through the same cache.
`/api/health` caches its answer for 30 seconds.
The magic-link sign-in still writes a token and sends an email per request, as it did on the Mac.
A Cloudflare rate-limiting rule on `/api/auth/*`, `/r/*` and `/api/health` closes the rest; the free plan includes one rule.

**10 ms of CPU per invocation.**
Waiting on the network does not count.
Measure the dashboard after each deploy (`wrangler tail` shows CPU per request).

**Queues: 10,000 operations a day.**
A message costs three: write, read and delete.
That leaves room for about 3,000 comments a day after the cron jobs.
A viral reel past that would make the webhook fail.
Meta retries a failed webhook for a while, but past that point Workers Paid is the fix.

**D1: 100,000 rows written and 5 million read a day.**

## The outbound switch

`OUTBOUND_ENABLED` in `wrangler.jsonc` must be `"true"` for the Worker to write to Instagram, Facebook, YouTube or the reply writer.
With any other value, the guarded fetch in `cloudflare/worker.ts` handles those calls instead of sending them.
It answers Meta and YouTube writes with a fake success and logs `[dry run]`, so the whole DM path can be tested without anyone receiving a message.
Writes to any other host fail.
Google token refresh, Instagram's OAuth code exchange and the sign-in email are always allowed.
`refresh-tokens` also skips the Instagram token refresh while the switch is off, because the Mac refreshes the same tokens.
The YouTube sweep does not run while the switch is off: its fake replies would be recorded as sent in the copied data.

## Transactions

D1 has no interactive transactions, and Prisma's D1 adapter runs `$transaction` as separate statements without rollback.
The code does not rely on them.

- The DM usage counter is a single conditional `UPDATE`.
- The two places that used Postgres advisory locks use `withLock` from `lib/cloudflare/coordinator.ts`:
  - reply rotation;
  - one campaign per post from `/api/v1`.
- The invitation writes are idempotent, so a retry finishes them.

## Commands

```bash
npm run cf:build          # OpenNext build; refuses while a .env file exists
npx wrangler deploy       # deploy what cf:build produced
npm run db:migrate:remote # apply migrations/ to D1
npx wrangler tail         # live logs, including CPU time per request
```

New migrations come from `npx prisma migrate diff --from-local-d1 --to-schema prisma/schema.prisma --script`, saved as the next file in `migrations/`.
