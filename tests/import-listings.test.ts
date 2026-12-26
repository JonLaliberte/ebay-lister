import sharp from "sharp";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  personal,
  inspect,
  ebayImport,
  ConversionRefused,
} from "@/lib/ebay/import";
import { fakeImport } from "@/lib/server/fake-import";
import {
  preview,
  importOne,
  discardImport,
} from "@/lib/server/import-listings";
import { getDb } from "@/lib/server/db";
import { items, photos, ebayImports } from "@/lib/server/schema";
import { readVariant } from "@/lib/server/photo-store";
import { hasTestDb, resetTables, useTestDatabase } from "./helpers/db";

it("admits only the trimmed personal marker", () => {
  for (const sku of ["PERSONAL", " personal ", "PeRsOnAl", "Personal"])
    expect(personal(sku)).toBe(true);
  for (const sku of [
    "",
    "  ",
    null,
    undefined,
    "STORE-43",
    "Personal-0003",
    "Personalized",
    "Store Personal",
    "personal.com",
  ])
    expect(personal(sku)).toBe(false);
});
it("explains migration blockers", () => {
  const { listings } = fakeImport();
  const { reason } = inspect({
    ...listings[1],
    ListingDuration: "Days_7",
    Location: " ",
    PrivateListing: "true",
    AutoPay: "false",
    SellerProfiles: {},
    InventoryTrackingMethod: "SKU",
  });
  for (const why of [
    "fixed price",
    "Good",
    "ZIP",
    "Private",
    "Immediate",
    "payment policy",
    "shipping policy",
    "return policy",
    "Tracked",
  ])
    expect(reason).toContain(why);
});
// Adapted from the GetItem ReturnAll / IncludeItemSpecifics sample.
// https://developer.ebay.com/devzone/xml/docs/Reference/ebay/GetItem.html
// OAuth replaces the sample's RequesterCredentials with the IAF header.
it("sends the documented GetItem XML and reads the seller's SKU, price and specifics", async () => {
  const fetch = vi.fn().mockResolvedValue(
    new Response(`<?xml version="1.0" encoding="UTF-8"?>
<GetItemResponse xmlns="urn:ebay:apis:eBLBaseComponents">
  <Timestamp>2022-04-14T23:27:06.981Z</Timestamp><Ack>Success</Ack><Version>1193</Version>
  <Item>
    <AutoPay>true</AutoPay><Currency>USD</Currency><ItemID>123456789012</ItemID>
    <ListingDuration>GTC</ListingDuration><ListingType>FixedPriceItem</ListingType>
    <SellingStatus><CurrentPrice currencyID="USD">425.00</CurrentPrice><ListingStatus>Active</ListingStatus></SellingStatus>
    <Site>US</Site><Title>Laptop &amp; charger</Title><SKU> PeRsOnAl </SKU>
    <PictureDetails><PictureURL>https://i.ebayimg.com/example.jpg</PictureURL></PictureDetails>
    <ItemSpecifics><NameValueList><Name>Brand</Name><Value>Apple</Value></NameValueList></ItemSpecifics>
  </Item>
</GetItemResponse>`),
  );
  vi.stubGlobal("fetch", fetch);
  try {
    const item = await ebayImport("test").get("123456789012");
    expect(fetch).toHaveBeenCalledWith(
      "https://api.ebay.com/ws/api.dll",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          "Content-Type": "text/xml",
          "X-EBAY-API-CALL-NAME": "GetItem",
          "X-EBAY-API-SITEID": "0",
          "X-EBAY-API-IAF-TOKEN": "test",
          "X-EBAY-API-COMPATIBILITY-LEVEL": expect.stringMatching(/^\d+$/),
        }),
        body: `<?xml version="1.0" encoding="utf-8"?>
<GetItemRequest xmlns="urn:ebay:apis:eBLBaseComponents"><DetailLevel>ReturnAll</DetailLevel><ItemID>123456789012</ItemID><IncludeItemSpecifics>true</IncludeItemSpecifics></GetItemRequest>`,
      }),
    );
    expect(item).toMatchObject({
      ItemID: "123456789012",
      SKU: " PeRsOnAl ",
      Title: "Laptop & charger",
      Currency: "USD",
      SellingStatus: { CurrentPrice: "425.00", ListingStatus: "Active" },
    });
    expect(inspect(item).listing?.item_specifics).toEqual({ Brand: "Apple" });
  } finally {
    vi.unstubAllGlobals();
  }
});
it("pages Trading XML without coercing SKU or item numbers and checks the migration result", async () => {
  const fetch = vi
    .fn()
    .mockImplementationOnce(
      async () =>
        new Response(
          "<GetMyeBaySellingResponse><Ack>Success</Ack><ActiveList><ItemArray><Item><ItemID>001</ItemID><SKU> Personal </SKU></Item></ItemArray><PaginationResult><TotalNumberOfPages>2</TotalNumberOfPages></PaginationResult></ActiveList></GetMyeBaySellingResponse>",
        ),
    )
    .mockImplementationOnce(
      async () =>
        new Response(
          "<GetMyeBaySellingResponse><Ack>Success</Ack><ActiveList><ItemArray><Item><ItemID>002</ItemID><SKU>Store</SKU></Item></ItemArray><PaginationResult><TotalNumberOfPages>2</TotalNumberOfPages></PaginationResult></ActiveList></GetMyeBaySellingResponse>",
        ),
    )
    .mockImplementationOnce(async () =>
      Response.json({
        responses: [
          {
            statusCode: 200,
            listingId: "999",
            inventoryItems: [{ sku: "Personal-0001", offerId: "8" }],
          },
        ],
      }),
    );
  vi.stubGlobal("fetch", fetch);
  try {
    const api = ebayImport("test");
    expect(await api.active((_, sku) => personal(sku))).toEqual([
      { id: "001", sku: " Personal " },
    ]);
    expect(fetch.mock.calls[1][1].body).toContain("<PageNumber>2");
    await expect(api.migrate("001", "Personal-0001")).rejects.toThrow(
      /unconfirmed/,
    );
  } finally {
    vi.unstubAllGlobals();
  }
});

