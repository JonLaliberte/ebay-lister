import crypto from "node:crypto";
import sharp from "sharp";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import type { ItemView, ListingResult, ServerState } from "../lib/types";
import { ACCESS_CODE } from "../playwright.config";

// Runs against the real server (playwright.config.ts) with OpenAI and eBay
// faked by lib/server/fake-providers.ts: every two photos become one item named
// item-N, listings are written at once, and posting succeeds.

const SHIPPING = {
  fulfillmentPolicyId: "ship-1",
  paymentPolicyId: "pay-1",
  returnPolicyId: "ret-1",
  locationKey: "home",
};
const NEW_TITLE = "Canon AE-1 Film Camera Body Tested Working";

async function photoFiles(count: number) {
  return Promise.all(
    Array.from({ length: count }, async (_, i) => ({
      name: `photo-${i + 1}.jpg`,
      mimeType: "image/jpeg",
      buffer: await sharp({
        create: { width: 1200, height: 900, channels: 3, background: { r: (i * 70) % 256, g: 110, b: 190 } },
      })
        .jpeg()
        .toBuffer(),
    })),
  );
}

async function serverState(request: APIRequestContext): Promise<ServerState> {
  const res = await request.get("/api/state");
  expect(res.ok()).toBe(true);
  return (await res.json()) as ServerState;
}

async function itemsOf(request: APIRequestContext, uploadId: string): Promise<ItemView[]> {
  return (await serverState(request)).items
    .filter((i) => i.uploadId === uploadId)
    .sort((a, b) => a.name.localeCompare(b.name));
}

// The browser reaches eBay only through these two routes, which call eBay
// directly rather than through the worker's providers, so they are answered
// here. Every other request goes to the real server.
async function fakeEbayInBrowser(page: Page) {
  await page.route("**/api/ebay/status", (r) => r.fulfill({ json: { configured: true, connected: true } }));
  await page.route("**/api/ebay/options", (r) =>
    r.fulfill({
      json: {
        ok: true,
        options: {
          fulfillment: [{ id: "ship-1", name: "Ground shipping" }],
          payment: [{ id: "pay-1", name: "Managed payments" }],
          returns: [{ id: "ret-1", name: "30 day returns" }],
          locations: [{ id: "home", name: "Home" }],
          // As configured by EBAY_DEFAULT_* on the server.
          defaults: { paymentPolicyId: "Managed Payments" },
        },
      },
    }),
  );
}

// Chooses photos on the page and waits until the server has sorted that upload.
async function uploadThroughPage(page: Page, count: number): Promise<string> {
  const before = new Set((await serverState(page.request)).uploads.map((u) => u.id));
  await page.locator("input[type=file]:not([capture])").setInputFiles(await photoFiles(count));
  let uploadId = "";
  await expect
    .poll(
      async () => {
        const upload = (await serverState(page.request)).uploads.find((u) => !before.has(u.id));
        uploadId = upload?.id ?? "";
        return upload?.state;
      },
      { timeout: 60_000 },
    )
    .toBe("sorted");
  return uploadId;
}

const itemBox = (page: Page, sku: string) => page.locator(`[data-sku="${sku}"][data-stage]`);

// Holds the rewrite's answer after the server has made it, so the page can
// change underneath a rewrite written from the older listing.
async function holdRewriteAnswer(page: Page) {
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  let answered!: () => void;
  const serverAnswered = new Promise<void>((r) => (answered = r));
  await page.route("**/api/items/*/rewrite-with-comps", async (route) => {
    const response = await route.fetch();
    answered();
    await held;
    await route.fulfill({ response });
  });
  return { serverAnswered, release };
}

// An edit saved by "another tab", then shown on this page.
async function otherTabEdit(page: Page, uploadId: string, patch: Partial<ListingResult>) {
  const current = (await itemsOf(page.request, uploadId))[0];
  const res = await page.request.patch(`/api/items/${current.id}`, {
    data: {
      revision: current.revision,
      saveId: crypto.randomUUID(),
      changes: { listing: { ...current.listing, ...patch } },
    },
  });
  expect(res.ok()).toBe(true);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
}

async function expectStage(page: Page, items: ItemView[], stage: string) {
  for (const item of items)
    await expect(itemBox(page, item.sku)).toHaveAttribute("data-stage", stage, { timeout: 60_000 });
}

