import { expect, type Page, test } from "@playwright/test";
import { indicator, openCart, search, signUp, tapProduct } from "./helpers";
import { E2E_MODE } from "./mode";
import {
  addMedicine,
  addSupplier,
  becomePharmacy,
  bn,
  buyStock,
  openSupplier,
} from "./pharmacy-helpers";

/**
 * Phase 4: near-expiry stock from the shelf to the company. A clearance discount at the counter, an
 * exchange where only the difference is paid, a company return settled in parts (and one settlement
 * cancelled), and a full stock count that finds some missing.
 */

test.afterEach(async ({ page }) => {
  await page.goto("about:blank").catch(() => undefined);
});

/** "MM/YY" of next month in Dhaka: 28 to 61 days left, so near expiry whatever today is. */
function expiryNextMonth(): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Dhaka",
    year: "numeric",
    month: "2-digit",
  }).formatToParts(new Date());
  const get = (type: string) =>
    Number(parts.find((p) => p.type === type)?.value);
  const month = (get("month") % 12) + 1;
  const year = get("year") + (month === 1 ? 1 : 0);
  return `${String(month).padStart(2, "0")}/${String(year % 100).padStart(2, "0")}`;
}

const MEDICINE = "সেফটি ট্যাব";
const SUPPLIER = "স্কয়ার ডিপো";

/** What the shop owes the supplier, on their page. */
async function expectOwed(page: Page, amount: string) {
  await openSupplier(page, SUPPLIER);
  await expect(page.getByTestId("party-balance-total")).toContainText(
    bn(amount),
    { timeout: 20_000 },
  );
}

/** The one batch's stock on the product's page. */
async function expectStock(page: Page, productId: string, qty: string) {
  await page.goto(`/products/view?id=${productId}`);
  await expect(
    page.getByTestId("batch-row").getByTestId("batch-qty"),
  ).toHaveText(bn(qty), { timeout: 20_000 });
}

