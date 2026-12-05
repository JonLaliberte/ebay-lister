import { expect, test as setup } from "@playwright/test";
import { ACCESS_CODE, AUTH_STATE } from "../playwright.config";

// Signs in once through the real form; every test starts with that cookie.
setup("sign in with the access code", async ({ page }) => {
  await page.goto("/listings");
  await page.getByLabel("Access code").fill(ACCESS_CODE);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("button", { name: "Sign in" })).toHaveCount(0);
  await expect(page).toHaveURL(/\/listings$/);
  await page.context().storageState({ path: AUTH_STATE });
});