// True when closing the tab now would ask first (a beforeunload listener cancels it).
async function tabCloseGuarded(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const e = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(e);
    return e.defaultPrevented;
  });
}

// Chooses photos on New listing and returns the new upload's id once the server has it.
async function chooseFiles(page: Page, count: number): Promise<string> {
  const before = new Set((await serverState(page.request)).uploads.map((u) => u.id));
  await page.locator("input[type=file]:not([capture])").setInputFiles(await photoFiles(count));
  let uploadId = "";
  await expect
    .poll(async () => {
      uploadId = (await serverState(page.request)).uploads.find((u) => !before.has(u.id))?.id ?? "";
      return uploadId;
    })
    .not.toBe("");
  return uploadId;
}

async function uploadState(page: Page, uploadId: string) {
  return (await serverState(page.request)).uploads.find((u) => u.id === uploadId)?.state;
}

async function expectFitsWidth(page: Page, width: number) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
}

test("upload, confirm, edit, post, and see it all after reload and on another device", async ({ page, browser }) => {
  page.on("dialog", (d) => void d.accept());
  await fakeEbayInBrowser(page);
  await page.goto("/");
  await expect(page).toHaveURL(/\/listings$/);

  // New listing: upload → the server sorts into two items for review.
  await page.getByRole("link", { name: "+ New listing" }).first().click();
  await expect(page).toHaveURL(/\/listings\/new$/);
  const uploadId = await uploadThroughPage(page, 4);
  const items = await itemsOf(page.request, uploadId);
  expect(items.map((i) => i.name)).toEqual(["item-1", "item-2"]);
  await expectStage(page, items, "grouped");
  await expect(itemBox(page, items[0].sku).getByLabel("Item name", { exact: true })).toHaveValue("item-1");

  // Gate 1: confirm → the server writes and prepares both; follow them in Listings.
  await page.getByRole("button", { name: /confirm all/i }).click();
  await page.getByRole("link", { name: /^Listings/ }).first().click();
  await expect(page).toHaveURL(/\/listings$/);
  await expectStage(page, items, "ready");

  // Shipping policies through the real API (the policy picker needs eBay).
  for (const item of await itemsOf(page.request, uploadId)) {
    const res = await page.request.patch(`/api/items/${item.id}`, {
      data: { revision: item.revision, saveId: crypto.randomUUID(), changes: { shipping: SHIPPING } },
    });
    expect(res.ok()).toBe(true);
  }
  await page.reload();
  await expectStage(page, items, "ready");
  await expect(itemBox(page, items[0].sku).getByText("eBay · Ready")).toBeVisible();

  // The sidebar counts the AI calls the (fake) writer made.
  await expect(page.getByRole("region", { name: "AI usage" })).toContainText(/[1-9]\d* calls?/);

  // Detail: edit the title; it saves to the server.
  await itemBox(page, items[0].sku).getByRole("link", { name: `Edit ${items[0].sku}` }).click();
  await expect(page).toHaveURL(new RegExp(`/listings/${items[0].id}$`));
  const checklist = page.getByRole("region", { name: "Ready to post?" });
  await expect(checklist.getByText("Approved")).toBeVisible();
  const title = page.getByLabel("Title", { exact: true });
  await title.fill(NEW_TITLE);
  await title.press("Tab");
  await expect(page.getByText("All changes saved")).toBeVisible();
  await expect
    .poll(async () => (await itemsOf(page.request, uploadId))[0].listing?.title, { timeout: 15_000 })
    .toBe(NEW_TITLE);

  await expect(checklist.getByText("Reviewed before your last edit")).toBeVisible();
  await checklist.getByRole("button", { name: "Review again" }).click();
  await expect(checklist.getByText("Approved")).toBeVisible();

  // Rewrite with comps applies as an edit, and Undo puts the owner's text back.
  // A price changed while the rewrite is pending must survive it.
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  await page.route("**/api/items/*/rewrite-with-comps", async (route) => {
    await held;
    await route.continue();
  });
  await page.getByRole("button", { name: /rewrite title & description with comps/i }).click();
  await expect(page.getByRole("button", { name: "Rewriting…" })).toBeVisible();
  await page.getByLabel("Price", { exact: true }).fill("55");
  release();
  await expect(page.getByText(/Rewritten using 2 comparable listings/)).toBeVisible();
  await expect
    .poll(async () => (await itemsOf(page.request, uploadId))[0].listing?.suggested_price, { timeout: 15_000 })
    .toBe(55);
  await expect(title).toHaveValue(`${NEW_TITLE} (rewritten)`.slice(0, 80));
  await expect
    .poll(async () => (await itemsOf(page.request, uploadId))[0].listing?.title, { timeout: 15_000 })
    .toBe(`${NEW_TITLE} (rewritten)`.slice(0, 80));
  await page.getByRole("button", { name: "Undo rewrite" }).click();
  await expect(title).toHaveValue(NEW_TITLE);
  await expect
    .poll(async () => (await itemsOf(page.request, uploadId))[0].listing?.title, { timeout: 15_000 })
    .toBe(NEW_TITLE);

  // A title saved by another tab during a rewrite wins: the rewrite, made
  // from the older text, is not applied.
  const OTHER_TITLE = "Canon AE-1 Camera Body Edited In Another Tab";
  const rewriteButton = page.getByRole("button", { name: /rewrite title & description with comps/i });
  const changedDuringRewrite = page.getByText(/changed while it was being rewritten/);
  await page.unroute("**/api/items/*/rewrite-with-comps");
  let hold = await holdRewriteAnswer(page);
  await rewriteButton.click();
  await hold.serverAnswered;
  await otherTabEdit(page, uploadId, { title: OTHER_TITLE });
  await expect(title).toHaveValue(OTHER_TITLE);
  hold.release();
  await expect(changedDuringRewrite).toBeVisible();
  await expect(page.getByRole("button", { name: "Undo rewrite" })).toHaveCount(0);
  await expect(title).toHaveValue(OTHER_TITLE);
  await page.unroute("**/api/items/*/rewrite-with-comps");
  await title.fill(NEW_TITLE);
  await title.press("Tab");
  await expect
    .poll(async () => (await itemsOf(page.request, uploadId))[0].listing?.title, { timeout: 15_000 })
    .toBe(NEW_TITLE);

  // So does a condition changed here during a rewrite: the text was written
  // for the old condition. The fake category's only used condition is "Used",
  // so the grade is set with the Grade select next to it.
  const { condition, ebay_condition } = (await itemsOf(page.request, uploadId))[0].listing!;
  hold = await holdRewriteAnswer(page);
  await rewriteButton.click();
  await hold.serverAnswered;
  await expect(page.getByLabel("Condition", { exact: true })).toHaveValue(ebay_condition!);
  await page.getByLabel("Grade", { exact: true }).selectOption("FAIR");
  hold.release();
  await expect(changedDuringRewrite).toBeVisible();
  await expect(title).toHaveValue(NEW_TITLE);
  await page.unroute("**/api/items/*/rewrite-with-comps");
  await expect
    .poll(async () => (await itemsOf(page.request, uploadId))[0].listing?.condition, { timeout: 15_000 })
    .toBe("FAIR");
  await otherTabEdit(page, uploadId, { condition, ebay_condition });
  await expect(page.getByLabel("Grade", { exact: true })).toHaveValue(condition!);

  // Undo is withdrawn once another tab changes the rewritten text, so it
  // can't overwrite that edit.
  await rewriteButton.click();
  await expect(page.getByRole("button", { name: "Undo rewrite" })).toBeVisible();
  await otherTabEdit(page, uploadId, { title: OTHER_TITLE });
  await expect(title).toHaveValue(OTHER_TITLE);
  await expect(page.getByRole("button", { name: "Undo rewrite" })).toHaveCount(0);
  await title.fill(NEW_TITLE);
  await title.press("Tab");
  await expect
    .poll(async () => (await itemsOf(page.request, uploadId))[0].listing?.title, { timeout: 15_000 })
    .toBe(NEW_TITLE);

  // A rewrite whose save is refused doesn't report success or offer Undo.
  await page.route("**/api/items/*", async (route) =>
    route.request().method() === "PATCH"
      ? route.fulfill({ status: 409, json: { ok: false, code: "CONFLICT", error: "Changed elsewhere" } })
      : route.fallback(),
  );
  await page.getByRole("button", { name: /rewrite title & description with comps/i }).click();
  await expect(page.getByText("The rewrite was not saved (see the note on the item).")).toBeVisible();
  await expect(page.getByRole("button", { name: "Undo rewrite" })).toHaveCount(0);
  await page.unroute("**/api/items/*");
  await expect(title).toHaveValue(NEW_TITLE);
  expect((await itemsOf(page.request, uploadId))[0].listing?.title).toBe(NEW_TITLE);

  // Gate 2: post everything ready from the index.
  await page.getByRole("link", { name: "Listings", exact: true }).first().click();
  await page.getByRole("button", { name: /post all/i }).click();
  await expectStage(page, items, "posted");
  await expect(itemBox(page, items[0].sku).getByText("eBay · Live")).toBeVisible();
  const posted = await itemsOf(page.request, uploadId);
  for (const item of posted) {
    expect(item.listingId).toMatch(/^\d+$/);
    expect(item.imageUrls).toHaveLength(2);
  }
  expect(posted[0].listing?.title).toBe(NEW_TITLE);

  // Posted listings can't be deleted.
  await expect(itemBox(page, items[0].sku).getByRole("button", { name: `Delete ${items[0].sku}` })).toHaveCount(0);

  // Same state after a reload…
  await page.route("**/api/ebay/engagement", (route) => route.fulfill({ json: {
    reconnect: false,
    listings: { [posted[0].listingId!]: { watchers: 2, views: 18 } },
  } }));
  await page.reload();
  await expectStage(page, items, "posted");
  await expect(itemBox(page, items[0].sku)).toContainText("2 watchers · 18 views (30 days)");

  // …and in a fresh browser with no local state (another device), which
  // must sign in first.
  const other = await browser.newContext({
    baseURL: test.info().project.use.baseURL,
    storageState: { cookies: [], origins: [] },
  });
  expect((await other.request.get("/api/state")).status()).toBe(401);
  const otherPage = await other.newPage();
  await fakeEbayInBrowser(otherPage);
  await otherPage.goto("/listings");
  await otherPage.getByLabel("Access code").fill("not-the-code");
  await otherPage.getByRole("button", { name: "Sign in" }).click();
  await expect(otherPage.getByRole("alert")).toHaveText(/didn.t match/);
  await otherPage.getByLabel("Access code").fill(ACCESS_CODE);
  await otherPage.getByRole("button", { name: "Sign in" }).click();
  await expect(otherPage).toHaveURL(/\/listings$/);
  await expectStage(otherPage, items, "posted");
  await other.close();

  await page.goto(`/listings/${items[0].id}`);
  await expect(checklist).toHaveCount(0);
  await expect(page.getByText("2 watchers · 18 views (30 days)")).toBeVisible();
  await page.getByLabel("Price", { exact: true }).fill("42.25");
  await page.getByRole("button", { name: "Update on eBay" }).click();
  await expect(page.getByRole("region", { name: "Live listing changes" })).toContainText("→ 42.25");
  expect((await itemsOf(page.request, uploadId))[0].listing?.suggested_price).toBe(posted[0].listing?.suggested_price);
  await page.getByLabel("Location note").fill("Shelf B");
  await page.getByLabel("Location note").press("Tab");
  await expect.poll(async () => (await itemsOf(page.request, uploadId))[0].locationNote).toBe("Shelf B");
  await page.getByRole("button", { name: "Confirm update" }).click();
  await expect(page.getByText("Updated on eBay.")).toBeVisible();
  await page.reload();
  await expect(page.getByLabel("Location note")).toHaveValue("Shelf B");
  await expect(page.getByLabel("Price", { exact: true })).toHaveValue("42.25");
  await expect(title).toHaveValue(NEW_TITLE);
});

