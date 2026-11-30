import { expect, test } from "@playwright/test";
import { createProduct, openCart, signUp, tapProduct } from "./helpers";

test.afterEach(async ({ page }) => {
  await page.goto("about:blank").catch(() => undefined);
});

test("the shop picks its time zone in Customize, and receipts (old ones too) show that time", async ({
  page,
}, testInfo) => {
  test.setTimeout(180_000);
  await signUp(page, `tz${Date.now()}${testInfo.project.name}`);
  await createProduct(page, { name: "ফ্রেশ দুধ", price: "50", stock: "10" });

  await page.goto("/pos");
  await tapProduct(page, "ফ্রেশ দুধ");
  await openCart(page);
  await page.getByTestId("cart-panel").getByTestId("complete-sale").click();
  const receipt = page.locator("#print-receipt");
  const dateLine = receipt.getByText(/^তারিখ/);
  const dhaka = (await dateLine.textContent()) ?? "";
  expect(dhaka).not.toBe("");

  // Dhaka until the shop chooses; then Italy.
  await page.goto("/customize");
  await page.getByTestId("card-time-zone").click();
  await expect(page).toHaveURL(/\/customize\/time-zone$/);
  await expect(page.getByTestId("time-zone-Asia/Dhaka")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await page.getByTestId("time-zone-Europe/Rome").click();
  await expect(page.getByTestId("time-zone-Europe/Rome")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await page.reload();
  await expect(page.getByTestId("time-zone-Europe/Rome")).toHaveAttribute(
    "aria-pressed",
    "true",
  );

  // The same sale now shows Rome time.
  await page.goto("/sales");
  await page.getByTestId("sale-row").first().click();
  const romeLine = page.locator("#print-receipt").getByText(/^তারিখ/);
  await expect(romeLine).toBeVisible();
  await expect(romeLine).not.toHaveText(dhaka);
});