it("preserves Trading and Inventory refusal text in errors and logs", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          "<ReviseFixedPriceItemResponse><Ack>Failure</Ack><Errors><LongMessage>Blocked revision</LongMessage></Errors></ReviseFixedPriceItemResponse>",
        ),
      )
      .mockResolvedValueOnce(
        Response.json({
          responses: [
            { statusCode: 400, errors: [{ message: "Missing policy" }] },
          ],
        }),
      ),
  );
  try {
    const api = ebayImport("test");
    await expect(api.revise("1", "Personal-0001")).rejects.toThrow(
      /Blocked revision/,
    );
    await expect(api.migrate("1", "Personal-0001")).rejects.toThrow(
      /SKU changed on eBay, conversion refused: Missing policy/,
    );
    expect(log).toHaveBeenCalledTimes(2);
  } finally {
    vi.unstubAllGlobals();
    log.mockRestore();
  }
});
describe.skipIf(!hasTestDb)("Personal imports", () => {
  useTestDatabase();
  let dir: string;
  beforeEach(async () => {
    await resetTables();
    dir = await mkdtemp(join(tmpdir(), "lister-import-"));
    vi.stubEnv("DATA_DIR", dir);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  });
  it("filters before details, reports duplicates and never reserves on preview or forged selection", async () => {
    const { api, listings } = fakeImport();
    const get = vi.spyOn(api, "get");
    const now = new Date();
    await getDb().insert(items).values({
      id: "known",
      name: "Already here",
      sku: "Personal-0008",
      stage: "posted",
      ebayListingId: listings[0].ItemID,
      createdAt: now,
      updatedAt: now,
    });
    expect(await preview(api)).toMatchObject({
      next: 9,
      rows: [
        {
          reason: "Already in the app",
          originalSku: " Personal ",
          price: "22.50",
        },
        { reason: expect.stringContaining("fixed price") },
      ],
    });
    for (const item of listings)
      await expect(importOne(api, item.ItemID)).rejects.toThrow();
    expect(
      get.mock.calls.every(([id]) =>
        listings.slice(0, 2).some((i) => i.ItemID === id),
      ),
    ).toBe(true);
    expect(await getDb().select().from(ebayImports)).toHaveLength(0);
  });
  it("keeps a refused trial visible, blocks a second and refreshes its details on retry", async () => {
    const {
      api,
      listings: [one, two],
    } = fakeImport();
    two.ListingType = "FixedPriceItem";
    const migrate = api.migrate;
    api.migrate = async () => {
      throw new ConversionRefused(
        "SKU changed on eBay, conversion refused: Missing policy",
      );
    };
    await expect(importOne(api, one.ItemID)).rejects.toThrow(/Missing policy/);
    const data = await preview(api);
    expect(data.trial).toBe(true);
    expect(data.rows[0].notice).toContain("Missing policy");
    await expect(importOne(api, two.ItemID)).rejects.toThrow(/trial/);
    api.migrate = migrate;
    one.Description =
      "<p>Clean &amp; dry</p><script>ignore</script><p>New bulb</p>";
    one.Title = "Updated lamp";
    one.SellingStatus.CurrentPrice = "34.00";
    one.PictureDetails = { PictureURL: ["https://i.ebayimg.com/new.png"] };
    api.photo = async () =>
      sharp({ create: { width: 5, height: 5, channels: 3, background: "red" } })
        .png()
        .toBuffer();
    await importOne(api, one.ItemID);
    expect((await preview(api)).trial).toBe(false);
    const [row] = await getDb().select().from(items);
    expect(JSON.parse(row.listing!)).toMatchObject({
      description: "Clean & dry\nNew bulb",
      title: "Updated lamp",
      suggested_price: 34,
    });
    expect((await getDb().select().from(photos))[0].mediaType).toBe(
      "image/png",
    );
    await expect(discardImport(one.ItemID, row.id)).rejects.toThrow(/changed/);
  });
  it("reports concurrent imports and lets a stranded checkpoint be discarded locally", async () => {
    const {
      api,
      listings: [one],
    } = fakeImport();
    api.photo = async () => {
      await expect(importOne(api, one.ItemID)).rejects.toThrow(
        /Already importing/,
      );
      throw Error("photo failed");
    };
    await expect(importOne(api, one.ItemID)).rejects.toThrow("photo failed");
    one.SellingStatus.ListingStatus = "Ended";
    const [row] = (await preview(api)).rows.filter((r) => r.jobId);
    await discardImport(row.id, row.jobId!);
    expect(await getDb().select().from(ebayImports)).toHaveLength(0);
    expect(one.SKU).toBe(" Personal ");
  });
  it("recovers both lost replies, keeps the same SKU and photos and saves live IDs once", async () => {
    const { api, listings } = fakeImport();
    const id = listings[0].ItemID;
    const photo = vi.spyOn(api, "photo");
    const revise = api.revise,
      migrate = api.migrate;
    api.revise = vi.fn(async (...args: [string, string]) => {
      await revise(...args);
      throw Error("lost revision");
    });
    api.migrate = vi.fn(async (...args: [string, string]) => {
      await migrate(...args);
      throw Error("lost conversion");
    });
    await expect(importOne(api, id)).rejects.toThrow("lost revision");
    expect((await preview(api)).rows[0]).toMatchObject({
      resume: true,
      sku: "Personal-0001",
    });
    await expect(importOne(api, id)).rejects.toThrow("lost conversion");
    await importOne(api, id);
    expect(photo).toHaveBeenCalledTimes(1);
    expect(api.revise).toHaveBeenCalledTimes(1);
    expect(api.migrate).toHaveBeenCalledTimes(1);
    expect(await getDb().select().from(items)).toMatchObject([
      {
        stage: "posted",
        sku: "Personal-0001",
        ebayListingId: id,
        ebayOfferId: id,
      },
    ]);
    const [p] = await getDb().select().from(photos);
    expect(await readVariant(p.id, "preview")).toBeTruthy();
  });
  it.each(["revise", "migrate"])(
    "stops on a store SKU immediately before %s",
    async (step) => {
      const { api, listings } = fakeImport();
      const revise = vi.spyOn(api, "revise"),
        migrate = vi.spyOn(api, "migrate");
      const offer = api.offer;
      api.offer = async (sku, id) => {
        if (step === "revise" || listings[0].SKU === sku)
          listings[0].SKU = "STORE-2";
        return offer(sku, id);
      };
      await expect(importOne(api, listings[0].ItemID)).rejects.toThrow(
        /changed/,
      );
      expect(revise).toHaveBeenCalledTimes(step === "revise" ? 0 : 1);
      expect(migrate).not.toHaveBeenCalled();
      expect(await getDb().select().from(items)).toHaveLength(0);
    },
  );
});
