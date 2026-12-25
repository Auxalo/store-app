import { expect, type Page, test } from "@playwright/test";
import { indicator, openCart, search, signUp, tapProduct } from "./helpers";
import { E2E_MODE } from "./mode";
import {
  addFromCatalog,
  addSupplier,
  batchRow,
  becomePharmacy,
  bn,
  buyOnCredit,
  catalogDownloaded,
  expectBatches,
  expiryIn,
  loadFixtureCatalog,
  openSupplier,
  productIdOf,
  setSupplierTerms,
} from "./pharmacy-helpers";

/**
 * Company returns (plan §9.3) with a manufacturer for every medicine (the fixture catalog): what is
 * about to expire goes back to the supplier who brings its company, whoever sold it to the shop, in
 * whole strips; the company then settles it by credit and cash, and by other goods; and both
 * settlements are cancelled again. The supplier's due, the cash drawer and the "money stuck" report
 * are checked at every step, on the device and on the server.
 */

// A step that cannot be done fails in seconds, not at the end of this long test.
test.use({ actionTimeout: 20_000 });

test.beforeAll(() => {
  loadFixtureCatalog();
});

test.afterEach(async ({ page }) => {
  await page.goto("about:blank").catch(() => undefined);
});

const DEPOT = "স্কয়ার ডিপো";
const WHOLESALER = "মেডিসিন হাউস";

/** Whole taka as the app writes it in Bangla: ৳১,০১৫. */
const taka = (amount: number) => bn(`৳${amount.toLocaleString("en-US")}`);

/** In offline mode the device sends what it saved first: wait for that before asking the server. */
async function sent(page: Page) {
  if (E2E_MODE === "offline")
    await expect(indicator(page, "synced")).toBeVisible({ timeout: 30_000 });
}

/** What the shop owes a supplier, on their page. */
async function expectOwed(page: Page, supplier: string, amount: string) {
  await openSupplier(page, supplier);
  await expect(page.getByTestId("party-balance-total")).toHaveText(
    new RegExp(`${bn(amount)}$`),
    { timeout: 20_000 },
  );
}

/** Money stuck in returns: the screen's total, and the server's own. null: nothing is. */
async function expectStuck(page: Page, amount: number | null) {
  await page.goto("/pharmacy/returns");
  if (amount === null)
    await expect(page.getByTestId("stuck-empty")).toBeVisible();
  else {
    await expect(page.getByTestId("stuck-sum")).toHaveText(taka(amount));
    const company = page.getByTestId("stuck-company");
    await expect(company).toHaveCount(1);
    await expect(company).toContainText("Square");
    await expect(company).toContainText(taka(amount));
  }
  await sent(page);
  const answer = await page.request.get("/api/reports/money-stuck");
  expect(answer.ok()).toBe(true);
  const report = (await answer.json()) as { total: number; rows: unknown[] };
  expect(report.total).toBe((amount ?? 0) * 100);
  expect(report.rows).toHaveLength(amount === null ? 0 : 1);
}

/** The drawer: cash from suppliers today and what should be in it, on the dashboard and the server. */
async function expectDrawer(
  page: Page,
  want: { fromSuppliers: number; expected: number },
) {
  await page.goto("/dashboard");
  const card = page.getByTestId("cash-drawer");
  await expect(card.getByTestId("drawer-expected")).toHaveText(
    taka(want.expected),
    { timeout: 20_000 },
  );
  await card.getByTestId("drawer-details-toggle").click();
  await expect(card.getByTestId("drawer-flow-supplierBack")).toContainText(
    `${want.fromSuppliers > 0 ? "+" : ""}${taka(want.fromSuppliers)}`,
  );
  await sent(page);
  const answer = await page.request.get("/api/reports/cash");
  expect(answer.ok()).toBe(true);
  const { cash } = (await answer.json()) as {
    cash: { expected: number; flow: { supplierRefunds: number } };
  };
  expect(cash.expected).toBe(want.expected * 100);
  expect(cash.flow.supplierRefunds).toBe(want.fromSuppliers * 100);
}

