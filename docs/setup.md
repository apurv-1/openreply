# Setup

Everything you need to get OpenReply running end to end, in one place: the Cloudflare deploy, secrets, and the Meta app.
Read it in order.
The code deploys in minutes.
The Meta side is the part that takes real time, so budget an afternoon the first time.

If you would rather have an AI assistant drive most of this, skip to [Set it up with an AI assistant](#set-it-up-with-an-ai-assistant) at the end and come back here when it asks for specifics.

## How it is built

OpenReply runs as one Cloudflare Worker, on the Workers free plan.
The Worker serves the dashboard, the OAuth callbacks and the Instagram webhook.
It also consumes two Cloudflare Queues, `openreply-dm` for webhook jobs and `openreply-jobs` for scheduled jobs, and runs a Cron Trigger every 15 minutes.
Data lives in a D1 database, and a Durable Object named `Coordinator` holds the rate limiter, job leases and other short-lived state.
[cloudflare.md](cloudflare.md) explains each piece and the free plan limits that shaped the code.

## What you need first

- A Facebook account. Meta developer registration is built on it. There is no Instagram-only path.
- An Instagram Business or Creator account. A personal account cannot be connected. Switch it in the Instagram app under Settings, Account type, if needed.
- A [Resend](https://resend.com) account for login emails, with a verified sender domain. Login is email magic links only, so without this nobody can sign in.
- A Cloudflare account, and a domain whose DNS is on Cloudflare.
  The Worker serves only its custom domain, because `wrangler.jsonc` turns off the `workers.dev` and preview URLs.
  That hostname is your public URL: `NEXTAUTH_URL`, the Meta OAuth redirect and the Meta webhook callback all use it.

## Deploy to Cloudflare

Run these from the repository root.
The examples use `openreply.example.com`; replace it with your own hostname.

### Step 1: Create the Cloudflare resources

```bash
npx wrangler login
npx wrangler d1 create openreply
npx wrangler queues create openreply-dm
npx wrangler queues create openreply-jobs
npx wrangler queues create openreply-dead
```

`openreply-dead` is the dead-letter queue for both consumers.

### Step 2: Point `wrangler.jsonc` at your account

In `wrangler.jsonc`:

- set `account_id` to your Cloudflare account ID;
- set `database_id` under `d1_databases` to the ID that `wrangler d1 create` printed;
- replace the custom domain under `routes` with your hostname;
- set `NEXTAUTH_URL` under `vars` to `https://openreply.example.com`.

Leave `OUTBOUND_ENABLED` as `"false"` for the first deploy.
While it is anything other than `"true"`, the Worker logs writes to Instagram, Facebook and YouTube as `[dry run]` instead of sending them.
That lets you test the whole DM path without anyone receiving a message.
[cloudflare.md](cloudflare.md#the-outbound-switch) has the details.

### Step 3: Set the secrets

Set each secret from the [table below](#environment-variables) once:

```bash
npx wrangler secret put NEXTAUTH_SECRET
```

Secrets are set only this way.
Do not put them in a `.env` file: `npm run cf:build` refuses to build while one exists, because OpenNext would bundle it into the Worker.

### Step 4: Migrate and deploy

```bash
npm run db:migrate:remote # applies migrations/ to D1
npm run cf:deploy         # builds with OpenNext and deploys the Worker
```

Then open `https://openreply.example.com/api/health`.
It answers 200 once the first cron tick has run, which takes up to 15 minutes.

To update later, pull the code and run the same two commands.
`npx wrangler tail` shows live logs, including CPU time per request.

### Step 5: Create your user

Sign-up is closed.
Only an email that already has a row in the `User` table can sign in, so the login page sends no link to any other address.
`lib/auth-gate.ts` holds this check.
Before your first sign-in, add yourself.
The dates are written in the format Prisma uses on D1:

```bash
npx wrangler d1 execute openreply --remote --command "
  INSERT INTO \"User\" (id, email, createdAt, updatedAt) VALUES (
    lower(hex(randomblob(16))), 'you@example.com',
    strftime('%Y-%m-%dT%H:%M:%f+00:00', 'now'), strftime('%Y-%m-%dT%H:%M:%f+00:00', 'now'));"
```

Your workspace is created the first time you open the dashboard.

### Step 6: Turn outbound writes on

Once the Meta app below is set up and a test comment shows `[dry run]` lines in `npx wrangler tail`, set `OUTBOUND_ENABLED` to `"true"` in `wrangler.jsonc` and run `npm run cf:deploy` again.

## Environment variables

Two plain settings live in `wrangler.jsonc` under `vars`:

| Variable | What it is |
| --- | --- |
| `NEXTAUTH_URL` | Your public URL, for example `https://openreply.example.com`. Magic links and tracked links are built from it. |
| `OUTBOUND_ENABLED` | `"true"` to send writes to Instagram, Facebook and YouTube. Any other value logs them as `[dry run]`. |

Everything else is a secret, set with `npx wrangler secret put <NAME>`.
`.env.example` lists the same names.

| Variable | What it is |
| --- | --- |
| `NEXTAUTH_SECRET` | Random secret. `openssl rand -base64 32` |
| `ENCRYPTION_KEY` | 32-byte hex. `openssl rand -hex 32`. Encrypts the Instagram and YouTube tokens in the database. |
| `OPENREPLY_API_KEY` | Bearer token for `/api/v1`, which only the reel publisher calls. `openssl rand -hex 32`. At least 32 characters. |
| `RESEND_API_KEY` | Resend key. Login is email magic links only, so without this nobody can sign in. |
| `EMAIL_FROM` | A sender on a domain you verified in Resend. The placeholder will not deliver. |
| `META_GRAPH_API_VERSION` | Graph API version, for example `v25.0`. |
| `INSTAGRAM_APP_ID` | From the Meta app, see Step 8. |
| `INSTAGRAM_APP_SECRET` | From the Meta app. |
| `FACEBOOK_APP_SECRET` | From the Meta app. |
| `WEBHOOK_VERIFY_TOKEN` | Any random string. You paste the same value into Meta's webhook config. |

`ENCRYPTION_KEY` must be exactly 64 hex characters, or connecting an account fails.
Changing it later means every connected account has to reconnect.

Optional, for YouTube reply campaigns:

| Variable | Default | What it does |
| --- | --- | --- |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | none | The Google OAuth client. Without them the Connect YouTube button reports the missing names. |
| `GOOGLE_REDIRECT_URI` | none | Where Google returns after sign-in: `https://openreply.example.com/api/youtube/callback`. |
| `COMMENT_POLL_LOOKBACK_HOURS` | `72` | How far before a new campaign's creation the YouTube sweep looks for comments. |
| `YOUTUBE_DAILY_QUOTA_CAP` | `8000` | The YouTube Data API units openreply may use per day, out of the project's 10,000. |
| `YOUTUBE_MAX_REPLIES_PER_SWEEP` | `20` | Max replies one sweep sends across all campaigns (50 units each). |

Optional, for written public replies (see "Written replies" below):

| Variable | Default | What it does |
| --- | --- | --- |
| `ADAPTION_API_KEY` | none | Adaption API key. Without it, campaigns with a reply context post no public replies. |
| `ADAPTION_MODEL` | `glm-5.2` | The Adaption model that writes the replies. |

## YouTube reply campaigns

YouTube has no DMs and no comment webhooks.
A YouTube campaign therefore replies publicly to matching comments on one video, and an hourly sweep finds new comments by polling.
The cron tick queues the sweep on the first tick of each hour, and the sweep queues one `youtube-campaign` job for each campaign that is due.
YouTube campaigns are created by the reel publisher through `POST /api/v1/campaigns`.
The dashboard shows them, pauses them and deletes them, but it does not create or edit them.

### Google client

Use a Google OAuth client of type "Web application" in a project with the YouTube Data API v3 enabled.
Add `https://openreply.example.com/api/youtube/callback` as an authorized redirect URI, and set `GOOGLE_REDIRECT_URI` to the same value with `npx wrangler secret put GOOGLE_REDIRECT_URI`.
Keep the client's publishing status "In production", or Google expires its refresh tokens after 7 days.

### Connect a channel

Open Settings, then YouTube, then Connect YouTube.
Google returns the browser to `GOOGLE_REDIRECT_URI`, and openreply then sends you back to `NEXTAUTH_URL`.
Connecting the same Google account here and in the publisher gives each its own refresh token, and neither revokes the other.

### Quota

Google gives a project 10,000 units a day and resets the count at midnight Pacific time.
A comment list page costs 1 unit and a reply costs 50.
openreply stops at `YOUTUBE_DAILY_QUOTA_CAP`, 8,000 by default.
If the publisher shares the Google project, the remaining 2,000 units cover one upload a day (about 1,750 units).
Campaigns are polled hourly for their first 30 days and every 6 hours after that, so listing stays cheap as campaigns pile up.
When the cap is reached, one warning appears in the operational events and replies resume after midnight Pacific.

### Spam filters

Templated replies on every comment can be held by YouTube's spam filters.
Written replies avoid the pattern.
A campaign without a reply context gives each comment the reply text used least so far on that campaign.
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

The job sends the context and the comment to a model on [Adaption](https://docs.adaptionlabs.ai), through its OpenAI-compatible chat completions endpoint.
The model either writes a short reply or decides that no reply is better, for spam, insults, jokes that need no answer and anything off topic.
The code and the prompt are in `lib/replies/writer.ts`.

The written text is recorded before it is sent, so a retry posts the same text without asking the model again.
YouTube records each outcome in its reply log, with `SKIPPED` for a comment the model left alone.
Instagram records ordinary comments in `InstagramReplyLog`, apart from the DM log, so DM counts and plan limits only count DMs.
When the model cannot be reached or its answer breaks a rule, such as a link or a reply over 280 characters, nothing is posted.
YouTube asks again on the next sweep.
Instagram tries the comment again with the DM job's retries, up to 3 times in all, 5, 15 and 45 minutes apart.
A campaign without a reply context keeps the old behaviour and rotates through its list of replies.

## The Meta app

This is the slow part.
The code works out of the box; getting Meta to send you comment events is where people lose an afternoon.
Every step here exists because skipping it breaks something later.
Have your hostname from Step 2 ready, because you will paste it in a few times.

### Step 7: Create the Meta app

Go to [developers.facebook.com/apps](https://developers.facebook.com/apps) and create an app.

- App type: Business.
- Contact email: one you actually check.

When it asks you to add a use case, filter to All, then choose Manage messaging and content on Instagram. Do not pick "Create and manage ads with Marketing API", and do not pick "Authenticate with Facebook Login". OpenReply uses Instagram Login. Picking the Facebook Login variant makes the OAuth flow fail later with a mismatched client error.

If you accidentally added the Marketing API use case, remove it. It has its own heavy review requirements and can block publishing.

### Step 8: Collect the three secrets

There are two app secrets and two app IDs, which is confusing. Here is what maps to what.

| Environment variable | Where it lives |
| --- | --- |
| `INSTAGRAM_APP_ID` | Instagram, API setup with Instagram login. A number like `2036...` |
| `INSTAGRAM_APP_SECRET` | Same page, click Show |
| `FACEBOOK_APP_SECRET` | App settings, Basic, App secret, click Show |

The Instagram app ID is not the same number as the Facebook App ID shown on the Basic settings page. Use the one under the Instagram product.

OpenReply verifies webhook signatures against both `FACEBOOK_APP_SECRET` and `INSTAGRAM_APP_SECRET`, so you do not have to guess which one Meta signs with. Set both.

### Step 9: Add your Instagram account as a tester, and accept the invite

This is the step people miss, and it produces the error "Insufficient Developer Role" on the Instagram login screen. In development, only accounts that have a role on your app can connect. Even your own account has to be added and accept.

There are two halves. Both are required.

Half one, on the Meta side. In the app dashboard, open App roles, then Roles (in the newer console this is also reachable from the Instagram product under "Generate access tokens"). Find the section for Instagram testers, click add, and enter the exact Instagram username of the account you want to connect. Send the invite.

Half two, on the Instagram side. This is the part that gets skipped. Open Instagram as that account (the phone app is easiest):

1. Go to your profile, then the menu, then Settings and activity.
2. Open Apps and websites (older versions: Website permissions, then Apps and websites).
3. Open Tester invites.
4. Accept the invite from your app.

Until you accept here, the account is not really a tester and the login will keep failing. If you do not see the invite, double-check you sent it to the exact username and that the account is a Business or Creator account.

### Step 10: Register the OAuth redirect

In the Instagram product, open Set up Instagram business login, then Business login settings. In the OAuth redirect URIs field, add exactly, using your hostname:

```
https://openreply.example.com/api/instagram/callback
```

No trailing slash. If this is missing or wrong, connecting an account fails with a redirect_uri mismatch. You can register more than one, which is useful if you change domains later; keep the old and new both listed.

You do not need the "Embed URL" that Meta shows here. OpenReply builds its own login URL. Users connect by opening your app, going to Settings, and clicking Connect Instagram.

### Step 11: Configure the webhook

Still in the Instagram product, find the Configure webhooks step.

- Callback URL: `https://openreply.example.com/api/webhook`
- Verify token: the value of `WEBHOOK_VERIFY_TOKEN` from your environment
- Click Verify and save. It should succeed immediately, because the app answers Meta's verification challenge. If the button is greyed out, click into the verify-token field and paste the token again; editing the callback URL often clears it.
- Subscribe to the `comments` field.

To test delivery without a real comment, click Test next to `comments`, then click Send to My Server. This is a two-step control. Clicking Test only previews the sample payload; the second button is what actually POSTs it to your endpoint. After sending, a row should appear in your `WebhookEvent` table.

If your primary domain ever changes, update this callback URL to the new domain. A non-primary domain will 307-redirect the POST, and Meta does not reliably follow redirects, so webhooks silently stop.

### Step 12: Publish the app

Real comment webhooks are only delivered when the app is in Live state. In Development mode, only the console Test button delivers events. This is the single most common reason for "I set everything up and nothing happens."

Go to the Publish item in the left sidebar. Set the privacy policy, terms of service, and data deletion URLs first, or it will not let you publish. OpenReply ships these pages, on your hostname:

```
https://openreply.example.com/privacy
https://openreply.example.com/data-deletion
https://openreply.example.com/terms
```

Then publish. Depending on your access level, Meta may let you go live for your own tester accounts immediately, or it may require App Review first (see the last section).

### The account ID trap (informational)

You do not have to do anything here; OpenReply handles it. It is worth understanding because it is invisible when it goes wrong.

Meta's `/me` returns two IDs. The `id` field is app-scoped. The `user_id` field is the Instagram professional account ID. Webhooks put `user_id` in `entry.id`, and the messaging API keys off `user_id` too. OpenReply stores `user_id`, so a fresh connection matches correctly. If you upgraded from a very old build and an account was stored with the wrong ID, disconnect and reconnect it once.

## Test it end to end

1. Make sure the account is a tester and has accepted the invite (Step 9), and the app is published (Step 12).
2. Connect it in the app: Settings, Connect Instagram. You should reach Instagram's consent screen, not the "Insufficient Developer Role" error.
3. Create a campaign on one of your posts with a keyword like `TEST`.
4. From a different Instagram account, comment `TEST` on that post. It must be a different account, because OpenReply ignores your own comments on purpose.
5. Watch for the DM. If nothing arrives, check the DM Logs page and `/api/health`.

Hit `/api/health` any time.
It checks the database and the time of the last cron tick, and answers 503 when either is wrong.
If `worker.healthy` is false, no cron tick has run for 50 minutes, so scheduled jobs have stopped.
The diagnostics page in the dashboard shows when the cron tick and each queue last ran.

`npx wrangler tail` shows each webhook and job as it runs.
To see where a comment stopped, query the D1 tables: `WebhookEvent` for delivery, `DmLog` for send status and errors, `OperationalEvent` for failed jobs and YouTube sweep errors.
For example:

```bash
npx wrangler d1 execute openreply --remote --command 'SELECT * FROM "DmLog" ORDER BY "createdAt" DESC LIMIT 20;'
```

## Local development

```bash
npm install
npm run db:generate
npm run db:migrate:local  # applies migrations/ to a local D1 database
npm run cf:preview        # builds the Worker and runs it with wrangler dev
```

Put local secrets in `.dev.vars`, using the names in `.env.example`.
Git ignores `.dev.vars`.
Do not create a `.env` file, because `npm run cf:build` refuses to build while one exists.

`npm run dev` runs `next dev` with the bindings from `wrangler.jsonc`, including the local D1 database, which is quicker for work on the dashboard.

Meta cannot reach a local Worker, so test webhooks against the deployed Worker with `OUTBOUND_ENABLED` set to `"false"`.

## Set it up with an AI assistant

If you run an AI coding assistant like Claude Code or Cursor, it can drive most of this for you. Open a clone of this repo inside your assistant and paste the prompt below. Give it your keys as it asks for them.

A word of caution: the assistant will need real secrets to finish (Meta app secrets, a Resend key). Only paste those into a tool and environment you trust, and rotate them afterward if you are unsure.

```
You are helping me self-host OpenReply, an open source Instagram comment-to-DM
automation tool, in this repository. Read README.md and docs/setup.md first, then
help me get it running end to end.

My goal: <describe it. For example: run it for my own Instagram account only,
or for a few client accounts I add as testers.>

Work through this in order and stop to ask me whenever you need a value or an
action only I can do:

1. Cloudflare. Follow "Deploy to Cloudflare" in docs/setup.md: create the D1
   database and the queues, and point wrangler.jsonc at my account, D1
   database and hostname. Ask me for the hostname. Keep OUTBOUND_ENABLED
   "false" until step 6.

2. Secrets. Generate NEXTAUTH_SECRET, ENCRYPTION_KEY, OPENREPLY_API_KEY and
   WEBHOOK_VERIFY_TOKEN for me. Ask me for my Resend API key and a verified
   sender address, and for the three Meta secrets once I create the app. Set
   each one with `npx wrangler secret put`. Never write them to a .env file.

3. Deploy. Run `npm run db:migrate:remote` and `npm run cf:deploy`, add my
   email to the User table, and confirm /api/health returns ok after the
   first cron tick.

4. Meta app. Walk me through the Meta app section of docs/setup.md one step at a
   time. This is the slow part. Tell me exactly what to click and what to paste,
   using my hostname for the OAuth redirect and webhook. Remember the
   account ID trap (store user_id, not id) and that the app must be published
   for real webhooks to arrive.

5. Dry run. Have me create a campaign and comment a keyword from a second
   account, and confirm `npx wrangler tail` shows the DM as a [dry run] line.

6. Go live. Set OUTBOUND_ENABLED to "true", deploy again, repeat the test, and
   confirm the DM sent by checking the DmLog table and the DM Logs page.

Rules for you:
- Never invent Meta dashboard steps. If a screen does not match the guide, ask
  me to screenshot it.
- Diagnose failures by querying the D1 tables with `npx wrangler d1 execute
  openreply --remote`: WebhookEvent for delivery, DmLog for send status,
  OperationalEvent for job errors.
- Remind me to rotate any secret I paste to you before real use.

Start by reading the docs, then ask me question 1.
```

By the end, `/api/health` returns `status: ok` with `worker.healthy: true`, and a comment with your keyword from a second account produces a `SENT` row in the DM logs.
If you get there, you are done.

## Letting other people use your instance

Everything above is enough to run OpenReply for your own accounts, or a handful of accounts you add as testers. No App Review needed.

Sign-up is closed in the code (`lib/auth-gate.ts`), so nobody can sign in until their email is in the `User` table.

For a stranger to connect their own Instagram to your hosted instance, Meta requires App Review granting Advanced Access on the messaging and comments permissions. That means:

- A screencast of the full flow working, recorded on real accounts in one take.
- A written justification for each permission. Drafts are in [../META_APP_REVIEW.md](../META_APP_REVIEW.md).
- Business verification, which asks for a document proving a legal business entity: a business registration or license, articles of incorporation, a business tax document, or a business bank statement.

Meta scrutinizes automated-DM apps and often rejects the first submission, so budget for a resubmit. If you do not have a registered business, most self-hosters skip this entirely by running their own instance for their own account, which never needs review.

## Security notes

- Secrets live only in Wrangler secrets, set with `npx wrangler secret put`. `npm run cf:build` refuses to build while a `.env` file exists, because OpenNext would bundle it into the Worker.
- `/api/v1` answers only the reel publisher's service binding, and it also requires the `OPENREPLY_API_KEY` bearer. From the internet it returns 404. See [SECURITY.md](../SECURITY.md).
- Rotate any secret that has been pasted anywhere it could be logged, including a chat with an AI assistant.
- Instagram and YouTube tokens are encrypted at rest with `ENCRYPTION_KEY`. Losing or changing it means every connected account has to reconnect.
