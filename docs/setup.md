# Setup

Everything you need to get OpenReply running end to end, in one place: hosting, the domain, environment variables, and the Meta app. Read it in order. The code deploys in minutes. The Meta side is the part that takes real time, so budget an afternoon the first time.

If you would rather have an AI assistant drive most of this, skip to [Set it up with an AI assistant](#set-it-up-with-an-ai-assistant) at the end and come back here when it asks for specifics.

## How it is built

OpenReply is two processes and two datastores.

- Web app and API: Next.js. Serves the dashboard, the OAuth callback, and the incoming webhook. Runs well on Vercel.
- Worker: a long-running Node process (`npm run worker`) that consumes the send queue and polls YouTube reply campaigns. It cannot run on Vercel, because serverless functions are short-lived and a queue consumer has to stay up. Railway, Render, Fly, or any always-on box works.
- PostgreSQL: campaigns, logs, accounts, sessions.
- Redis: the BullMQ send queue and the per-account rate limiter.

The web app and the worker must share the same `DATABASE_URL`, the same `REDIS_URL`, and the same `ENCRYPTION_KEY`. The web app writes an encrypted Instagram token; the worker decrypts it to send. Different keys mean every send fails to decrypt.

## What you need first

- A Facebook account. Meta developer registration is built on it. There is no Instagram-only path.
- An Instagram Business or Creator account. A personal account cannot be connected. Switch it in the Instagram app under Settings, Account type, if needed.
- A [Resend](https://resend.com) account for login emails, with a verified sender domain. Login is email magic links only, so without this nobody can sign in.
- Somewhere to host. The recommended setup, used throughout this guide, is Vercel for the web app and Railway for the worker plus Postgres and Redis. Both have free tiers that are enough to run this for a single account. The other option is one always-on Mac running everything in Docker behind a Cloudflare tunnel, described in [Run it on a Mac](#run-it-on-a-mac).

## Hosting and your domain

You do not need to buy a domain. Deploying the web app to Vercel gives you a free public URL like `your-app.vercel.app`, and that URL is what everything else points at: `NEXTAUTH_URL`, the Meta OAuth redirect, and the Meta webhook callback all use it. If you want a custom domain later you can add one, but it is optional and you can launch without it.

Recommended split:

- Web app: Vercel. You get `your-app.vercel.app` for free on deploy.
- Worker, Postgres, Redis: Railway.

Do Railway first, because Vercel needs the database URLs from it.

### Step 1: Railway (Postgres, Redis, worker)

1. Create a Railway account and a New Project.
2. In the project, click New, then Database, then Add PostgreSQL.
3. Click New, then Database, then Add Redis.
4. Add the worker: click New, then GitHub Repo, and select your fork of this repo. Railway detects the Node app.
5. Open the worker service's Settings and set the Build Command and Start Command:
   ```
   Build Command:  npm run db:generate
   Start Command:  npm run worker
   ```
   The worker only needs the generated Prisma client, not `next build`. Do not leave the build as the default `npm run build`: it runs `next build` needlessly, and any build step that reaches the database (like `prisma migrate deploy`) fails here, because the worker cannot connect to Postgres at build time. Migrations are applied by the web app's `vercel-build` (Step 3) and by the manual `db:migrate` below, never by the worker.
6. Open the worker service's Variables and add all the environment variables from the [table below](#environment-variables). For the worker, use Railway's internal database and Redis hostnames (they look like `postgres.railway.internal` and `redis.railway.internal`); inside Railway's network they are faster and free of egress. `NEXTAUTH_URL` is your Vercel domain. `ENCRYPTION_KEY` must be the exact same value you will use on Vercel.

Getting the connection URLs. Open the Postgres service, then its Variables or Connect tab. You will see two URLs:

| Variable | Host | Use it for |
| --- | --- | --- |
| `DATABASE_URL` | `postgres.railway.internal` | the Railway worker only |
| `DATABASE_PUBLIC_URL` | `*.proxy.rlwy.net` | Vercel, and running migrations from your machine |

Redis is the same: `REDIS_URL` (internal) for the worker, `REDIS_PUBLIC_URL` (public proxy) for Vercel.

Vercel runs outside Railway's private network, so if you give Vercel an internal `*.railway.internal` URL it will hang and time out. Always give Vercel the public URLs.

### Step 2: Migrate the production database

Run once from your machine, using the public Postgres URL:

```bash
DATABASE_URL="postgresql://...proxy.rlwy.net.../railway" npm run db:migrate
```

### Step 3: Vercel (web app, and your domain)

1. Create a Vercel account and Add New Project, importing your fork. It auto-detects Next.js.
2. Under the project's Settings, then Environment Variables, add every variable from the [table below](#environment-variables). Use these values:
   - `NEXTAUTH_URL`: your Vercel domain, for example `https://your-app.vercel.app`. This is the free domain Vercel assigns on deploy.
   - `DATABASE_URL` and `REDIS_URL`: the public Railway URLs (`DATABASE_PUBLIC_URL` and `REDIS_PUBLIC_URL` from Railway).
   - `ENCRYPTION_KEY`: the exact same value as on the worker.
3. Deploy. The build runs `prisma generate` before `next build`, so the Prisma client is generated even though it is gitignored.
4. The daily token-refresh cron is wired up in `vercel.json`.

Note on crons: Vercel's free plan allows each cron to run at most once per day. The repo's crons are set to daily for that reason. The YouTube reply poller does not use a Vercel cron; it runs inside the worker on its own interval, so the free plan is not a constraint there. Set `CRON_SECRET` to at least 32 characters: Vercel sends it as the bearer token on every cron call, and the cron routes refuse every request when it is unset or shorter.

Optional custom domain: if you want `openreply.yoursite.com` instead of the Vercel URL, add it in Vercel under Domains and make it primary. Then update `NEXTAUTH_URL` and the two Meta URLs (Step 7 and Step 8 below) to the new domain, and update the worker's `NEXTAUTH_URL` too, or tracked links in DMs will point at the old domain.

## Run it on a Mac

This is the alternative to Vercel and Railway: the whole stack runs in Docker on one always-on Mac.
It runs on the Mac first, with no public hostname.
A Cloudflare named tunnel adds the public hostname later.
The examples use `openreply.clipkit.cloud`; replace it with your own hostname.

### What runs

`compose.production.yml` is the production stack, and it is separate from the development file `docker-compose.yml`.
The two files use different compose project names (`openreply-prod` and `openreply-dev`), so they never share containers or volumes.
A checkout from before the development file had a project name runs it as `openreply`, which is a third name, so it cannot touch the production stack either.

| Service | What it does |
| --- | --- |
| `postgres` | PostgreSQL 16, in the `openreply-prod_pgdata` volume. No host port. |
| `redis` | Redis 7 with a password and append-only persistence. No host port. |
| `migrate` | Runs `prisma migrate deploy` once per `up`, then exits. `web` and `worker` start only after it succeeds. |
| `web` | `next start` on port 3000. Published on the Mac at `127.0.0.1:3555` only. Also joins the external `reels` network as `openreply-web`, so other local stacks can call it without leaving the Mac. |
| `worker` | The DM worker and the YouTube reply poller. |
| `cron` | Busybox `crond`. Calls the four cron routes on `web` over the internal network (schedule below). |
| `cloudflared` | The tunnel. It starts only with the `tunnel` profile, so the rest of the stack runs before a tunnel exists. |

`web`, `worker` and `migrate` share one image built from the `Dockerfile`.
Migrations run when the stack starts, never while the image builds.

Run the stack only from the checkout you keep.
The build context, `.env` and the cron container's scripts all come from that directory, and after a reboot Docker restarts the containers from it.
If that directory is deleted, the `cron` container restarts in a loop.

The cron container runs these jobs, in UTC:

| Route | Schedule | Why |
| --- | --- | --- |
| `attach-next-reel` | every 15 minutes | A "next reel" campaign should bind within minutes of the reel going live. The once-a-day limit only existed because of Vercel's free plan. |
| `pull-campaigns` | every 5 minutes | Fetches campaign requests from the reel publisher and checks in with it. See [Campaigns from the reel publisher](#campaigns-from-the-reel-publisher). |
| `refresh-tokens` | 05:00 daily | Same time as `vercel.json`. |
| `snapshot-followers` | 07:00 daily | Same time as `vercel.json`. |

Each run writes one line to `docker compose -f compose.production.yml logs cron`.
Busybox `crond` does not run jobs it missed while the Mac was off.

### Who can reach what

The public hostname reaches only `web`.
The cron routes and the internal `/api/v1` API refuse any request that came through the tunnel, and they answer it with a 404.
The app recognises tunnel traffic by the `Cf-Ray` and `Cf-Connecting-Ip` headers, which Cloudflare's edge adds to every request it forwards.
A Cloudflare WAF rule blocks the same paths at the edge as a second layer (step 3 of the tunnel setup).
The cron routes also require `CRON_SECRET` as the bearer token, and they refuse every request when it is unset or shorter than 32 characters.

### Environment

Add these to `.env` next to the variables in the [table below](#environment-variables):

| Variable | Used by | Value |
| --- | --- | --- |
| `POSTGRES_PASSWORD` | postgres, and the database URL compose builds for the app | `openssl rand -hex 24`. Hex needs no URL encoding. |
| `REDIS_PASSWORD` | redis, and the Redis URL compose builds for the app | `openssl rand -hex 24` |
| `CRON_SECRET` | web, cron | `openssl rand -hex 32`. Required, at least 32 characters, with no fallback. |
| `OPENREPLY_API_KEY` | web (`/api/v1`, `pull-campaigns`) | `openssl rand -hex 32`. At least 32 characters. It must equal the reel publisher's `OPENREPLY_API_KEY` secret, because openreply sends it as the bearer when it pulls from the publisher. |
| `PUBLISHER_URL` | web (`pull-campaigns`) | Optional. Where the reel publisher runs. Defaults to `https://openreply.clipkit.cloud/publish`. |
| `COMPOSE_PROFILES` | compose | Leave it unset until the tunnel exists. Then set it to `tunnel`, so `cloudflared` starts. |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | web, worker | Optional, for YouTube reply campaigns. See [YouTube reply campaigns](#youtube-reply-campaigns). |
| `GOOGLE_REDIRECT_URI` | web | `http://127.0.0.1:3555/api/youtube/callback` on the Mac. |

The tunnel token does not go in `.env`.
Every variable in `.env` reaches the app containers, and only `cloudflared` needs the token.
It goes in its own file, `.env.tunnel`, which git and the Docker build both ignore (step 1 of the tunnel setup).

Keep `DATABASE_URL` and `REDIS_URL` pointing at localhost for `npm run dev`.
`compose.production.yml` overrides both for the containers, using the two passwords above.

`NEXTAUTH_URL` depends on whether the tunnel exists yet:

- Before the tunnel, set `NEXTAUTH_URL=http://127.0.0.1:3555` and use the dashboard at that address, from a browser on the Mac.
  Magic-link sign-in always returns to `NEXTAUTH_URL`, so a public hostname that nothing serves yet would make sign-in impossible.
- After the tunnel, set `NEXTAUTH_URL=https://openreply.clipkit.cloud` and use the dashboard at the public hostname.

### Before the tunnel exists

On the Mac alone, the dashboard and YouTube reply campaigns work, and openreply still pulls campaign requests from the reel publisher, because the Mac makes that call outward.
Instagram works only in part, for two reasons:

- Meta cannot reach the Mac, so comment webhooks do not arrive, and Instagram campaigns act on nothing until the tunnel is up.
- Tracked links in DMs are built from `NEXTAUTH_URL`.
  While it is `http://127.0.0.1:3555`, a DM that contains `{link}` sends the commenter a link that only this Mac can open.
  So do not start an Instagram campaign whose DM has a link until the tunnel is up and `NEXTAUTH_URL` is the public hostname.

### First start, and moving existing data in

Do this once, in this order, from the checkout you keep.

1. Stop the old deployment's background work first.
   If the old worker keeps running, it and the Mac worker each keep their own `DmLog`, so every commenter gets two DMs or two public replies, and both refresh the same Instagram tokens.
   - In Railway, remove the worker service, or scale it to zero.
   - In Vercel, open the project's Settings, then Cron Jobs, and disable them.
   Leave the Vercel web deployment up for now.
   Meta still sends webhooks there and still checks the privacy, terms and data-deletion pages on that domain until you [point Meta at the new hostname](#point-meta-at-the-new-hostname).
   The old deployment's comment webhooks are no longer acted on once its worker is gone, so point Meta at the new hostname soon after.

2. Start PostgreSQL on its own:

   ```bash
   docker network inspect reels >/dev/null 2>&1 || docker network create reels
   docker compose -f compose.production.yml up -d postgres
   ```

   The `openreply-prod_pgdata` volume is new, so PostgreSQL takes `POSTGRES_PASSWORD` from `.env` when it creates the database.

3. Copy the real data in, before `migrate` or `web` ever run.
   Start from an empty database, so the tables in the dump match the migration history in the dump:

   ```bash
   docker compose -f compose.production.yml exec -T postgres psql -U postgres -d postgres \
     -c "DROP DATABASE IF EXISTS openreply WITH (FORCE);" -c "CREATE DATABASE openreply;"
   ```

   If the current data lives in a standalone local container named `openreply-postgres`:

   ```bash
   docker start openreply-postgres
   docker exec openreply-postgres pg_dump -U postgres -d openreply --no-owner --no-acl > "$TMPDIR/openreply.sql"
   docker stop openreply-postgres
   docker compose -f compose.production.yml exec -T postgres psql -U postgres -d openreply < "$TMPDIR/openreply.sql"
   ```

   If the current data lives in a hosted database such as Neon, dump it with the `pg_dump` of the hosted server's major version, not the Mac's own.
   A `pg_dump` older than the server refuses to run.
   Check the version with `docker run --rm postgres:17 psql "<the hosted database URL>" -tAc 'show server_version'`, then use the matching image:

   ```bash
   docker run --rm postgres:17 pg_dump "<the hosted database URL>" --no-owner --no-acl > "$TMPDIR/openreply.sql"
   docker compose -f compose.production.yml exec -T postgres psql -U postgres -d openreply < "$TMPDIR/openreply.sql"
   ```

   A dump from PostgreSQL 17 starts with `SET transaction_timeout = 0`, which PostgreSQL 16 rejects with one error.
   That error is harmless, and the rest of the dump still loads.
   Delete `$TMPDIR/openreply.sql` afterwards, because it holds every stored token in encrypted form and every commenter's data.

4. `ENCRYPTION_KEY` in `.env` must be the key the old deployment used.
   With any other key, every stored Instagram token fails to decrypt.

5. Start everything:

   ```bash
   docker compose -f compose.production.yml up -d --build
   ```

   This builds the image, applies any pending migrations, and starts the rest.
   Check it from the Mac with `curl -s 127.0.0.1:3555/api/health`.
   Remove the old standalone container only after the dashboard shows your campaigns: `docker rm openreply-postgres`.

To update later, pull the code and run the same `up -d --build` command.

### Cloudflare tunnel

The tunnel is remotely managed and runs with its token, so its public hostname is configured in the Cloudflare dashboard, not in a local file.

1. In Zero Trust, open Networks, then Tunnels, then Create a tunnel.
   Choose Cloudflared and name it `openreply`.
   Create `.env.tunnel` next to `.env` with one line, `TUNNEL_TOKEN=<the token>`, using an editor so the token stays out of your shell history.
   Then run `chmod 600 .env.tunnel`, and add `COMPOSE_PROFILES=tunnel` to `.env`.
2. Add a public hostname: `openreply.clipkit.cloud`, with an empty path, service type `HTTP`, and URL `web:3000`.
3. Block the internal paths at the edge.
   In the `clipkit.cloud` zone, open Security, then WAF, then Custom rules, and add a rule named "openreply internal paths".
   Use this expression, with the action Block:
   ```
   (http.host eq "openreply.clipkit.cloud" and (starts_with(lower(http.request.uri.path), "/api/v1") or starts_with(lower(http.request.uri.path), "/api/cron")))
   ```
   The expression has no trailing slash and lowercases the path, so `/api/v1` and `/API/V1/` are blocked too.
   A public hostname cannot return a status code on its own, so the block lives in the WAF.
   The app refuses tunnel traffic on those paths anyway, so this rule is a second layer, not the only one.
4. In the same zone, open Security, then Bots, and check that Bot Fight Mode is off.
   Bot Fight Mode can challenge Meta's webhook requests, and on the free plan no WAF rule can exempt them, so webhooks would fail without any error in openreply.
5. Set `NEXTAUTH_URL=https://openreply.clipkit.cloud` in `.env`, then apply both changes:

   ```bash
   docker compose -f compose.production.yml up -d
   ```

   Compose recreates `web` and `worker` with the new `NEXTAUTH_URL` and starts `cloudflared`.
   Check that `https://openreply.clipkit.cloud/login` loads, and sign in there from now on.

### Point Meta at the new hostname

Do this once the tunnel is up.
All of it is in the Meta app dashboard (Steps 7 to 9 below describe the same pages).

1. OAuth redirect (Step 7): add `https://openreply.clipkit.cloud/api/instagram/callback`.
   Keep the old one listed until the old deployment is gone.
2. Webhook (Step 8): set the callback URL to `https://openreply.clipkit.cloud/api/webhook`.
   Paste `WEBHOOK_VERIFY_TOKEN` from `.env` into the verify-token field and click Verify and save.
   This only succeeds while the tunnel is running.
3. Still in Step 8, check that the `comments` field is still subscribed.
   Then click Test next to `comments`, then Send to My Server, and check that a row appears in the `WebhookEvent` table.
4. Publish page (Step 9): change the privacy policy, terms of service and data deletion URLs to `https://openreply.clipkit.cloud/privacy`, `/terms` and `/data-deletion`.
   Meta checks these URLs, and if they stop loading, it can restrict the app.
5. Check that the app is still in Live mode.
   In Development mode, Meta delivers only the console's Test events.
6. Only now delete the old deployment: the Vercel project and the Railway services.
   Remove the old OAuth redirect from Step 7 too.

### Keep the Mac running

If the Mac sleeps or is off, every service stops, webhooks fail, and `snapshot-followers` loses that day's follower count for good.

- In System Settings, open Energy (or Battery, then Options) and turn on "Prevent automatic sleeping when the display is off".
  Turn on "Start up automatically after a power failure" too, where the Mac offers it.
- A MacBook sleeps when its lid closes, unless it has power and an external display.
  Keep the lid open.
- In Docker Desktop's settings, turn on starting Docker Desktop when you sign in.

Docker Desktop starts only after a user signs in, not when the Mac boots.
After a restart or a power cut, every service stays down until someone signs in.
To bring the stack back without anyone there, turn on automatic sign-in in System Settings, then Users and Groups.
macOS does not allow automatic sign-in while FileVault is on, so this is a choice between disk encryption and coming back on its own.
Once Docker Desktop is running, every service except `migrate` has `restart: unless-stopped`, so the stack comes back by itself.

## Environment variables

Copy `.env.example` to `.env` for local work, or set these in Vercel and Railway for hosting.

| Variable | What it is |
| --- | --- |
| `NEXTAUTH_URL` | Your public URL. Your Vercel domain in production, your tunnel URL locally. |
| `NEXTAUTH_SECRET` | Random secret. `openssl rand -base64 32` |
| `CRON_SECRET` | Random secret protecting the cron routes. `openssl rand -hex 32`. Required: the cron routes refuse every request when it is unset or shorter than 32 characters. |
| `ENCRYPTION_KEY` | 32-byte hex. `openssl rand -hex 32`. Encrypts Instagram tokens. Identical across web and worker. |
| `DATABASE_URL` | PostgreSQL connection string. Public Railway URL on Vercel; internal on the worker. |
| `REDIS_URL` | Redis connection string. Must support blocking commands, so an HTTP-only Redis will not work with BullMQ. |
| `RESEND_API_KEY` | Resend key. Login is email magic links only, so without this nobody can sign in. |
| `EMAIL_FROM` | A sender on a domain you verified in Resend. The placeholder will not deliver. |
| `META_GRAPH_API_VERSION` | Graph API version, for example `v25.0`. |
| `INSTAGRAM_APP_ID` | From the Meta app, see Step 6. |
| `INSTAGRAM_APP_SECRET` | From the Meta app. |
| `FACEBOOK_APP_SECRET` | From the Meta app. |
| `WEBHOOK_VERIFY_TOKEN` | Any random string. You paste the same value into Meta's webhook config. |

`ENCRYPTION_KEY` must be exactly 64 hex characters or the app throws on boot.

Optional, for YouTube reply campaigns:

| Variable | Default | What it does |
| --- | --- | --- |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | none | The Google OAuth client. Without them the Connect YouTube button reports the missing names. |
| `GOOGLE_REDIRECT_URI` | none | Where Google returns after sign-in. A loopback address for a Desktop client. |
| `YOUTUBE_POLL_INTERVAL_MS` | `3600000` | How often the worker's YouTube sweep runs (1 hour). Campaigns older than 30 days are polled every 6 hours. |
| `COMMENT_POLL_LOOKBACK_HOURS` | `72` | How far before a new campaign's creation the YouTube sweep looks for comments. |
| `YOUTUBE_DAILY_QUOTA_CAP` | `8000` | The YouTube Data API units openreply may use per day, out of the project's 10,000. |
| `YOUTUBE_MAX_REPLIES_PER_SWEEP` | `20` | Max replies one sweep sends across all campaigns (50 units each). |

Optional, for written public replies (see "Written replies" below):

| Variable | Default | What it does |
| --- | --- | --- |
| `ADAPTION_API_KEY` | none | Adaption API key. Without it, campaigns with a reply context post no public replies. |
| `ADAPTION_MODEL` | `glm-5.2` | The Adaption model that writes the replies. |

## Campaigns from the reel publisher

The reel publisher runs on Cloudflare, and it creates one reply campaign for every reel it posts.
The Mac can be off for long stretches, so posting never waits for openreply.
The publisher cannot call openreply's `/api/v1` API either, because that API refuses every request that comes through the tunnel.
Instead, the publisher keeps the campaign requests it would have sent in an outbox, and openreply pulls them.

Every 5 minutes, the `pull-campaigns` cron route does three things in order.
First, it fetches the outbox with `GET <PUBLISHER_URL>/openreply/outbox`.
Second, it applies each request one at a time, through the same code as `POST /api/v1/campaigns`.
Third, it sends the results back with `POST <PUBLISHER_URL>/openreply/outbox`, together with every Instagram account and YouTube channel openreply has and whether each one is connected.

That POST is also a check-in, so openreply sends it even when the outbox is empty.
The publisher uses the latest check-in to decide whether an account is connected.
When the Mac has not checked in for 30 minutes, the publisher still posts, and the campaign is created once the Mac is back.
Applying a request twice is safe, because a campaign is created once per account and post and then only updated.

Both calls send `OPENREPLY_API_KEY` as the bearer token, so it must equal the publisher's secret of the same name.
That key only lets the Mac exchange campaign requests with the publisher, and the publisher accepts no other key on those two routes.
`PUBLISHER_URL` is optional and defaults to `https://openreply.clipkit.cloud/publish`.
When the publisher cannot be reached, the cron log shows the run as failed, and one warning per hour appears in the operational events.

## YouTube reply campaigns

YouTube has no DMs and no comment webhooks.
A YouTube campaign therefore replies publicly to matching comments on one video, and the worker finds new comments by polling.
YouTube campaigns are created by the reel publisher, through the requests openreply pulls from it (see [Campaigns from the reel publisher](#campaigns-from-the-reel-publisher)).
The dashboard shows them, pauses them and deletes them, but it does not create or edit them.

### Google client

Use a Google OAuth client of type "Desktop app" with the YouTube Data API v3 enabled.
The reel publisher's client works, and sharing it costs nothing extra in setup.
Keep the client's publishing status "In production", or Google expires its refresh tokens after 7 days.
A Desktop client accepts any `http://127.0.0.1:<port>/<path>` redirect, so no change is needed in Google Cloud Console.
Set `GOOGLE_REDIRECT_URI=http://127.0.0.1:3555/api/youtube/callback` on the Mac.

### Connect a channel

Open Settings, then YouTube, then Connect YouTube, from a browser on the Mac itself.
Google returns the browser to `127.0.0.1:3555`, which no other device can reach.
After sign-in, openreply sends you back to `NEXTAUTH_URL`.
Connecting the same Google account here and in the publisher gives each its own refresh token, and neither revokes the other.

### Quota

Google gives a project 10,000 units a day and resets the count at midnight Pacific time.
A comment list page costs 1 unit and a reply costs 50.
openreply stops at `YOUTUBE_DAILY_QUOTA_CAP`, 8,000 by default.
If the publisher shares the Google project, the remaining 2,000 units cover one upload a day (about 1,750 units).
New campaigns are polled every 5 minutes for 3 days, then hourly until 30 days, then every 6 hours, so listing stays cheap as campaigns pile up.
When the cap is reached, one warning appears in the operational events and replies resume after midnight Pacific.

### Spam filters

Templated replies on every comment can be held by YouTube's spam filters.
Written replies avoid the pattern. A campaign without a reply context gives each comment the reply text used least so far on that campaign.
Either way, each sweep sends at most `YOUTUBE_MAX_REPLIES_PER_SWEEP` replies.
A reply that fails is tried up to 3 times, and the newest failure shows on the campaign as "Last failed reply".
If Google rejects the channel's refresh token, Settings shows the channel as needing to be connected again, and its campaigns pause until it is.

## Written replies

A campaign can carry a reply context: what the post says, such as its title, caption, description and pinned question.
The reel publisher sends one with every campaign it creates, and sends it again whenever it changes.
For such a campaign, ordinary comments get a public reply written for that one comment.
On YouTube that is every comment the campaign matches.
On Instagram it is every top-level comment on the campaign's own post that has no trigger word.
Those comments get no DM, and replies inside a comment thread are left alone.

Instagram comments with a trigger word work as before.
They get the DM and a public reply from the campaign's rotation, because that reply only has to say the DM was sent.

The worker sends the context and the comment to a model on [Adaption](https://docs.adaptionlabs.ai), through its OpenAI-compatible chat completions endpoint.
The model either writes a short reply or decides that no reply is better, for spam, insults, jokes that need no answer and anything off topic.
The code and the prompt are in `lib/replies/writer.ts`.

The written text is recorded before it is sent, so a retry posts the same text without asking the model again.
YouTube records each outcome in its reply log, with `SKIPPED` for a comment the model left alone.
Instagram records ordinary comments in `InstagramReplyLog`, apart from the DM log, so DM counts and plan limits only count DMs.
When the model cannot be reached or its answer breaks a rule, such as a link or a reply over 280 characters, nothing is posted.
YouTube asks again on the next sweep.
Instagram tries the comment again with the worker's backoff, up to 3 times.
A campaign without a reply context keeps the old behaviour and rotates through its list of replies.

## The Meta app

This is the slow part. The code works out of the box; getting Meta to send you comment events is where people lose an afternoon. Every step here exists because skipping it breaks something later. Have your Vercel domain from Step 3 ready, you will paste it in a few times.

### Step 4: Create the Meta app

Go to [developers.facebook.com/apps](https://developers.facebook.com/apps) and create an app.

- App type: Business.
- Contact email: one you actually check.

When it asks you to add a use case, filter to All, then choose Manage messaging and content on Instagram. Do not pick "Create and manage ads with Marketing API", and do not pick "Authenticate with Facebook Login". OpenReply uses Instagram Login. Picking the Facebook Login variant makes the OAuth flow fail later with a mismatched client error.

If you accidentally added the Marketing API use case, remove it. It has its own heavy review requirements and can block publishing.

### Step 5: Collect the three secrets

There are two app secrets and two app IDs, which is confusing. Here is what maps to what.

| Environment variable | Where it lives |
| --- | --- |
| `INSTAGRAM_APP_ID` | Instagram, API setup with Instagram login. A number like `2036...` |
| `INSTAGRAM_APP_SECRET` | Same page, click Show |
| `FACEBOOK_APP_SECRET` | App settings, Basic, App secret, click Show |

The Instagram app ID is not the same number as the Facebook App ID shown on the Basic settings page. Use the one under the Instagram product.

OpenReply verifies webhook signatures against both `FACEBOOK_APP_SECRET` and `INSTAGRAM_APP_SECRET`, so you do not have to guess which one Meta signs with. Set both.

### Step 6: Add your Instagram account as a tester, and accept the invite

This is the step people miss, and it produces the error "Insufficient Developer Role" on the Instagram login screen. In development, only accounts that have a role on your app can connect. Even your own account has to be added and accept.

There are two halves. Both are required.

Half one, on the Meta side. In the app dashboard, open App roles, then Roles (in the newer console this is also reachable from the Instagram product under "Generate access tokens"). Find the section for Instagram testers, click add, and enter the exact Instagram username of the account you want to connect. Send the invite.

Half two, on the Instagram side. This is the part that gets skipped. Open Instagram as that account (the phone app is easiest):

1. Go to your profile, then the menu, then Settings and activity.
2. Open Apps and websites (older versions: Website permissions, then Apps and websites).
3. Open Tester invites.
4. Accept the invite from your app.

Until you accept here, the account is not really a tester and the login will keep failing. If you do not see the invite, double-check you sent it to the exact username and that the account is a Business or Creator account.

### Step 7: Register the OAuth redirect

In the Instagram product, open Set up Instagram business login, then Business login settings. In the OAuth redirect URIs field, add exactly, using your Vercel domain:

```
https://your-app.vercel.app/api/instagram/callback
```

No trailing slash. If this is missing or wrong, connecting an account fails with a redirect_uri mismatch. You can register more than one, which is useful if you change domains later; keep the old and new both listed.

You do not need the "Embed URL" that Meta shows here. OpenReply builds its own login URL. Users connect by opening your app, going to Settings, and clicking Connect Instagram.

### Step 8: Configure the webhook

Still in the Instagram product, find the Configure webhooks step.

- Callback URL: `https://your-app.vercel.app/api/webhook`
- Verify token: the value of `WEBHOOK_VERIFY_TOKEN` from your environment
- Click Verify and save. It should succeed immediately, because the app answers Meta's verification challenge. If the button is greyed out, click into the verify-token field and paste the token again; editing the callback URL often clears it.
- Subscribe to the `comments` field.

To test delivery without a real comment, click Test next to `comments`, then click Send to My Server. This is a two-step control. Clicking Test only previews the sample payload; the second button is what actually POSTs it to your endpoint. After sending, a row should appear in your `WebhookEvent` table.

If your primary domain ever changes, update this callback URL to the new domain. A non-primary domain will 307-redirect the POST, and Meta does not reliably follow redirects, so webhooks silently stop.

### Step 9: Publish the app

Real comment webhooks are only delivered when the app is in Live state. In Development mode, only the console Test button delivers events. This is the single most common reason for "I set everything up and nothing happens."

Go to the Publish item in the left sidebar. Set the privacy policy, terms of service, and data deletion URLs first, or it will not let you publish. OpenReply ships these pages, on your Vercel domain:

```
https://your-app.vercel.app/privacy
https://your-app.vercel.app/data-deletion
https://your-app.vercel.app/terms
```

Then publish. Depending on your access level, Meta may let you go live for your own tester accounts immediately, or it may require App Review first (see the last section).

### The account ID trap (informational)

You do not have to do anything here; OpenReply handles it. It is worth understanding because it is invisible when it goes wrong.

Meta's `/me` returns two IDs. The `id` field is app-scoped. The `user_id` field is the Instagram professional account ID. Webhooks put `user_id` in `entry.id`, and the messaging API keys off `user_id` too. OpenReply stores `user_id`, so a fresh connection matches correctly. If you upgraded from a very old build and an account was stored with the wrong ID, disconnect and reconnect it once.

## Test it end to end

1. Make sure the account is a tester and has accepted the invite (Step 6), and the app is published (Step 9).
2. Connect it in the app: Settings, Connect Instagram. You should reach Instagram's consent screen, not the "Insufficient Developer Role" error.
3. Create a campaign on one of your posts with a keyword like `TEST`.
4. From a different Instagram account, comment `TEST` on that post. It must be a different account, because OpenReply ignores your own comments on purpose.
5. Watch for the DM. If nothing arrives, check the DM Logs page and `/api/health`.

Hit `/api/health` any time. It reports the database, Redis, queue, and worker heartbeat. If `worker.healthy` is false, the worker is not running or cannot reach Redis, and no DM will send even though webhooks are being received.

If you want to inspect where a comment stopped, the Postgres tables tell you: `WebhookEvent` for delivery, `DmLog` for send status and errors, `OperationalEvent` for worker crashes and YouTube sweep errors.

## Local development

You need Postgres and Redis. The included `docker-compose.yml` starts both, on `127.0.0.1` only:

```bash
docker compose up -d
npm run db:generate
npm run db:migrate
```

This file is for development only. Its compose project is `openreply-dev`, so its containers and volumes never touch the production stack in `compose.production.yml` (see [Run it on a Mac](#run-it-on-a-mac)).

Or install them natively (macOS):

```bash
brew install postgresql@16 redis
brew services start postgresql@16
brew services start redis
createdb openreply
```

Then set `DATABASE_URL` to match your local user, for example `postgresql://YOUR_USER@localhost:5432/openreply`.

Run the two processes in separate terminals:

```bash
npm run dev
npm run worker
```

For Meta to reach your local webhook, run a tunnel and point `NEXTAUTH_URL` and the Meta webhook and redirect URLs at the tunnel:

```bash
ngrok http 3000
```

## Set it up with an AI assistant

If you run an AI coding assistant like Claude Code or Cursor, it can drive most of this for you. Open a clone of this repo inside your assistant and paste the prompt below. Give it your keys as it asks for them.

A word of caution: the assistant will need real secrets to finish (Meta app secrets, a Resend key, database URLs). Only paste those into a tool and environment you trust, and rotate them afterward if you are unsure.

```
You are helping me self-host OpenReply, an open source Instagram comment-to-DM
automation tool, in this repository. Read README.md and docs/setup.md first, then
help me get it running end to end.

My goal: <describe it. For example: run it for my own Instagram account only,
or host it for other people to sign up.>

Work through this in order and stop to ask me whenever you need a value or an
action only I can do:

1. Local or hosted. Ask me which I want. If hosted, we use Vercel for the web
   app (its domain becomes my public URL) and Railway for the worker plus
   Postgres and Redis. If local, we use docker-compose and a tunnel.

2. Datastores. Help me get a Postgres and a Redis running, then run the Prisma
   migration against them.

3. Environment. Generate NEXTAUTH_SECRET, CRON_SECRET, ENCRYPTION_KEY, and
   WEBHOOK_VERIFY_TOKEN for me. Ask me for my Resend API key and a verified
   sender address, and for the three Meta secrets once I create the app. Make
   sure ENCRYPTION_KEY is identical on the web app and the worker.

4. Deploy both processes and confirm /api/health returns ok with the worker
   healthy.

5. Meta app. Walk me through the Meta app section of docs/setup.md one step at a
   time. This is the slow part. Tell me exactly what to click and what to paste,
   using my Vercel domain for the OAuth redirect and webhook. Remember the
   account ID trap (store user_id, not id) and that the app must be published
   for real webhooks to arrive.

6. Test. Have me create a campaign and comment a keyword from a second account,
   then confirm the DM sent by checking the DmLog table and the DM Logs page.

Rules for you:
- Never invent Meta dashboard steps. If a screen does not match the guide, ask
  me to screenshot it.
- Diagnose failures by querying the Postgres tables directly: WebhookEvent for
  delivery, DmLog for send status, OperationalEvent for worker errors. This is
  faster than logs.
- Remind me to rotate any secret I paste to you before real use.

Start by reading the docs, then ask me question 1.
```

By the end, `/api/health` returns `status: ok` with `worker.healthy: true`, and a comment with your keyword from a second account produces a `SENT` row in the DM logs. If you get there, you are done.

## Letting other people use your instance

Everything above is enough to run OpenReply for your own accounts, or a handful of accounts you add as testers. No App Review needed.

For a stranger to connect their own Instagram to your hosted instance, Meta requires App Review granting Advanced Access on the messaging and comments permissions. That means:

- A screencast of the full flow working, recorded on real accounts in one take.
- A written justification for each permission. Drafts are in [../META_APP_REVIEW.md](../META_APP_REVIEW.md).
- Business verification, which asks for a document proving a legal business entity: a business registration or license, articles of incorporation, a business tax document, or a business bank statement.

Meta scrutinizes automated-DM apps and often rejects the first submission, so budget for a resubmit. If you do not have a registered business, most self-hosters skip this entirely by running their own instance for their own account, which never needs review.

## Security notes

- `.env` is gitignored. Keep it that way.
- Rotate any secret that has been pasted anywhere it could be logged, including a chat with an AI assistant.
- Instagram tokens are encrypted at rest with `ENCRYPTION_KEY`. Losing or changing it means every connected account has to reconnect.