test("pharmacy: clearance, exchange, a company return settled in parts, and a stock count", async ({
  page,
}, testInfo) => {
  test.setTimeout(420_000);
  await signUp(
    page,
    `rxret${Date.now()}${testInfo.project.name}`,
    "সেবা ফার্মেসি",
  );
  await becomePharmacy(page);
  // Strips of 10, MRP ৳100 a strip.
  const productId = await addMedicine(page, {
    name: MEDICINE,
    strip: "10",
    mrp: "100",
    cost: "7",
  });
  await addSupplier(page, SUPPLIER);

  // --- 10 strips at ৳70 on credit, expiring next month: ৳700 owed.
  await page.goto("/purchases/new");
  await expect(page.getByTestId("pharmacy-grid")).toBeVisible();
  await page.getByTestId("supplier-button").click();
  await page.getByRole("button", { name: SUPPLIER }).click();
  await expect(page.getByTestId("supplier-button")).toContainText(SUPPLIER);
  await page.getByTestId("purchase-search").fill(MEDICINE);
  await page
    .getByTestId("product-results")
    .getByRole("button")
    .filter({ hasText: MEDICINE })
    .first()
    .click();
  const row = page.getByTestId("purchase-line").filter({ hasText: MEDICINE });
  await row.getByTestId("grid-qty").fill("10");
  await row.getByTestId("grid-tp").fill("70");
  await row.getByTestId("grid-expiry").fill(expiryNextMonth());
  await row.getByTestId("grid-batch").fill("NE100");
  await page.getByTestId("purchase-paid").fill("0");
  await page.getByTestId("save-purchase").click();
  await expect(page).toHaveURL(/\/purchases\/view\?id=/);

  // --- Clearance (§8.4): 20% off this batch until it expires.
  await page.goto(`/products/view?id=${productId}`);
  await page.getByTestId("batch-row").getByTestId("batch-menu").click();
  await page.getByTestId("batch-action-clearance").click();
  await page.getByTestId("clearance-percent").fill("20");
  await page.getByTestId("batch-action-save").click();
  await expect(page.getByTestId("batch-clearance")).toContainText(bn("20"));

  // --- The counter gives it by itself: a strip for ৳80.
  await page.goto("/pos");
  await expect(page.getByTestId("pos")).toBeVisible();
  await search(page).fill(MEDICINE);
  await tapProduct(page, MEDICINE);
  await openCart(page);
  await expect(page.getByTestId("cart-total")).toHaveText(bn("৳80"));
  await page.getByTestId("complete-sale").click();
  const receipt = page.locator("#print-receipt");
  await expect(receipt).toBeVisible();
  await expect(receipt).toContainText("NE100");
  // An ordinary sale says nothing of an exchange.
  await expect(receipt).not.toContainText("ফেরত আসা মাল");

  // --- Exchange (§8.7): the strip comes back, two strips go: ৳160 less ৳80.
  await page.goto("/sales");
  await page.getByTestId("sale-row").first().click();
  await expect(page).toHaveURL(/\/sales\/view\?id=/);
  await page.getByTestId("exchange-items").click();
  await page.getByTestId("return-lines").getByLabel("ফেরতের পরিমাণ").fill("1");
  await page.getByTestId("confirm-return").click();
  await expect(page).toHaveURL(/\/pos/);
  await search(page).fill(MEDICINE);
  await tapProduct(page, MEDICINE);
  await tapProduct(page, MEDICINE);
  await openCart(page);
  await expect(page.getByTestId("exchange-strip")).toBeVisible();
  await expect(page.getByTestId("exchange-refund")).toHaveText(bn("−৳80"));
  await expect(page.getByTestId("exchange-net")).toHaveText(bn("৳80"));
  await page.getByTestId("complete-sale").click();
  await expect(receipt).toBeVisible();
  // The receipt says what came back and the one difference that was paid.
  const footer = receipt.getByTestId("receipt-pharmacy-footer");
  await expect(footer).toContainText("ফেরত আসা মাল");
  await expect(footer).toContainText(bn("পার্থক্য নেওয়া হয়েছে: ৳80"));
  // 10 − 1 + 1 − 2.
  await expectStock(page, productId, "8 পাতা");

  // --- Company return (§9.3): the builder has the batch; 5 strips go back, ৳350 at cost.
  await page.goto("/pharmacy/returns/new");
  await page.getByTestId("return-group").click();
  await expect(page.getByTestId("return-supplier")).toHaveText(SUPPLIER);
  await expect(page.getByTestId("return-value")).toHaveText(bn("৳560"));
  await page.getByTestId("return-line-qty").fill("5");
  await expect(page.getByTestId("return-value")).toHaveText(bn("৳350"));
  await page.getByTestId("return-slip").fill("SL-77");
  await page.getByTestId("save-company-return").click();
  await expect(page).toHaveURL(/\/pharmacy\/returns\/view\?id=/);
  const returnUrl = page.url();
  await expect(page.getByTestId("return-status")).toHaveText("অপেক্ষায়");
  await expect(page.getByTestId("return-remaining")).toHaveText(bn("৳350"));
  // The goods are gone, the money is not here yet.
  await expectOwed(page, "৳700");
  await page.goto("/pharmacy/returns");
  await expect(page.getByTestId("stuck-sum")).toContainText(bn("৳350"));

  // --- ৳200 credited, the rest in cash.
  await page.goto(returnUrl);
  await page.getByTestId("settle-return").click();
  await page.getByTestId("settle-credited").fill("200");
  await page.getByTestId("settle-save").click();
  await expect(page.getByTestId("return-remaining")).toHaveText(bn("৳150"));
  await expect(page.getByTestId("settle-save")).toHaveCount(0);
  await page.getByTestId("settle-return").click();
  await page.getByTestId("settle-cash").fill("150");
  await page.getByTestId("settle-save").click();
  await expect(page.getByTestId("return-status")).toHaveText("মিটে গেছে");
  // Settled in part or whole, the return itself cannot be cancelled.
  await expect(page.getByTestId("cancel-company-return")).toHaveCount(0);
  await expectOwed(page, "৳500");

  // --- The credit was a mistake: cancelled, the due is as it was and the return is open again.
  await page.goto(returnUrl);
  await page
    .getByTestId("settlement")
    .filter({ hasText: bn("৳200") })
    .getByTestId("void-settlement")
    .click();
  await page.getByTestId("void-settlement-confirm").click();
  await expect(page.getByTestId("return-remaining")).toHaveText(bn("৳200"));
  await expect(page.getByTestId("return-status")).toHaveText("অপেক্ষায়");
  await expectOwed(page, "৳700");

  // --- Stock count (§9.5): 3 strips by the records, 2 strips and 5 tablets on the shelf.
  await page.goto("/inventory/count");
  if (E2E_MODE === "offline")
    await expect(indicator(page, "synced")).toBeVisible({ timeout: 30_000 });
  await page.getByTestId("count-kind-all").click();
  await page.getByTestId("count-start").click();
  const line = page.getByTestId("count-line");
  await expect(line).toHaveCount(1);
  await line.locator('[data-testid="count-box"][data-base="10"]').fill("2");
  await line.locator('[data-testid="count-box"][data-base="1"]').fill("5");
  await expect(line.getByTestId("count-diff")).toContainText(bn("5"));
  await page.getByTestId("count-save").click();
  await page.getByTestId("count-confirm").click();
  await expect(page.getByTestId("count-row")).toHaveCount(1, {
    timeout: 20_000,
  });
  await expectStock(page, productId, "2 পাতা 5 ট্যাব");
});