test("lock fields, give the writer instructions, and rewrite the listing", async ({ page }) => {
  page.on("dialog", (d) => void d.accept());
  await fakeEbayInBrowser(page);
  await page.goto("/listings/new");
  const uploadId = await uploadThroughPage(page, 2);
  const [item] = await itemsOf(page.request, uploadId);
  expect((await page.request.post(`/api/items/${item.id}/confirm`)).ok()).toBe(true);
  await page.goto(`/listings/${item.id}`);
  await expectStage(page, [item], "ready");

  // A camera: no clothing department. Brand is editable.
  await expect(page.getByLabel("Clothing department")).toHaveCount(0);
  await page.locator(`#brand-${item.id}`).fill("Canon Japan");
  await page.getByLabel("Title", { exact: true }).fill(NEW_TITLE);
  await page.getByRole("button", { name: "Lock Brand" }).first().click();
  await page.getByRole("button", { name: "Lock Title" }).click();
  const instructions = page.getByRole("textbox", { name: "AI instructions" });
  await instructions.fill("Mention the lens cap is included.");
  await instructions.press("Tab");
  await expect(page.getByText("All changes saved")).toBeVisible();
  await expect
    .poll(async () => (await itemsOf(page.request, uploadId))[0].lockedFields, { timeout: 15_000 })
    .toEqual(["brand", "title"]);
  const before = (await itemsOf(page.request, uploadId))[0];

  // The fake writer answers with its own title and brand; the locked ones stay.
  await page.getByRole("button", { name: "Rewrite listing" }).click();
  await expect
    .poll(
      async () => {
        const now = (await itemsOf(page.request, uploadId))[0];
        return now.stage === "ready" && now.revision > before.revision + 1;
      },
      { timeout: 60_000 },
    )
    .toBe(true);
  const after = (await itemsOf(page.request, uploadId))[0];
  expect(after.listing?.title).toBe(NEW_TITLE);
  expect(after.listing?.brand).toBe("Canon Japan");
  expect(after.listing?.item_specifics?.Brand).toBe("Canon Japan");
  expect(after.aiInstructions).toBe("Mention the lens cap is included.");
  await expect(page.getByRole("button", { name: "Unlock Title" })).toBeVisible();
});

