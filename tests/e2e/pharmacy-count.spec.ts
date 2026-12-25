import { expect, type Page, test } from "@playwright/test";
import {
  indicator,
  openCart,
  search,
  signIn,
  signUp,
  tapProduct,
} from "./helpers";
import { deviceOptions, E2E_MODE } from "./mode";
import {
  addMedicine,
  addSupplier,
  becomePharmacy,
  bn,
  buyOnCredit,
  buyStock,
  expectBatches,
  expiryIn,
} from "./pharmacy-helpers";

/**
 * The full batch-wise stock count (plan §9.5): counting one medicine's batches while another counter
 * sells from one of them keeps both effects. And an exchange (§8.7) where the shop gives money back:
 * the counter and the drawer show the one difference, once.
 */

test.afterEach(async ({ page }) => {
  await page.goto("about:blank").catch(() => undefined);
});

const COUNTED = "সেফটি ট্যাব";
const OTHER = "নাপা ট্যাব";

/** A strip of `name` sold at the counter, paid in cash. */
async function sellStrip(page: Page, name: string) {
  await page.goto("/pos");
  await expect(page.getByTestId("pos")).toBeVisible();
  await search(page).fill(name);
  await tapProduct(page, name);
  await openCart(page);
  await page.getByTestId("complete-sale").click();
  await expect(page.locator("#print-receipt")).toBeVisible();
}

async function sent(page: Page) {
  if (E2E_MODE === "offline")
    await expect(indicator(page, "synced")).toBeVisible({ timeout: 30_000 });
}

test("pharmacy count: one medicine's batches are counted while a second device sells from one; both effects are kept", async ({
  page,
  browser,
}, testInfo) => {
  test.setTimeout(300_000);
  const owner = `rxcount${Date.now()}${testInfo.project.name}`;
  await signUp(page, owner, "সেবা ফার্মেসি");
  await becomePharmacy(page);
  const productId = await addMedicine(page, {
    name: COUNTED,
    strip: "10",
    mrp: "100",
    cost: "7",
  });
  const otherId = await addMedicine(page, {
    name: OTHER,
    strip: "10",
    mrp: "20",
    cost: "1.5",
  });
  await addSupplier(page, "স্কয়ার ডিপো");
  await buyOnCredit(page, "স্কয়ার ডিপো", [
    {
      medicine: COUNTED,
      level: "পাতা",
      qty: "10",
      tp: "70",
      expiry: expiryIn(6),
      batch: "CTFIRST",
    },
    {
      medicine: COUNTED,
      level: "পাতা",
      qty: "5",
      tp: "70",
      expiry: expiryIn(18),
      batch: "CTLAST",
    },
    {
      medicine: OTHER,
      level: "পাতা",
      qty: "4",
      tp: "15",
      expiry: expiryIn(18),
      batch: "OTHER1",
    },
  ]);
  await sent(page);

  // A second counter, with the same shop.
  const second = await browser.newContext(
    deviceOptions(testInfo.project.use.baseURL),
  );
  const pageB = await second.newPage();
  await signIn(pageB, owner);
  await expectBatches(pageB, productId, {
    CTFIRST: "10 পাতা",
    CTLAST: "5 পাতা",
  });

  // --- The count starts: 9 strips and 5 tablets of the first batch on the shelf, 6 strips of the
  // second. Nobody counts the other medicine.
  await page.goto("/inventory/count");
  await sent(page);
  await page.getByTestId("count-kind-all").click();
  await page.getByTestId("count-start").click();
  await expect(page.getByTestId("count-product")).toHaveCount(2);
  await page.getByTestId("count-search").fill(COUNTED);
  await expect(page.getByTestId("count-product")).toHaveCount(1);
  const countLine = (batchNo: string) =>
    page.getByTestId("count-line").filter({ hasText: batchNo });
  const first = countLine("CTFIRST");
  await first.locator('[data-testid="count-box"][data-base="10"]').fill("9");
  await first.locator('[data-testid="count-box"][data-base="1"]').fill("5");
  await expect(first.getByTestId("count-diff")).toContainText(bn("5 ট্যাব"));

  // --- Meanwhile the other counter sells a strip: first expiry first, so from the first batch.
  await sellStrip(pageB, COUNTED);
  await expect(pageB.locator("#print-receipt")).toContainText("CTFIRST");
  await sent(pageB);
  await expectBatches(pageB, productId, { CTFIRST: "9 পাতা" });

  // --- The rest is counted and saved. The sale is not in what was counted.
  const last = countLine("CTLAST");
  await last.locator('[data-testid="count-box"][data-base="10"]').fill("6");
  await expect(last.getByTestId("count-diff")).toContainText(bn("1 পাতা"));
  await page.getByTestId("count-save").click();
  await page.getByTestId("count-confirm").click();
  const saved = page.getByTestId("count-row");
  await expect(saved).toHaveCount(1, { timeout: 30_000 });
  // The owner is told that stock moved while it was being counted.
  await expect(saved).toContainText("গোনার মাঝে বিক্রি বা সরানো হয়েছে");

  // 100 − 5 (missing) − 10 (sold) = 85 tablets; 5 + 1 strips; the other medicine as it was.
  const after = { CTFIRST: "8 পাতা 5 ট্যাব", CTLAST: "6 পাতা" };
  await expectBatches(page, productId, after);
  await expect(page.getByTestId("pack-stock")).toHaveText(bn("14 পাতা 5 ট্যাব"));
  await expectBatches(page, otherId, { OTHER1: "4 পাতা" });
  await expectBatches(pageB, productId, after);
  await expect(pageB.getByTestId("pack-stock")).toHaveText(bn("14 পাতা 5 ট্যাব"));
  await second.close();

  // --- This counter sells a strip itself and goes straight to the next count. (Its save is only
  // sent, not downloaded again: the sheet must not hold the sale at a position before it.)
  await sellStrip(page, OTHER);
  await page.goto("/inventory/count");
  await page.getByTestId("count-kind-all").click();
  await page.getByTestId("count-start").click();
  await expect(countLine("CTFIRST").getByTestId("count-recounted")).toBeVisible(
    { timeout: 20_000 },
  );
  await expect(countLine("CTFIRST")).toContainText(bn("8 পাতা 5 ট্যাব"));
  const own = countLine("OTHER1");
  await expect(own.getByTestId("count-recounted")).toHaveCount(0);
  await expect(own).toContainText(bn("3 পাতা"));
  // Exactly what is there: the strip is not taken out a second time.
  await own.locator('[data-testid="count-box"][data-base="10"]').fill("3");
  await page.getByTestId("count-save").click();
  await page.getByTestId("count-confirm").click();
  await expect(page.getByTestId("count-row")).toHaveCount(2, {
    timeout: 30_000,
  });
  await sent(page);
  await expectBatches(page, otherId, { OTHER1: "3 পাতা" });
  await expect(page.getByTestId("pack-stock")).toHaveText(bn("3 পাতা"));
});

