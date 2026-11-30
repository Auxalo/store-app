import { expect, test } from "@playwright/test";
import {
  addCategory,
  createProduct,
  openCart,
  signUp,
  tapProduct,
} from "./helpers";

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
  await page.getByTestId("tax-add").click();
  await page.getByTestId("tax-name").fill("VAT");
  await page.getByTestId("tax-rate-input").fill("15");
  await page.getByTestId("tax-save").click();
  await expect(page.getByTestId("tax-dialog")).toHaveCount(0);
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
  // One line: the tax name and the amount, no percentage.
  await expect(receipt.getByTestId("receipt-tax")).toHaveText(/^VATs*৳১৫.০০$/);
  await expect(receipt.getByTestId("receipt-tax")).toContainText("৳১৫.০০");
  await expect(receipt).toContainText("৳১৬৫.০০");

  // The saved sale keeps it.
  await page.goto("/sales");
  await expect(page.getByText("৳১৬৫").first()).toBeVisible();
});

test("tax: one applied to a product category, edited, then deleted; old receipts keep it", async ({
  page,
}, testInfo) => {
  test.setTimeout(240_000);
  await signUp(page, `taxc${Date.now()}${testInfo.project.name}`);
  await page.goto("/categories");
  await addCategory(page, "Dairy", "দুগ্ধজাত");
  await expect(
    page.getByTestId("category-row").filter({ hasText: "দুগ্ধজাত" }),
  ).toBeVisible();

  await createProduct(page, { name: "সাবান", price: "100", stock: "10" });
  await page.goto("/products/new");
  await page.getByLabel("পণ্যের নাম").fill("দুধ");
  await page.getByLabel("বিক্রয়মূল্য (৳)").fill("100");
  await page.getByLabel(/এখন হাতে স্টক/).fill("10");
  await page.getByLabel("ক্রয়মূল্য (৳)", { exact: true }).fill("80");
  await page
    .getByText("ক্যাটাগরি", { exact: true })
    .locator("xpath=..")
    .getByRole("combobox")
    .click();
  await page.getByRole("option", { name: "দুগ্ধজাত" }).click();
  await page.getByRole("button", { name: "সংরক্ষণ" }).click();
  await expect(page).toHaveURL(/\/products$/);

  // Prices include tax (the default). VAT 15% is the default; "Low" 5% for dairy.
  await page.goto("/customize/tax");
  await page.getByTestId("tax-enabled").click();
  await page.getByTestId("tax-add").click();
  await page.getByTestId("tax-name").fill("VAT");
  await page.getByTestId("tax-rate-input").fill("15");
  await page.getByTestId("tax-save").click();
  await expect(page.getByTestId("tax-dialog")).toHaveCount(0);
  await page.getByTestId("tax-add").click();
  await page.getByTestId("tax-name").fill("Low");
  await page.getByTestId("tax-rate-input").fill("5");
  await page.getByTestId("tax-categories").getByText("দুগ্ধজাত").click();
  await page.getByTestId("tax-save").click();
  await expect(page.getByTestId("tax-dialog")).toHaveCount(0);
  const low = page.getByTestId("tax-rate").filter({ hasText: "Low" });
  await expect(low.getByTestId("tax-applies")).toContainText("দুগ্ধজাত");

  // Edit: 5% becomes 10%.
  await low.getByTestId("tax-edit").click();
  await page.getByTestId("tax-rate-input").fill("10");
  await page.getByTestId("tax-save").click();
  await expect(low).toContainText("Low · ১০%");

  // Milk (dairy) gets Low 10%, soap the default VAT 15%.
  await page.goto("/pos");
  await tapProduct(page, "দুধ");
  await tapProduct(page, "সাবান");
  await openCart(page);
  const cart = page.getByTestId("cart-panel");
  await expect(cart.getByTestId("cart-total")).toHaveText("৳২০০");
  await cart.getByTestId("complete-sale").click();
  const receipt = page.locator("#print-receipt");
  // One line for both rates: 9,09 (milk, 10% inside 100) + 13,04 (soap, 15% inside 100).
  await expect(receipt.getByTestId("receipt-tax")).toHaveCount(1);
  await expect(receipt.getByTestId("receipt-tax")).toContainText("৳২২.১৩");
  await expect(receipt).not.toContainText("%");

  // Delete Low: gone from the list, the old receipt still shows it.
  await page.goto("/customize/tax");
  await page
    .getByTestId("tax-rate")
    .filter({ hasText: "Low" })
    .getByTestId("tax-edit")
    .click();
  await page.getByTestId("tax-delete").click();
  await page.getByTestId("tax-delete").click();
  await expect(page.getByTestId("tax-rate")).toHaveCount(1);
  await page.goto("/sales");
  await page.getByTestId("sale-row").first().click();
  await expect(
    page.locator("#print-receipt").getByTestId("receipt-tax"),
  ).toContainText("৳২২.১৩");
});