test("check sold prices and use their median", async ({ page }) => {
  await fakeEbayInBrowser(page);
  await page.goto("/listings/new");
  const uploadId = await uploadThroughPage(page, 2);
  const [item] = await itemsOf(page.request, uploadId);
  expect((await page.request.post(`/api/items/${item.id}/confirm`)).ok()).toBe(true);
  await page.goto(`/listings/${item.id}`);
  await expectStage(page, [item], "ready");

  const activeLink = page.getByRole("link", { name: "See active on eBay" });
  const soldLink = page.getByRole("link", { name: "See sold on eBay" });
  await expect(activeLink).toBeVisible();
  await expect(soldLink).toBeVisible();
  await expect(activeLink).toHaveAttribute("target", "_blank");
  await expect(soldLink).toHaveAttribute("target", "_blank");

  // The fake: two sales priced $35 and $40 with shipping, plus a best offer left out.
  await page.getByRole("button", { name: /^Check sold prices \(uses 1 of your monthly searches\)/ }).click();
  await expect(page.getByText("2 sales · $36–$40 ·")).toBeVisible();
  await expect(page.getByText(/1\/100 searches/)).toBeVisible();
  await expect(page.getByRole("button", { name: /^Re-check sold prices \(uses 1 of your 100 monthly searches\)/ })).toBeVisible();
  await page.getByRole("button", { name: "Use $37.50", exact: true }).click();
  await expect(page.locator(`#price-${item.id}`)).toHaveValue("37.5");
  await page.getByText("3 sales (1 best offer, left out of the range)").click();
  await expect(page.getByText(/· best offer/)).toBeVisible();
  await expect(page.getByText("All changes saved")).toBeVisible();
  await expect
    .poll(async () => (await itemsOf(page.request, uploadId))[0].listing?.suggested_price)
    .toBe(37.5);
  // The edit keeps the sold check.
  expect((await itemsOf(page.request, uploadId))[0].soldComps?.median).toBe(37.5);
});

