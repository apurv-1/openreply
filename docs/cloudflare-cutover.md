# Cutover from the Mac to Cloudflare

This switches openreply and the reel publisher from the Mac to Cloudflare together.
Nothing here runs until Apurv says go.
No step changes a DNS record.
Until then, the Mac stays prod at `openreply.clipkit.cloud`.
The Cloudflare copy runs at `openreply-next.clipkit.cloud`, with outbound writes off.

Plan for about 30 minutes.
Comments that arrive during the switch are not lost: Meta retries webhooks that fail, and the YouTube cursor carries over.

## Before the day

1. Merge the branch `claude/cloudflare-cd9bbc` into openreply's main.
   Merge `feat/cloudflare-publisher` into the publisher's main.
2. Google console (only to connect a YouTube channel again later): add `https://openreply.clipkit.cloud/api/youtube/callback` as a redirect URI on a Web OAuth client.
   Then set `GOOGLE_REDIRECT_URI` to it with `npx wrangler secret put GOOGLE_REDIRECT_URI`.
   The channel that is already connected keeps working without this, because its refresh token works from anywhere.
3. Rehearse the copy: `node scripts/copy-postgres-to-d1.mjs` with no flags.
   It prints the row counts and an estimate of D1 rows written.
   The free plan allows 100,000 rows written a day, and the script refuses to go above 90,000 without `--force`.

## Switch

Run these from openreply's repository root on the Mac unless a step says otherwise.

1. **Stop the Mac taking work, without losing comments.**
   In the main checkout (`~/Desktop/hello/openreply`), which still has `compose.production.yml`, stop the web container first:

   ```bash
   docker compose -f compose.production.yml stop web
   ```

   From now on the tunnel answers Meta's webhooks with an error, so Meta keeps them and retries for up to 36 hours.
   Once step 3 is done, those retries land on Cloudflare.
   Let the worker finish what is already queued, until this prints 0:

   ```bash
   docker exec openreply-prod-redis-1 redis-cli LLEN bull:dm-processing:wait
   ```

   Then stop the worker and cron:

   ```bash
   docker compose -f compose.production.yml stop worker cron
   ```

   Delayed jobs still in Redis are dropped: five-minute read fallbacks and 30-minute rate-limit retries.
   The worker's own log shows them if any matter.

2. **Copy the data.**

   ```bash
   node scripts/copy-postgres-to-d1.mjs --execute
   ```

   This empties D1, copies all 19 tables and the YouTube poll state from Redis, and compares row counts.
   Stop here if any table says MISMATCH.

3. **Turn outbound writes on and take the hostname.**
   In `wrangler.jsonc`:
   - set `OUTBOUND_ENABLED` to `"true"`;
   - set `NEXTAUTH_URL` to `https://openreply.clipkit.cloud`;
   - add the route `{ "pattern": "openreply.clipkit.cloud/*", "zone_name": "clipkit.cloud" }` next to the existing `openreply-next.clipkit.cloud` custom domain.

   No DNS record changes.
   The tunnel's DNS record stays.
   A Worker route runs before the origin, so from this deploy on, requests to `openreply.clipkit.cloud` reach the Worker and not the tunnel.
   The publisher's route `openreply.clipkit.cloud/publish/*` is more specific, so `/publish/` keeps going to the publisher.
   Then:

   ```bash
   npm run cf:deploy
   ```

4. **Point the publisher at it.**
   In the publisher repository, deploy the Worker with the `OPENREPLY` service binding (`publish/wrangler.jsonc`), then move posting over:

   ```bash
   cd ~/opensource/daily-videos-edits && npx wrangler deploy --config publish/wrangler.jsonc
   node publish/src/cli.mjs move
   ```

   The publisher keeps the route `openreply.clipkit.cloud/publish/*`.
   A route with a path wins over the openreply custom domain for that path.

5. **Point Meta's webhook.**
   In the Meta app dashboard, open Webhooks for Instagram and confirm the callback URL `https://openreply.clipkit.cloud/api/webhook` with the same verify token.
   The URL does not change, so this is a re-verify: Meta's GET is now answered by Cloudflare.
   Then send a test comment from another account on a test reel with a test campaign, and watch it in `npx wrangler tail`.

6. **Stop the rest of the Mac stack.**

   ```bash
   docker compose -f compose.production.yml down
   ```

   Keep the Postgres volume for at least two weeks, as the rollback copy.

## Check

- `https://openreply.clipkit.cloud/api/health` answers 200 within 15 minutes, once the first cron tick has run.
- The dashboard's diagnostics page shows a recent cron tick and DM job.
- `npx wrangler tail` shows no `[dry run]` lines.
  If it does, `OUTBOUND_ENABLED` is not `"true"`.
- On the next hour, the YouTube sweep logs `[Jobs] youtube-sweep:...`.

## Rollback

The Mac stack is unchanged apart from being stopped.

1. `docker compose -f compose.production.yml up -d` in the main checkout.
2. Remove the `openreply.clipkit.cloud/*` route from `wrangler.jsonc`, set `OUTBOUND_ENABLED` back to `"false"`, and `npm run cf:deploy`.
   Traffic goes back through the tunnel at once.
3. The publisher's `move` is one way: its queue now lives in its Durable Object.
   To post from the Mac again, re-add the queued reels there with `bin/schedule add`.

DMs sent from Cloudflare in the meantime are recorded in D1, not Postgres.
Meta does not re-send a webhook that was delivered, so the Mac will not answer those comments again.
