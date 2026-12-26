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
      name: /Brass desk lamp.*\$22\.50.*Original SKU Personal/,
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
});