test("add photos to a written listing from its page", async ({ page }) => {
  page.on("dialog", (d) => void d.accept());
  await fakeEbayInBrowser(page);
  await page.goto("/listings/new");
  const uploadId = await uploadThroughPage(page, 2);
  const [item] = await itemsOf(page.request, uploadId);
  expect((await page.request.post(`/api/items/${item.id}/confirm`)).ok()).toBe(true);
  await page.goto(`/listings/${item.id}`);
  await expectStage(page, [item], "ready");

  // Adding a photo clears the written listing, so it asks first (accepted above).
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Add photos" }).click();
  await (await chooser).setFiles(await photoFiles(1));

  // Added to the end of this listing, not sorted into a new item; the
  // listing goes back to review.
  await expectStage(page, [item], "grouped");
  await expect(page.getByRole("img", { name: "Photo 3" })).toBeVisible({ timeout: 60_000 });
  const [after] = await itemsOf(page.request, uploadId);
  expect(after.photoIds).toHaveLength(3);
  expect(after.photoIds.slice(0, 2)).toEqual(item.photoIds);
  const state = await serverState(page.request);
  const added = state.uploads.find((u) => u.itemId === item.id);
  expect(added?.state).toBe("sorted");
  expect(state.items.filter((i) => i.uploadId === added?.id)).toHaveLength(0);

  // A photo the server can't read: the listing page says the add failed.
  let chooser2 = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Add photos" }).click();
  await (await chooser2).setFiles({ name: "broken.jpg", mimeType: "image/jpeg", buffer: Buffer.from("not a photo") });
  await expect(page.getByRole("alert").filter({ hasText: "Adding 1 photo failed" })).toBeVisible({ timeout: 60_000 });

  // One photo is refused, the owner discards the upload: the listing page
  // offers to add the one that arrived instead of saying it is being added.
  let refused = false;
  await page.route("**/api/uploads/*/photos/*", (route) => {
    if (refused) return route.continue();
    refused = true;
    return route.fulfill({ status: 400, json: { ok: false, error: "Refused for the test." } });
  });
  chooser2 = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Add photos" }).click();
  await (await chooser2).setFiles(await photoFiles(2));
  await page.getByRole("button", { name: "Discard" }).click();
  await page.unroute("**/api/uploads/*/photos/*");
  await expect(page.getByText(/didn.t finish/)).toBeVisible();
  await expect(page.getByText(/Adding \d+ photos?…/)).toHaveCount(0);
  await page.getByRole("button", { name: "Add the 1 that arrived" }).click();
  await expect(page.getByRole("img", { name: "Photo 4" })).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText(/didn.t finish/)).toHaveCount(0);

  // Written again with all four photos (and out of review for later tests).
  await page.getByRole("button", { name: "Confirm photos & write listing" }).click();
  await expectStage(page, [item], "ready");
  // The page then saves the default payment policy into it; let that land
  // here rather than during a later test.
  await expect
    .poll(async () => (await itemsOf(page.request, uploadId))[0].shipping?.paymentPolicyId, { timeout: 15_000 })
    .toBe(SHIPPING.paymentPolicyId);
});

