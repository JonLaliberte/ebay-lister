import { expect, test } from "@playwright/test";

test("preview Personal listings and convert a single trial", async ({
  page,
}) => {
  await page.goto("/import");
  await page.getByRole("button", { name: "Preview listings" }).click();
  await expect(page.getByText(/Requires fixed price/)).toBeVisible();
  await expect(page.getByText("Store stock")).toHaveCount(0);
  await expect(
    page.getByRole("checkbox", {
      name: /Brass desk lamp.*\$50\.00.*Original SKU Personal/,
    }),
  ).toBeVisible();
  await expect(
    page.getByRole("checkbox", { name: /Oak stool/ }),
  ).toBeDisabled();
  const second = page.getByRole("checkbox", { name: /Blue vase/ });
  await expect(second).toBeEnabled();
  await page.getByRole("checkbox", { name: /Brass desk lamp/ }).check();
  await expect(second).toBeDisabled();
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "Import selected (1)" }).click();
  await expect(
    page.getByText(/Imported Brass desk lamp · Personal-/),
  ).toBeVisible();

  const state = await (await page.request.get("/api/state")).json();
  const lamp = state.items.find(
    (i: { listingId: string }) => i.listingId === "220000000000",
  );
  await page.goto("/listings/" + lamp.id);
  const check = page.getByRole("button", {
    name: "Re-check comparable asking prices",
  });
  await page.getByLabel("Price", { exact: true }).fill("51");
  await expect(check).toBeDisabled();
  await expect(
    page.getByRole("button", { name: /^Check sold prices/ }),
  ).toBeDisabled();
  await page.getByRole("button", { name: "Discard edits" }).click();
  await check.click();
  const lower = page.getByRole("button", { name: "Lower to $45.00" });
  await lower.click();
  await expect(page.getByText(/50.00 → 45.00/)).toBeVisible();
  await expect(page.getByLabel("Price", { exact: true })).toHaveValue("50");
  await page.getByRole("button", { name: "Confirm update" }).click();
  await expect(page.getByText("Updated on eBay.")).toBeVisible();
  await expect(page.getByLabel("Price", { exact: true })).toHaveValue("45");
  await expect(lower).toHaveCount(0);
});