test("pharmacy exchange: dearer goods back for cheaper ones, the shop gives the one difference and the drawer moves by it", async ({
  page,
}, testInfo) => {
  test.setTimeout(240_000);
  await signUp(
    page,
    `rxexch${Date.now()}${testInfo.project.name}`,
    "সেবা ফার্মেসি",
  );
  await becomePharmacy(page);
  const dearId = await addMedicine(page, {
    name: COUNTED,
    strip: "10",
    mrp: "100",
    cost: "7",
  });
  const cheapId = await addMedicine(page, {
    name: OTHER,
    strip: "10",
    mrp: "20",
    cost: "1.5",
  });
  await buyStock(page, [
    { medicine: COUNTED, qty: "5", tp: "70", batch: "EXDEAR" },
    { medicine: OTHER, qty: "5", tp: "15", batch: "EXCHEAP" },
  ]);
  await sellStrip(page, COUNTED);
  // (The stock was paid in cash, so the drawer is opened with more than it cost: 1000 − 425 + 100.)
  await page.goto("/dashboard");
  const drawer = page.getByTestId("cash-drawer");
  await drawer.getByTestId("drawer-amount").fill("1000");
  await drawer.getByTestId("drawer-save").click();
  await expect(drawer.getByTestId("drawer-expected")).toHaveText(bn("৳675"));

  // --- The ৳100 strip comes back; two strips at ৳20 go: the shop gives ৳60.
  await page.goto("/sales");
  await page.getByTestId("sale-row").first().click();
  await expect(page).toHaveURL(/\/sales\/view\?id=/);
  const soldUrl = page.url();
  await page.getByTestId("exchange-items").click();
  await page.getByTestId("return-lines").getByLabel("ফেরতের পরিমাণ").fill("1");
  await page.getByTestId("confirm-return").click();
  await expect(page).toHaveURL(/\/pos/);
  await search(page).fill(OTHER);
  await tapProduct(page, OTHER);
  await openCart(page);
  const cart = page.getByTestId("cart-panel");
  await cart.getByTestId("cart-line").getByLabel("পরিমাণ").fill("2");
  await expect(cart.getByTestId("cart-total")).toHaveText(bn("৳40"));
  await expect(cart.getByTestId("exchange-refund")).toHaveText(bn("−৳100"));
  const net = cart.getByTestId("exchange-net");
  await expect(net).toHaveCount(1);
  await expect(net).toHaveText(bn("৳60"));
  await expect(cart.getByText("ফেরত দিন", { exact: true })).toHaveCount(1);
  await page.getByTestId("complete-sale").click();
  const receipt = page.locator("#print-receipt");
  await expect(receipt).toBeVisible();
  // The receipt gives the ৳60 once, too.
  const footer = receipt.getByTestId("receipt-pharmacy-footer");
  await expect(footer).toContainText(bn("৳60"));
  expect((await receipt.innerText()).split(bn("৳60")).length - 1).toBe(1);

  // --- The drawer is ৳60 lighter, the goods are where they belong, and each sale names the other.
  await page.goto("/dashboard");
  await expect(drawer.getByTestId("drawer-expected")).toHaveText(bn("৳615"));
  await sent(page);
  const answer = await page.request.get("/api/reports/cash");
  expect(answer.ok()).toBe(true);
  const { cash } = (await answer.json()) as { cash: { expected: number } };
  expect(cash.expected).toBe(61_500);
  await expectBatches(page, dearId, { EXDEAR: "5 পাতা" });
  await expectBatches(page, cheapId, { EXCHEAP: "3 পাতা" });
  await page.goto(soldUrl);
  await page.getByTestId("exchange-links").getByRole("link").click();
  await expect(page).not.toHaveURL(soldUrl);
  await expect(page.getByTestId("exchange-links")).toContainText(
    "-এর মাল বদলে দেওয়া",
  );
});
