import crypto from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { hasTestDb, resetTables, useTestDatabase } from "./helpers/db";
import { allocateSku, formatSku, getSetting, setSetting } from "@/lib/server/settings";
import { getDb } from "@/lib/server/db";
import { items } from "@/lib/server/schema";

describe("formatSku", () => {
  it("pads to four digits and keeps counting past 9999", () => {
    expect(formatSku(1)).toBe("Personal-0001");
    expect(formatSku(42)).toBe("Personal-0042");
    expect(formatSku(9999)).toBe("Personal-9999");
    expect(formatSku(10000)).toBe("Personal-10000");
  });
});

describe.skipIf(!hasTestDb)("settings (database)", () => {
  useTestDatabase();
  beforeEach(() => resetTables());

  it("returns the fallback for a missing key", async () => {
    expect(await getSetting("sort_model", "gpt-6-sol")).toBe("gpt-6-sol");
  });

  it("stores JSON values and overwrites on a second set", async () => {
    await setSetting("sort_model", "gpt-6-luna");
    expect(await getSetting("sort_model", "x")).toBe("gpt-6-luna");
    await setSetting("sort_model", { a: [1, 2] });
    expect(await getSetting("sort_model", {})).toEqual({ a: [1, 2] });
  });

  it("starts SKUs at Personal-0001 and counts up", async () => {
    expect(await allocateSku()).toBe("Personal-0001");
    expect(await allocateSku()).toBe("Personal-0002");
    expect(await getSetting("next_sku_number", 0)).toBe(3);
  });

  it("50 concurrent allocations get 50 distinct, well-formed SKUs", async () => {
    const skus = await Promise.all(Array.from({ length: 50 }, () => allocateSku()));
    expect(new Set(skus).size).toBe(50);
    for (const s of skus) expect(s).toMatch(/^Personal-\d{4}$/);
    expect([...skus].sort()).toEqual(
      Array.from({ length: 50 }, (_, i) => formatSku(i + 1)),
    );
  });

  it("goes from Personal-9999 to Personal-10000", async () => {
    await setSetting("next_sku_number", 9999);
    expect(await allocateSku()).toBe("Personal-9999");
    expect(await allocateSku()).toBe("Personal-10000");
  });

  it("never reuses a number an existing item's SKU already has, even if the counter falls behind", async () => {
    // e.g. a database restore reverted the counter to an earlier value while
    // items.sku rows allocated after that point still exist.
    const now = new Date();
    await getDb()
      .insert(items)
      .values({
        id: crypto.randomUUID(),
        sku: "Personal-0050",
        name: "existing item",
        locationNote: "",
        stage: "grouped",
        revision: 0,
        createdAt: now,
        updatedAt: now,
      });
    await setSetting("next_sku_number", 5);

    expect(await allocateSku()).toBe("Personal-0051");
    expect(await getSetting("next_sku_number", 0)).toBe(52);
    expect(await allocateSku()).toBe("Personal-0052");
  });
});
