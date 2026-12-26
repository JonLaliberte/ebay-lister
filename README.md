# Listing Writer

A personal tool that turns item photos into eBay listings, running on your own
server. Upload photos from your phone or laptop and walk away: the server sorts
them into items, writes and prepares each listing, checks prices, and waits for
you to review and post. Every device shows the same live state.

## About this fork

This is an independent fork of
[hahm-ebay-lister](https://github.com/ashnicholes-droid/hahm-ebay-lister) by
Ashley Nicholes (Hustle at Home Mom), the original author. It is not affiliated
with or supported by her. The [LICENSE](LICENSE) (FSL-1.1-MIT) still applies.

It branched from upstream in September 2026 and does not include upstream's
later changes. The main differences:

- OpenAI instead of Anthropic.
- A self-hosted server pipeline (MariaDB job queue, Docker Compose) instead of
  Supabase, Inngest and Vercel.
- Access-code login.
- HTML listing descriptions.
- A Poshmark/Depop cross-listing panel.
- Listings, listing detail and settings screens.
- Rewrites with seller instructions, locked fields and price comps.
- SoldComps sold-price checks.
- Seller voice and private defect flags.
- Adding photos to an existing listing.
- No-returns policies.
- A default shipping origin.

---

## Using the app

- **Listings** — every listing, filterable by status (To review, Needs
  attention, Ready, Writing, Posting, Posted), searchable, with eBay /
  Poshmark / Depop status per row. Select rows to post or delete several at
  once, or "Post all ready".
- **+ New listing** — add photos of one item or many (iPhone HEIC included).
  The server sorts them into listings; confirm each grouping and it writes
  the listing. The upload is the only step that needs the tab open; you can
  move to other screens while it runs. Sorting, writing, price checks and
  posting carry on on the server after you close the tab.
- **Take photo** (on a phone, on New listing and on a listing's page) — take
  photos one at a time with the phone's camera. They all go into one open
  batch (or that listing) until you tap **Done**, which sorts them once.
  Photos not sent yet are saved on the phone and sent when the connection
  returns, also after a reload.
- **A listing's page** — edit title, price, condition, size, description and
  photos (changes save as you type), post it, delete it, and track
  cross-listing. With `SOLDCOMPS_API_KEY` set, "Check sold prices" adds
  eBay sales from the last 90 days next to the active-listing price check.
- **Settings** — connect eBay, pick the AI models, and see AI usage.

Nothing reaches eBay without your click: a listing is only posted when you
press Post on it, select it and post, or use "Post all ready".

The sidebar shows **AI usage for the last 30 days**: estimated cost, tokens
and calls. Costs are estimates from list prices; token counts come from
OpenAI.

## What it does

- Every item gets its own SKU: `Personal-0001`, `Personal-0002`, … (eBay's
  Inventory API keys listings by SKU, so a shared SKU would overwrite earlier
  listings). The optional location note is shown in the app only and never
  sent to eBay. Before creating inventory, the app checks whether the SKU
  already exists on eBay and records an unused SKU before its first write.
  Only that recorded claim allows retries to update an unpublished draft.
  Existing drafts without a claim (including interrupted posts from older
  versions) are left untouched and show a conflict for review on eBay.
- Posted items stay in the database as the record of what you listed.

## How work continues on the server

- All sorting, writing, preparing, price checks and posting run as jobs in the
  database, worked by a background worker inside the app. Close the tab,
  switch devices, come back later: the work goes on without you.
- If the container restarts mid-job, the job is picked up again after its
  10-minute claim expires. Every step is safe to repeat. Posting checks eBay
  for the SKU first, so a restart never creates a second listing.
- OpenAI or eBay rate limits and outages are retried after 30 s, 2 min, then
  every 10 min. Posting stops after 6 transient failures (about 33 minutes of
  backoff), shows the last eBay error, and lets you edit or retry. Other
  failures are tried 3 times, then the item shows the error with a Retry button.
- If OpenAI rejects the key or you run out of credit, the queue pauses with a
  banner and nothing burns its retries. Fix the key or credit, then press
  **Resume**.
- If eBay isn't connected, posts wait and the item says "Connect eBay to
  post". Connecting resumes them.
- If an upload is interrupted halfway, the page offers to sort the photos
  that arrived; pick the rest again in a new upload. An upload left idle for
  24 hours is completed automatically with the photos that arrived.
- Removed photos disappear from the app at once. Their files are deleted by an
  hourly sweep after `PHOTO_RETENTION_DAYS` (default 365).

```mermaid
flowchart LR
    B["Browser<br/>(phone / laptop)"] -- "upload originals<br/>review, edit, post<br/>poll /api/state" --> A
    subgraph C["App container (Node 22, one replica)"]
      A["Next.js pages + API"]
      W["Worker loop<br/>sort · write · prepare<br/>comps · post · sweep"]
    end
    A <--> DB[("MariaDB<br/>uploads, photos, items,<br/>jobs, settings, eBay connection")]
    W <--> DB
    W <--> V[("/data volume<br/>photo files")]
    A <--> V
    W --> O["OpenAI"]
    W --> E["eBay APIs"]
```

---

## Run locally

Needs Node 22 and Docker.

```bash
cp .env.example .env.local   # set OPENAI_API_KEY and SESSION_SECRET at least
docker compose up -d db      # MariaDB on localhost:3307
npm install
npm run dev                  # http://localhost:3000; photos go to ./data
```

The database tables are created automatically on start.

Tests:

| Command | What it runs |
|---|---|
| `npm test` | Unit tests (database suites skipped) |
| `npm run test:db` | Unit + database tests, each file in its own throwaway database (needs the `db` container) |
| `npm run build && npm run test:browser` | Playwright against the real built server with fake OpenAI/eBay (`NODE_ENV=test` + `LISTER_FAKE_PROVIDERS=1`) and a fresh `lister_e2e` database (needs the `db` container) |

The whole production image locally: `docker compose up --build` (app on
<http://localhost:3000>, health at `/api/health`). Don't run it at the same
time as `npm run dev` unless one of them has `LISTER_WORKER=off`: they share
the database, and only one background worker may run. `docker compose down`
also stops the `db` container; to stop just the app, use
`docker compose rm -sf app`.

After changing `lib/server/schema.ts`, run `npm run db:generate` and commit the
new file in `drizzle/`. It is applied automatically on the next start.

MariaDB 10.6 or newer is required (the worker uses
`SELECT … FOR UPDATE SKIP LOCKED` to claim jobs). MariaDB 11.6+'s stricter
snapshot isolation can abort a transaction under concurrent writes; the app
retries those automatically.

---

## Deploy with Docker Compose

Production runs as **one app container plus a bundled MariaDB 11.8 container**.
No existing database server is needed. `compose.production.yaml` keeps the
database on a private Docker network and stores both the database and the
photos under one host folder (`LISTER_DATA_DIR`). Neither container publishes
host ports: the app joins the Docker network of your reverse proxy or tunnel
(`TUNNEL_NETWORK`), which forwards your public hostname to
`http://ebay-lister:3000`. Keep exactly one app replica because it includes
the background worker.

The image is built from the `Dockerfile`; build it yourself
(`docker build -t ebay-lister .`) or push it to a registry you control.

### One-time setup

1. Copy `compose.production.yaml` and `scripts/{init-production,deploy}.sh`
   to the installation directory, preserving the `scripts/` folder.
2. Create `.env.production`:

   ```bash
   APP_URL=https://lister.example.com TUNNEL_NETWORK=proxy \
     sh scripts/init-production.sh
   ```

   It writes the file with mode 0600, independent random database, root and
   session secrets, and a random access code (`APP_SECRET`) unless you pass
   your own. `LISTER_DATA_DIR` defaults to `./storage`. It leaves an existing
   file untouched. Keep the generated hex database password URL-safe.
3. Edit `.env.production` to supply `OPENAI_API_KEY` and the three eBay values
   below, plus any optional settings from the table further down. Quote
   values containing `$` with single quotes. The app starts without API keys,
   but writing and posting require them.
4. First deployment, with your image's tag or digest:

   ```bash
   sh scripts/deploy.sh <registry>/ebay-lister:<tag>
   ```

   The script waits for both containers to be healthy and checks `/api/health`
   (database connectivity plus writable photo storage). It records the image
   in `.deployed-image` only after a healthy startup. After editing
   `.env.production` later, run `sh scripts/deploy.sh` with no argument to
   recreate the app with its last deployed image, without a registry login.
5. Point your reverse proxy or tunnel at `http://ebay-lister:3000` and allow
   uploads of at least 60 MB per request. Serve it over HTTPS: the sign-in
   cookie is marked secure when `APP_URL` starts with `https://`.

### Signing in

The app asks for the access code (`APP_SECRET`) once per browser and then
remembers it for 180 days in an HttpOnly cookie. Every page and API request
needs it, except the sign-in page, `/api/health` and `/privacy`. A deployed
app without `APP_SECRET` refuses every request rather than running open.
Changing the code signs every device out. You can put another login in front
(Cloudflare Access, an authenticating proxy, a VPN); the access code still
applies behind it.

If another login already guards every request, you can turn the access code
off with `ACCESS_CODE_DISABLED=true`: pages and APIs then let every request
through, and `/login` sends you straight to the app. The app logs a warning at
startup while it is off. Only do this when nothing can reach the app without
passing that other login first; on its own the app is then open to anyone.

### Storage and maintenance

Under `LISTER_DATA_DIR`:

- `database/`: MariaDB files (listings, jobs, settings and the eBay connection).
- `photos/`: originals and generated photos.

The deployment script initializes photo directory ownership for uid 1000;
MariaDB manages ownership of its own directory. Back up both directories plus
`.env.production`; `SESSION_SECRET` decrypts the eBay connection. Stop the
stack before copying raw database files, or use `mariadb-dump` for an online
database backup. Do not regenerate secrets or delete these directories during
an update. MariaDB's initialization variables only take effect on a new
database directory; editing the password alone does not rotate it.

The deployment script does not delete old images or roll back database migrations.
To use an older image, pass its tag/digest explicitly after checking migration
compatibility. Check status from the installation directory with:

```bash
LISTER_IMAGE=$(cat .deployed-image) docker compose --env-file .env.production \
  -f compose.production.yaml ps
```

### Set up eBay posting

1. At <https://developer.ebay.com/>, use a **Production** keyset. Note the
   **App ID (Client ID)** and **Cert ID (Client Secret)**.
2. Under that keyset → **User Tokens** → **Add eBay Redirect URL (RuName)**.
   Choose **OAuth** and set:
   - **Auth accepted URL:** `https://<your-domain>/api/ebay/callback`
   - **Auth declined URL:** `https://<your-domain>/?ebay=declined`
   - **Privacy policy URL:** `https://<your-domain>/privacy`
3. Copy the generated **RuName** (the short `Name-XXXX-XXXX-XXXX` id, not the
   long sign-in URL) into `EBAY_RU_NAME`, and the keys into
   `EBAY_CLIENT_ID` / `EBAY_CLIENT_SECRET`. Redeploy.
4. In the app, click **Connect eBay** and approve. The connection is stored
   encrypted (with `SESSION_SECRET`) in the database, so it survives restarts
   and works from every device. It lasts about 18 months.
5. Create an enabled [eBay Inventory API location](https://developer.ebay.com/api-docs/sell/static/inventory/managing-inventory-locations.html)
   with your real ship-from address before posting. A Seller Hub ship-from
   address does not automatically create an Inventory API location. The app
   uses existing API locations and shipping, payment and return policies; it
   does not create them. The shipping panel shows a reminder if no API
   location exists yet.

> **Marketplace account deletion notice.** eBay flags a new production keyset
> until you either run a deletion-notification endpoint or claim the
> exemption. This app stores only your own eBay connection and your own
> listings. It doesn't store data about other eBay users (buyers or other
> accounts). If that matches your use, turn on **Exempted from Marketplace
> Account Deletion** under *Alerts & Notifications* in the developer portal
> and describe the setup honestly.

---

## Environment variables

| Variable | Required | What it is |
|---|---|---|
| `OPENAI_API_KEY` | ✅ | OpenAI API key. Server-side only |
| `DATABASE_URL` | ✅ | MariaDB URL, e.g. `mysql://lister:pass@mariadb:3306/lister`. Locally `mysql://root:lister@127.0.0.1:3307/lister` |
| `SESSION_SECRET` | ✅ | Random string (32+ bytes of hex) that encrypts the stored eBay connection and signs prepared listings. Changing it disconnects eBay. Generate: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` |
| `APP_URL` | ✅ | Public URL, e.g. `https://lister.example.com`. Used for the eBay sign-in redirect |
| `APP_SECRET` | ✅ in production | The access code you sign in with (see "Signing in"). Without it a production server refuses every request; unset locally means no sign-in |
| `ACCESS_CODE_DISABLED` | optional | `true` turns the access-code login off (see "Signing in"). Only for an app that already sits behind another login, such as Cloudflare Access. Unset keeps the access code required |
| `LISTER_DATA_DIR` / `TUNNEL_NETWORK` | ✅ for `compose.production.yaml` | Host folder for the database and photos; Docker network of your reverse proxy or tunnel |
| `EBAY_CLIENT_ID` | for posting | eBay App ID |
| `EBAY_CLIENT_SECRET` | for posting | eBay Cert ID |
| `EBAY_RU_NAME` | for posting | eBay RuName, the short `Name-XXXX-XXXX-XXXX` id |
| `DATA_DIR` | optional | Where photo files live. `/data` in the image (mount a volume there), `./data` by default locally |
| `PHOTO_RETENTION_DAYS` | optional | Days to keep a removed photo's files before the hourly sweep deletes them. Default 365; invalid, zero or negative values mean 365 |
| `OPENAI_ALLOWED_MODELS` | optional | Comma-separated model IDs the model picker offers. Default `gpt-6.3-astra,gpt-6-astra,gpt-6-sol,gpt-6-luna`. The chosen models are saved in the database. Listing review defaults to `gpt-6.3-astra` and can be turned off in Model Settings. |
| `EBAY_DEFAULT_PACKAGE_WEIGHT_OZ` | optional | Default package weight in ounces, so calculated-shipping policies can publish (eBay error 25020) |
| `EBAY_DEFAULT_PACKAGE_LENGTH_IN` / `_WIDTH_IN` / `_HEIGHT_IN` | optional | Default package dimensions in inches |
| `EBAY_DEFAULT_FULFILLMENT_POLICY` / `_PAYMENT_POLICY` / `_RETURN_POLICY` / `EBAY_DEFAULT_LOCATION` | optional | Your usual policies and ship-from location, by their names on eBay (or eBay IDs). Unposted listings with the field empty get them selected when exactly one option matches. A default that matches nothing, or several, is logged and listed in Settings with the names to pick from. Unset means choose each time |
| `EBAY_DEFAULT_FULFILLMENT_POLICY_HEAVY` / `EBAY_HEAVY_WEIGHT_LB` | optional | Shipping policy for packages heavier than `EBAY_HEAVY_WEIGHT_LB` pounds (default 45), by the listing's package weight. A listing whose shipping policy is still one of the two defaults switches between them when its weight changes; a policy you picked yourself stays |
| `PRICE_MARKUP_PERCENT` | optional | Storewide markup on auto-suggested prices (AI estimate and "use median"). `40` lists at 1.4×. To land on the suggested price after an X%-off sale, set `100·X/(100−X)` (≈`66.7` for 40% off) |
| `SOLDCOMPS_API_KEY` | optional | [SoldComps](https://sold-comps.com) key (`sc_…`) for the listing's "Check sold prices" button. Each click is one search from the account's monthly quota (100 on the free plan); checks never run on their own and never spend purchased credits. Unset hides the button |
| `EBAY_MARKETPLACE_ID` / `EBAY_CATEGORY_TREE_ID` / `EBAY_CURRENCY` | optional, experimental | Marketplace override (e.g. `EBAY_GB` / `3` / `GBP`), set all three. Only the US site is tested. Afterwards run `npx tsx scripts/refresh-category-map.ts` |
| `LISTER_WORKER` | optional | `off` runs the app without the background worker and hourly housekeeping: pages, uploads and edits work, but no jobs run. Leave unset in production. Use it for a second copy (say, `npm run dev`) pointed at the same database, so only one worker runs |
| `LISTER_DB_WAIT_SECONDS` | optional | How long startup waits for the database to accept connections (it may still be starting after a Docker or host restart) before the app exits so Docker restarts it. Default 90 |
| `APP_VERSION` | set by the build | The image's version (`sha-<commit>`), shown by `/api/health`. Don't set it by hand |
| `LISTER_FAKE_PROVIDERS` | tests only | `1` together with `NODE_ENV=test` swaps OpenAI and eBay for fakes (browser tests). Has no effect in the Docker image, which always runs with `NODE_ENV=production` |

`.env.local` and `.env.production` are gitignored; production secrets live on the server.

---

## Costs

- **OpenAI:** a few cents per item (sorting and writing), on your key.
- **eBay:** normal selling fees on what you post.
- **Hosting:** your own server.

---

## License

**Functional Source License (FSL-1.1-MIT)**: see [LICENSE](LICENSE).

In plain English: **free to use, modify, and self-host**, including for your
own reselling business. The one thing you *can't* do is sell this software or
offer it as a competing paid product or service. Two years after each release,
that restriction lifts and it becomes plain MIT.