/** One medicine the company gave in place of the returned goods, counted in strips. */
async function replacementRow(
  page: Page,
  p: {
    medicine: string;
    strips: string;
    tp: string;
    expiry: string;
    batch: string;
  },
) {
  const box = page.getByTestId("settle-replacement");
  await box.getByTestId("replacement-search").fill(p.medicine);
  await box
    .getByTestId("product-search-hit")
    .filter({ hasText: p.medicine })
    .first()
    .click();
  const row = box
    .getByTestId("replacement-row")
    .filter({ hasText: p.medicine });
  await expect(row).toHaveCount(1);
  const strip = row.getByRole("button", { name: "পাতা", exact: true });
  await strip.click();
  await expect(strip).toHaveAttribute("aria-pressed", "true");
  await row.getByTestId("replacement-qty").fill(p.strips);
  await row.getByTestId("replacement-tp").fill(p.tp);
  await row.getByTestId("replacement-expiry").fill(p.expiry);
  await row.getByTestId("replacement-batch").fill(p.batch);
  return row;
}

/** Cancels the settlement that says `text`. */
async function voidSettlement(page: Page, text: string) {
  await page
    .getByTestId("settlement")
    .filter({ hasText: text })
    .getByTestId("void-settlement")
    .click();
  await page.getByTestId("void-settlement-confirm").click();
  await expect(page.getByTestId("void-settlement-confirm")).toHaveCount(0);
}