test("pharmacy online: the return's answer is lost on the way; taking the exchange off cancels that return", async ({
  page,
}, testInfo) => {
  test.skip(
    E2E_MODE !== "online",
    "offline, an exchange is saved on the device in one piece",
  );
  test.setTimeout(240_000);
  await signUp(
    page,
    `rxlost${Date.now()}${testInfo.project.name}`,
    "সেবা ফার্মেসি",
  );
  await becomePharmacy(page);
  const productId = await addMedicine(page, {
    name: MEDICINE,
    strip: "10",
    mrp: "100",
    cost: "7",
  });
  await buyStock(page, [
    { medicine: MEDICINE, qty: "10", tp: "70", batch: "LA100" },
  ]);
  const sellOne = async () => {
    await page.goto("/pos");
    await expect(page.getByTestId("pos")).toBeVisible();
    await search(page).fill(MEDICINE);
    await tapProduct(page, MEDICINE);
    await openCart(page);
    await page.getByTestId("complete-sale").click();
    await expect(page.locator("#print-receipt")).toBeVisible();
  };
  await sellOne();
  await page.goto("/sales");
  await page.getByTestId("sale-row").first().click();
  await expect(page).toHaveURL(/\/sales\/view\?id=/);
  const saleUrl = page.url();
  await page.getByTestId("exchange-items").click();
  await page.getByTestId("return-lines").getByLabel("ফেরতের পরিমাণ").fill("1");
  await page.getByTestId("confirm-return").click();
  await expect(page).toHaveURL(/\/pos/);
  await search(page).fill(MEDICINE);
  await tapProduct(page, MEDICINE);
  await openCart(page);

  // The server saves the return, and the connection drops before the answer arrives.
  const route = "**/api/commands";
  let lost = 0;
  await page.route(route, async (r) => {
    if (!(r.request().postData() ?? "").includes("saleReturn.create"))
      return r.continue();
    lost += 1;
    const answer = await r.fetch();
    expect(answer.ok()).toBe(true);
    await r.abort("connectionreset");
  });
  await page.getByTestId("complete-sale").click();
  await expect.poll(() => lost).toBeGreaterThan(0);
  await expect(page.getByTestId("complete-sale")).toBeEnabled();
  await page.unroute(route);

  // Taking the exchange off says the goods may be back already, and cancels that return.
  await page.getByTestId("exchange-cancel").click();
  const ask = page.getByRole("alertdialog");
  await expect(ask).toBeVisible();
  await ask.getByRole("button", { name: "বদল বাতিল" }).click();
  await expect(page.getByTestId("exchange-strip")).toHaveCount(0);
  await expectStock(page, productId, "9 পাতা");
  await page.goto(saleUrl);
  await expect(page.getByTestId("sale-return-list")).toContainText("বাতিল");
});
