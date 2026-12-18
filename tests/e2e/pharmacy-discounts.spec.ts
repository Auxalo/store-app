import { expect, test } from "@playwright/test";
import {
  addCashier,
  indicator,
  openCart,
  search,
  signUp,
  tapProduct,
} from "./helpers";
import { E2E_MODE } from "./mode";
import {
  addMedicine,
  becomePharmacy,
  billPercent,
  buyStock,
  switchUser,
  unlockAs,
} from "./pharmacy-helpers";

/**
 * Phase 2 discounts at the counter (plan §8.4): the bill's "% ছাড়" gives the same share to every
 * line that may take one (a "never discounted" medicine such as insulin gets nothing), and "লসে
 * বিক্রি" shows only to someone who may see purchase prices.
 */

test.afterEach(async ({ page }) => {
  await page.goto("about:blank").catch(() => undefined);
});

test("pharmacy discounts: the bill % skips a never-discounted line; 'selling at a loss' shows to the owner, never to a cashier", async ({
  page,
}, testInfo) => {
  test.skip(
    E2E_MODE === "online",
    "switching people at the counter is the same either way; run once",
  );
  test.setTimeout(300_000);
  const stamp = `${Date.now()}${testInfo.project.name}`;
  await signUp(page, `rxdisc${stamp}`, "নিরাময় ফার্মেসি");
  await becomePharmacy(page);
  // ৳100 a strip, bought at ৳5 a tablet (৳50 a strip).
  await addMedicine(page, {
    name: "ভিটা ক্যাপ",
    strip: "10",
    mrp: "100",
    cost: "5",
  });
  // Never discounted (an insulin pen, a baby formula).
  await addMedicine(page, {
    name: "ইনসুলিন পেন",
    strip: "10",
    mrp: "100",
    cost: "8",
    noDiscount: true,
  });
  await buyStock(page, [
    { medicine: "ভিটা ক্যাপ", qty: "10", tp: "50", batch: "VC01" },
    { medicine: "ইনসুলিন পেন", qty: "10", tp: "80", batch: "IN01" },
  ]);

  // The owner gives 60% off the bill: only the vitamin takes it.
  await page.goto("/pos");
  await expect(page.getByTestId("pos")).toBeVisible();
  await search(page).fill("ভিটা");
  await tapProduct(page, "ভিটা ক্যাপ");
  await search(page).fill("ইনসুলিন");
  await tapProduct(page, "ইনসুলিন পেন");
  await openCart(page);
  const cart = page.getByTestId("cart-panel");
  await expect(cart.getByTestId("cart-line")).toHaveCount(2);
  await expect(cart.getByTestId("cart-total")).toHaveText("৳২০০");
  await billPercent(page, "60");
  // ৳40 + ৳100.
  await expect(cart.getByTestId("cart-total")).toHaveText("৳১৪০");
  const vita = cart.getByTestId("cart-line").filter({ hasText: "ভিটা ক্যাপ" });
  const insulin = cart
    .getByTestId("cart-line")
    .filter({ hasText: "ইনসুলিন পেন" });
  // ৳40 for a strip bought at ৳50: the owner is told it sells at a loss.
  await expect(vita.getByTestId("line-below-cost")).toHaveText("লসে বিক্রি");
  await expect(insulin.getByTestId("line-below-cost")).toHaveCount(0);
  // 10% is not a loss.
  await billPercent(page, "10");
  await expect(cart.getByTestId("cart-total")).toHaveText("৳১৯০");
  await expect(vita.getByTestId("line-below-cost")).toHaveCount(0);
  for (const left of [1, 0]) {
    await cart
      .getByTestId("cart-line")
      .first()
      .getByRole("button", { name: "সরান", exact: true })
      .click();
    await expect(cart.getByTestId("cart-line")).toHaveCount(left);
  }

  // A cashier with the same bill never sees what it cost.
  await addCashier(page, "রিনা", `rxdiscc${stamp}`, "1234");
  await expect(indicator(page, "synced")).toBeVisible({ timeout: 30_000 });
  await switchUser(page);
  await unlockAs(page, "রিনা", "1234");
  // In the app (a reload would ask who is working again).
  await page.locator('a[href="/pos"]').first().click();
  await expect(page.getByTestId("pos")).toBeVisible();
  await search(page).fill("ভিটা");
  await tapProduct(page, "ভিটা ক্যাপ");
  await search(page).fill("ইনসুলিন");
  await tapProduct(page, "ইনসুলিন পেন");
  await openCart(page);
  await billPercent(page, "60");
  await expect(cart.getByTestId("cart-total")).toHaveText("৳১৪০");
  await expect(cart.getByTestId("line-below-cost")).toHaveCount(0);
  // ...and more than the cashier's 10% asks for a manager.
  await cart.getByTestId("complete-sale").click();
  await expect(page.getByTestId("cap-needs-manager")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("cap-needs-manager")).toHaveCount(0);
  // 10% on the vitamin (৳10 of ৳200) is within the cap: it sells.
  await billPercent(page, "10");
  await expect(cart.getByTestId("cart-total")).toHaveText("৳১৯০");
  await cart.getByTestId("complete-sale").click();
  await expect(page.locator("#print-receipt")).toBeVisible();
  await expect(page.getByTestId("cap-needs-manager")).toHaveCount(0);
});
