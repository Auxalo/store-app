import { expect, test } from "@playwright/test";
import { createProduct, openCart, signUp, tapProduct } from "./helpers";

test.afterEach(async ({ page }) => {
  await page.goto("about:blank").catch(() => undefined);
});

test("tax: off shows nothing; on with VAT 15% added on top, a product with No tax, the cart and the receipt show it", async ({
  page,
}, testInfo) => {
  test.setTimeout(240_000);
  await signUp(page, `tax${Date.now()}${testInfo.project.name}`);

  // Off: no tax choice on a product.
  await page.goto("/products/new");
  await expect(page.getByLabel("পণ্যের নাম")).toBeVisible();
  await expect(page.getByTestId("product-tax")).toHaveCount(0);

  // Turn it on: tax added on top, one category (it becomes the default).
  await page.goto("/customize");
  await page.getByTestId("card-tax").click();
  await expect(page).toHaveURL(/\/customize\/tax$/);
  await page.getByTestId("tax-enabled").click();
  await page.getByTestId("tax-on-top").click();
  await expect(page.getByTestId("tax-on-top")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await page.getByTestId("tax-name").fill("VAT");
  await page.getByTestId("tax-rate-input").fill("15");
  await page.getByTestId("tax-add").click();
  await expect(page.getByTestId("tax-rate")).toContainText("VAT · ১৫%");
  await expect(page.getByTestId("tax-rate")).toContainText("ডিফল্ট");

  // One product follows the default, one has No tax.
  await createProduct(page, { name: "চিনি", price: "100", stock: "10" });
  await page.goto("/products/new");
  await page.getByLabel("পণ্যের নাম").fill("ডিম");
  await page.getByLabel("বিক্রয়মূল্য (৳)").fill("50");
  await page.getByLabel("ক্রয়মূল্য (৳)", { exact: true }).fill("40");
  await page.getByLabel(/এখন হাতে স্টক/).fill("10");
  await page.getByTestId("product-tax").click();
  await page.getByRole("option", { name: "ট্যাক্স নেই" }).click();
  await page.getByRole("button", { name: "সংরক্ষণ" }).click();
  await expect(page).toHaveURL(/\/products$/);

  // The cart: 100 + 50, VAT 15 only on the sugar, total 165.
  await page.goto("/pos");
  await tapProduct(page, "চিনি");
  await tapProduct(page, "ডিম");
  await openCart(page);
  const cart = page.getByTestId("cart-panel");
  await expect(cart.getByTestId("cart-tax")).toHaveText("+৳১৫.০০");
  await expect(cart.getByTestId("cart-total")).toHaveText("৳১৬৫");
  await cart.getByTestId("complete-sale").click();

  const receipt = page.locator("#print-receipt");
  await expect(receipt.getByTestId("receipt-tax")).toContainText("VAT ১৫%");
  await expect(receipt.getByTestId("receipt-tax")).toContainText("৳১৫.০০");
  await expect(receipt).toContainText("৳১৬৫.০০");

  // The saved sale keeps it.
  await page.goto("/sales");
  await expect(page.getByText("৳১৬৫").first()).toBeVisible();
});
