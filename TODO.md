# TODO

## Editable listing instructions

Let the seller tune how listings are written (structure, tone, what to include)
without editing code and redeploying.

Reference implementation: [zach7747/ebay-lister](https://github.com/zach7747/ebay-lister)
commits `d40de8a` (baked-in defaults) and `c97f727` (persisted in Vercel Blob;
here it would live in the MariaDB `settings` table).

- `lib/default-instructions.ts` — a clothing-focused style guide: one-line
  opener, 5–8 terse feature bullets, a `Style:` line of 4–8 fashion aesthetics,
  then measurements and condition. Worth mining for `lib/prompts.ts` even if the
  editor is never built.
- `app/api/instructions/route.ts` + `lib/instructions-store.ts` — GET/PUT the
  text; there, storage falls back from Blob → local file → baked-in default.
  Here: the `settings` table, falling back to the baked-in default.

Open questions:

- Storage: the `settings` table (as the model choices are), or a file in the
  repo if it should be versioned with the prompts.
- Where the text goes in the prompt: appended to the per-profile system prompt
  in `buildProfiledAnalysisPrompt()` (keeps the prompt-cache prefix stable per
  profile) vs. replacing the description rules outright.
- Pair it with `descriptionToHtml()` (`lib/description.ts`): the bullet/paragraph
  structure it renders is what a style guide like Zach's produces.

## Sale tracking

Record each sale with its sale price, the eBay fee and the shipping cost, so
profit per item is tracked here instead of in a separate sheet. Builds on the
`items` table (posted items keep their eBay listing id) and on listing
monitoring (which detects the sale). Likely sources: eBay Fulfillment API (orders, shipping) and
Finances API (fees per transaction).

## "Personal" SKUs and Channel Manager

The app gives every eBay listing a unique SKU starting with `Personal-` (e.g.
`Personal-0142`), because the Inventory API keys each item by SKU and a shared
"Personal" SKU would overwrite earlier listings. Channel Manager may need
changing to treat any SKU starting with `Personal` the way it treats the
literal "Personal" today.

## Claim heartbeat

Extend `jobs.claimed_until` periodically for long jobs (large HEIC sorts can
outlive `CLAIM_MS`) — required before running the worker in its own
container; also shrinks post_item's publish fence window.