test("pharmacy company return: grouped by manufacturer, whole strips; credit, cash and replacement goods settle it, and cancelling them puts everything back", async ({
  page,
}, testInfo) => {
  test.setTimeout(480_000);
  await signUp(
    page,
    `rxcomp${Date.now()}${testInfo.project.name}`,
    "সেবা ফার্মেসি",
  );
  await becomePharmacy(page);
  await catalogDownloaded(page);

  // --- Seclo and Fexo are Square's, Maxpro is Renata's. A box is 10 strips of 10, MRP ৳50 a strip.
  const pack = { box: "10", strip: "10", mrp: "50" };
  const seclo = await addFromCatalog(page, {
    query: "seclo 20",
    hit: /Seclo 20/,
    ...pack,
  });
  const fexo = await addFromCatalog(page, {
    query: "fexo",
    hit: /Fexo/,
    ...pack,
  });
  const maxpro = await addFromCatalog(page, {
    query: "maxpro",
    hit: /Maxpro/,
    ...pack,
  });

  // --- The depot brings Square. The wholesaler sells anything and is mapped to no company.
  await addSupplier(page, DEPOT);
  await addSupplier(page, WHOLESALER);
  await setSupplierTerms(page, DEPOT, {
    mode: "ছাপানো TP",
    companies: ["Square"],
  });

  // --- Seclo expires this month; Fexo and Maxpro next month, both from the wholesaler.
  await buyOnCredit(page, DEPOT, [
    {
      medicine: seclo,
      level: "বক্স",
      qty: "1",
      tp: "360",
      expiry: expiryIn(0),
      batch: "SCNOW",
    },
  ]);
  await buyOnCredit(page, WHOLESALER, [
    {
      medicine: fexo,
      level: "বক্স",
      qty: "1",
      tp: "200",
      expiry: expiryIn(1),
      batch: "FXNEAR",
    },
    {
      medicine: maxpro,
      level: "বক্স",
      qty: "1",
      tp: "300",
      expiry: expiryIn(1),
      batch: "MXNEAR",
    },
  ]);
  const secloId = await productIdOf(page, seclo);
  const fexoId = await productIdOf(page, fexo);

  // --- 3 capsules of Seclo are sold, so its last strip is a cut one: ৳15 in the drawer.
  await page.goto("/pos");
  await expect(page.getByTestId("pos")).toBeVisible();
  await search(page).fill(seclo);
  await tapProduct(page, seclo);
  await openCart(page);
  const line = page.getByTestId("cart-panel").getByTestId("cart-line");
  await line.getByTestId("unit-chip-cap").click();
  await line.getByLabel("পরিমাণ").fill("3");
  await expect(page.getByTestId("cart-total")).toHaveText(bn("৳15"));
  await page.getByTestId("complete-sale").click();
  await expect(page.locator("#print-receipt")).toBeVisible();
  await page.goto("/dashboard");
  const drawer = page.getByTestId("cash-drawer");
  await drawer.getByTestId("drawer-amount").fill("1000");
  await drawer.getByTestId("drawer-save").click();
  await expect(drawer.getByTestId("drawer-opening")).toContainText(taka(1000));
  await expectDrawer(page, { fromSuppliers: 0, expected: 1015 });

  // --- The builder: Square's two batches go to the depot, though the wholesaler sold one of them.
  // Renata is mapped to nobody, so its batch goes back to who sold it.
  await page.goto("/pharmacy/returns/new");
  const groups = page.getByTestId("return-group");
  await expect(groups).toHaveCount(2);
  const square = groups.filter({ hasText: "Square" });
  await expect(square).toHaveAttribute("data-via", "company");
  await expect(square).toContainText(DEPOT);
  // 9 whole strips of Seclo (97 capsules) at ৳36, and 10 of Fexo at ৳20.
  await expect(square).toContainText(bn("৳524"));
  const renata = groups.filter({ hasText: "Renata" });
  await expect(renata).toHaveAttribute("data-via", "batch");
  await expect(renata).toContainText(WHOLESALER);

  await square.click();
  await expect(page.getByTestId("return-supplier")).toHaveText(DEPOT);
  const lines = page.getByTestId("return-draft-line");
  await expect(lines).toHaveCount(2);
  const secloLine = lines.filter({ hasText: "SCNOW" });
  await expect(secloLine.getByTestId("return-line-qty")).toHaveValue("9");
  await expect(
    lines.filter({ hasText: "FXNEAR" }).getByTestId("return-line-qty"),
  ).toHaveValue("10");
  await expect(page.getByTestId("return-value")).toHaveText(bn("৳524"));
  // More than the batch holds has to be confirmed.
  await secloLine.getByTestId("return-line-qty").fill("11");
  await expect(page.getByTestId("return-over")).toBeVisible();
  await expect(page.getByTestId("save-company-return")).toBeDisabled();
  await secloLine.getByTestId("return-line-qty").fill("9");
  await expect(page.getByTestId("return-over")).toHaveCount(0);
  await page.getByTestId("return-rep").fill("জামাল (Square)");
  await page.getByTestId("return-slip").fill("SQ-4521");
  await page.getByTestId("save-company-return").click();
  await expect(page).toHaveURL(/\/pharmacy\/returns\/view\?id=/);
  const returnUrl = page.url();
  await expect(page.getByTestId("return-status")).toHaveText("অপেক্ষায়");
  await expect(page.getByTestId("return-remaining")).toHaveText(bn("৳524"));

  // --- The goods have left; no money has moved yet.
  await expectBatches(page, secloId, { SCNOW: "7 ক্যাপসুল" });
  await page.goto(`/products/view?id=${fexoId}`);
  await expect(page.getByTestId("product-batches")).toBeVisible();
  await expect(page.getByTestId("pack-stock")).toHaveText(bn("0 ট্যাব"));
  await expectOwed(page, DEPOT, "৳360");
  await expectDrawer(page, { fromSuppliers: 0, expected: 1015 });
  await expectStuck(page, 524);

  // --- The company takes ৳200 off what the shop owes and gives ৳100 in cash.
  await page.goto(returnUrl);
  await page.getByTestId("settle-return").click();
  await page.getByTestId("settle-credited").fill("200");
  await page.getByTestId("settle-cash").fill("100");
  await expect(page.getByTestId("settle-after")).toContainText(bn("৳224"));
  await page.getByTestId("settle-save").click();
  await expect(page.getByTestId("return-remaining")).toHaveText(bn("৳224"));
  await expect(page.getByTestId("return-status")).toHaveText("অপেক্ষায়");
  // Something is settled, so the return itself cannot be cancelled.
  await expect(page.getByTestId("cancel-company-return")).toHaveCount(0);
  await expectOwed(page, DEPOT, "৳160");
  await expectDrawer(page, { fromSuppliers: 100, expected: 1115 });
  await expectStuck(page, 224);

  // --- For the other ৳224 it gives fresh goods worth ৳280 at TP: 5 strips of Seclo (৳180) and 5 of
  // Fexo (৳100). The ৳224 is shared by TP: ৳144 and ৳80.
  await page.goto(returnUrl);
  await page.getByTestId("settle-return").click();
  await page.getByTestId("settle-replace").click();
  await expect(page.getByTestId("settle-claim")).toHaveValue(/^224(\.00)?$/);
  const freshSeclo = await replacementRow(page, {
    medicine: seclo,
    strips: "5",
    tp: "36",
    expiry: expiryIn(24),
    batch: "SCNEW",
  });
  const freshFexo = await replacementRow(page, {
    medicine: fexo,
    strips: "5",
    tp: "20",
    expiry: expiryIn(24),
    batch: "FXNEW",
  });
  await expect(freshSeclo).toContainText(bn("৳144"));
  await expect(freshFexo).toContainText(bn("৳80"));
  await page.getByTestId("settle-save").click();
  await expect(page.getByTestId("return-status")).toHaveText("মিটে গেছে");
  await expect(page.getByTestId("return-remaining")).toHaveText(bn("৳0"));
  await expect(page.getByTestId("return-recovered")).toHaveText(bn("৳524"));
  await expect(page.getByTestId("settle-return")).toHaveCount(0);

  // The new batches cost what the claim was worth, not their TP: ৳144 / 50 and ৳80 / 50 a tablet.
  await expectBatches(page, secloId, { SCNOW: "7 ক্যাপসুল", SCNEW: "5 পাতা" });
  await expect(batchRow(page, "SCNEW")).toContainText(bn("৳2.88"));
  await expectBatches(page, fexoId, { FXNEW: "5 পাতা" });
  await expect(batchRow(page, "FXNEW")).toContainText(bn("৳1.60"));
  // Nothing is owed for them, no cash moved, and nothing is stuck any more.
  await expectOwed(page, DEPOT, "৳160");
  await expectDrawer(page, { fromSuppliers: 100, expected: 1115 });
  await expectStuck(page, null);

  // --- The first settlement was keyed in wrong: cancelled, the due and the cash are as they were.
  await page.goto(returnUrl);
  await voidSettlement(page, bn("৳200"));
  await expect(page.getByTestId("return-remaining")).toHaveText(bn("৳300"));
  await expect(page.getByTestId("return-status")).toHaveText("অপেক্ষায়");
  await expectOwed(page, DEPOT, "৳360");
  await expectDrawer(page, { fromSuppliers: 0, expected: 1015 });
  await expectStuck(page, 300);

  // --- So was the second: its goods leave stock again, and the whole return is open.
  await page.goto(returnUrl);
  await voidSettlement(page, bn("৳224"));
  await expect(page.getByTestId("return-remaining")).toHaveText(bn("৳524"));
  await page.goto(`/products/view?id=${fexoId}`);
  await expect(page.getByTestId("pack-stock")).toHaveText(bn("0 ট্যাব"));
  await expectBatches(page, secloId, { SCNOW: "7 ক্যাপসুল" });
  await expect(page.getByTestId("pack-stock")).toHaveText(bn("7 ক্যাপসুল"));
  await expectOwed(page, DEPOT, "৳360");
  await expectStuck(page, 524);
});