test("delete from the detail page, and a listing deleted elsewhere", async ({ page }) => {
  page.on("dialog", (d) => void d.accept());
  await fakeEbayInBrowser(page);
  const make = async (name: string) => {
    const res = await page.request.post("/api/items", { data: { name } });
    expect(res.ok()).toBe(true);
    return (await res.json()) as ItemView;
  };

  const doomed = await make("Doomed");
  await page.goto(`/listings/${doomed.id}`);
  await expect(page.getByLabel("Item name", { exact: true })).toHaveValue("Doomed");
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(page).toHaveURL(/\/listings$/);
  await expect(page.locator(`[data-sku="${doomed.sku}"]`)).toHaveCount(0);

  // Deleted through the API while its page is open (another device).
  const gone = await make("Gone");
  await page.goto(`/listings/${gone.id}`);
  await expect(page.getByLabel("Item name", { exact: true })).toHaveValue("Gone");
  expect((await page.request.delete(`/api/items/${gone.id}`)).ok()).toBe(true);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.getByRole("heading", { name: "Listing not found" })).toBeVisible();
});

test("eBay's OAuth return lands on Settings", async ({ page }) => {
  await page.goto("/?ebay=declined");
  await expect(page).toHaveURL(/\/settings\?ebay=declined$|\/settings$/);
  await expect(page.getByText("eBay connection was declined.")).toBeVisible();
});

test("every screen fits a phone", async ({ page }) => {
  page.on("dialog", (d) => void d.accept());
  await page.setViewportSize({ width: 390, height: 844 });
  await fakeEbayInBrowser(page);
  await page.goto("/listings/new");
  await expectFitsWidth(page, 390);

  const uploadId = await uploadThroughPage(page, 2);
  const items = await itemsOf(page.request, uploadId);
  expect(items).toHaveLength(1);
  await expectStage(page, items, "grouped");
  await expectFitsWidth(page, 390);
  await page.screenshot({ path: "test-results/phone-new.png", fullPage: true });

  await page.getByRole("button", { name: /confirm all/i }).click();
  await page.goto("/listings");
  await expectStage(page, items, "ready");
  await expectFitsWidth(page, 390);
  await page.screenshot({ path: "test-results/phone-listings.png", fullPage: true });

  await page.goto(`/listings/${items[0].id}`);
  await expect(page.getByLabel("Title", { exact: true })).toBeVisible();
  await expectFitsWidth(page, 390);
  await page.screenshot({ path: "test-results/phone-detail.png", fullPage: true });

  await page.goto("/settings");
  await expectFitsWidth(page, 390);
});

test("an upload keeps going while you use other screens", async ({ page }) => {
  await fakeEbayInBrowser(page);
  // Hold the photos back until the owner has left New listing.
  let release!: () => void;
  const released = new Promise<void>((r) => (release = r));
  await page.route("**/api/uploads/*/photos/*", async (route) => {
    await released;
    await route.continue();
  });
  await page.goto("/listings/new");
  const uploadId = await chooseFiles(page, 4);
  await expect(page.getByText(/Uploaded 0 of 4 photos/)).toBeVisible();

  await page.getByRole("link", { name: /^Listings/ }).first().click();
  await expect(page).toHaveURL(/\/listings$/);
  const status = page.getByRole("status", { name: "Photo upload" });
  await expect(status).toContainText("Uploading photos: 0 of 4 sent");
  expect(await tabCloseGuarded(page)).toBe(true);

  release();
  await expect.poll(() => uploadState(page, uploadId), { timeout: 60_000 }).toBe("sorted");
  await expect(status).toHaveCount(0);
  // Polled: an earlier test's listing may still have a default-policy save
  // on its way, which guards the tab for a moment too.
  await expect.poll(() => tabCloseGuarded(page)).toBe(false);

  // Back on New listing the sorted upload is up for review, not "not finished".
  await page.getByRole("link", { name: "+ New listing" }).first().click();
  const items = await itemsOf(page.request, uploadId);
  expect(items).toHaveLength(2);
  await expectStage(page, items, "grouped");
  await expect(page.getByText(/Not finished/)).toHaveCount(0);
  await expect(page.getByText(/Photos uploaded\. The server is sorting them/)).toBeVisible();
});

test("photos that fail while you are elsewhere wait for your decision on New listing", async ({ page }) => {
  await fakeEbayInBrowser(page);
  let release!: () => void;
  const released = new Promise<void>((r) => (release = r));
  let refuse = true;
  let refused = 0;
  await page.route("**/api/uploads/*/photos/*", async (route) => {
    await released;
    if (refuse && refused++ === 0) await route.fulfill({ status: 422, json: { error: "Refused for the test." } });
    else await route.continue();
  });
  await page.goto("/listings/new");
  const uploadId = await chooseFiles(page, 2);

  await page.getByRole("link", { name: "Settings", exact: true }).first().click();
  await expect(page).toHaveURL(/\/settings$/);
  release();
  const status = page.getByRole("status", { name: "Photo upload" });
  await expect(status).toContainText("1 photo did not upload.");
  expect(await tabCloseGuarded(page)).toBe(true);
  expect(await uploadState(page, uploadId)).toBe("uploading");

  await status.getByRole("link", { name: "Retry, sort or discard" }).click();
  await expect(page).toHaveURL(/\/listings\/new$/);
  await expect(page.getByText("Failed: Refused for the test.")).toBeVisible();
  await expect(page.getByText(/Not finished/)).toHaveCount(0);

  refuse = false;
  await page.getByRole("button", { name: "Retry 1 failed" }).click();
  await expect.poll(() => uploadState(page, uploadId), { timeout: 60_000 }).toBe("sorted");
  const items = await itemsOf(page.request, uploadId);
  expect(items).toHaveLength(1);
  expect(items[0].photoIds).toHaveLength(2);
  await expectStage(page, items, "grouped");
  expect(await tabCloseGuarded(page)).toBe(false);
});

test.describe("taking photos on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("shots taken one at a time stay in one batch, through a lost connection and a reload", async ({ page }) => {
    await fakeEbayInBrowser(page);
    const before = new Set((await serverState(page.request)).uploads.map((u) => u.id));
    const newUploads = async () => (await serverState(page.request)).uploads.filter((u) => !before.has(u.id));
    const shots = await photoFiles(4);
    const take = async (button: string, n: number) => {
      const chooser = page.waitForEvent("filechooser");
      await page.getByRole("button", { name: button }).click();
      await (await chooser).setFiles(shots[n]);
    };
    await page.goto("/listings/new");
    await take("Take photo", 0);
    await expect(page.getByText("1 photo in this batch · all sent")).toBeVisible();

    // The connection drops: the shots wait on the phone, also over a reload.
    await page.route("**/api/uploads/*/photos/*", (r) => r.abort());
    await take("Take photo", 1);
    await take("Take photo", 2);
    await take("Take photo", 3);
    await expect(page.getByText("4 photos in this batch · 3 still to send")).toBeVisible();
    page.once("dialog", (dialog) => dialog.accept());
    await page.getByRole("button", { name: "Remove shot 4" }).tap();
    await expect(page.getByText("3 photos in this batch · 2 still to send", { exact: true })).toBeVisible();
    await expect(page.getByText(/saved on this phone/)).toBeVisible();
    await page.reload();
    await expect(page.getByRole("button", { name: "Continue taking photos" })).toBeVisible();
    await expect(page.getByText("3 photos in this batch · 2 still to send")).toBeVisible();
    expect(await newUploads()).toMatchObject([{ state: "uploading", photoCount: 1 }]);

    // It returns: everything is sent, one more is taken, and Done sorts once.
    await page.unroute("**/api/uploads/*/photos/*");
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(page.getByText("3 photos in this batch · all sent")).toBeVisible();
    await take("Continue taking photos", 3);
    await expect(page.getByText("4 photos in this batch · all sent")).toBeVisible();
    await page.getByRole("button", { name: "Done", exact: true }).click();
    await expect(page.getByText(/sorting them into items/)).toBeVisible();
    await expect.poll(async () => (await newUploads()).map((u) => [u.state, u.photoCount])).toEqual([["sorted", 4]]);
    const [upload] = await newUploads();
    const items = await itemsOf(page.request, upload.id);
    expect(items.map((i) => i.photoIds.length)).toEqual([2, 2]);

    // On a listing: remove a sent shot and add the remaining two on Done.
    await page.goto(`/listings/${items[0].id}`);
    await take("Take photo", 0);
    await take("Take photo", 1);
    await take("Take photo", 2);
    await expect(page.getByText("3 photos in this session · all sent")).toBeVisible();
    page.once("dialog", (dialog) => dialog.accept());
    await page.getByRole("button", { name: "Remove shot 3" }).tap();
    await expect(page.getByText("2 photos in this session · all sent")).toBeVisible();
    expect((await itemsOf(page.request, upload.id))[0].photoIds).toHaveLength(2);
    await page.getByRole("button", { name: "Done", exact: true }).click();
    await expect(page.getByRole("img", { name: "Photo 4" })).toBeVisible();
    expect((await itemsOf(page.request, upload.id))[0].photoIds).toHaveLength(4);

    // A shot is refused, then the listing is deleted on another device: the
    // controls to get out of the session stay reachable.
    await page.route("**/api/uploads/*/photos/*", (r) =>
      r.request().method() === "PUT"
        ? r.fulfill({ status: 413, json: { ok: false, code: "TOO_LARGE", error: "Too large for the test." } })
        : r.continue(),
    );
    await take("Take photo", 2);
    await expect(page.getByText(/could not be sent: Too large/)).toBeVisible();
    expect((await page.request.delete(`/api/items/${items[0].id}`)).ok()).toBe(true);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    const banner = page.getByRole("status", { name: "Taking photos" });
    await expect(banner).toContainText("That listing was deleted");
    await page.goto("/listings/new");
    await banner.getByRole("button", { name: "Leave out" }).click();
    await banner.getByRole("button", { name: "Done", exact: true }).click();
    await expect(banner).toHaveCount(0);
    await page.unroute("**/api/uploads/*/photos/*");

    // Out of review for the other tests.
    for (const item of items.slice(1)) expect((await page.request.delete(`/api/items/${item.id}`)).ok()).toBe(true);
  });
});
