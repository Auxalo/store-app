import { expect, type Page, test } from "@playwright/test";
import {
  closeCart,
  indicator,
  openCart,
  search,
  signIn,
  signUp,
  tapProduct,
} from "./helpers";
import { deviceOptions, E2E_MODE } from "./mode";

test.afterEach(async ({ page }) => {
  await page.goto("about:blank").catch(() => undefined);
});

/** ASCII digits → Bangla digits (the app shows Bangla digits in Bangla). */
const bn = (text: string) =>
  text.replace(/\d/g, (d) => "০১২৩৪৫৬৭৮৯"[Number(d)]);

/** The owner makes this shop a pharmacy (Customize → shop type). */
async function becomePharmacy(page: Page) {
  await page.goto("/customize/business-type");
  const choice = page.getByTestId("business-type-pharmacy");
  await expect(choice).toBeEnabled();
  await choice.click();
  // (First the device saves the pharmacy screens.)
  await expect(choice).toHaveAttribute("aria-pressed", "true", {
    timeout: 60_000,
  });
  await expect(page.getByTestId("pharmacy-policy")).toBeVisible();
}

/**
 * A medicine counted in tablets, with a strip and (optionally) a box, its printed MRP and what the
 * MRP is printed for. It keeps batches (the pharmacy default). Returns its product id.
 */
async function addMedicine(
  page: Page,
  m: {
    name: string;
    strip: string;
    /** Strips in a box. */
    box?: string;
    mrp: string;
    mrpFor: "১ পাতা" | "১ বক্স";
    /** Purchase price of one tablet. */
    cost: string;
  },
): Promise<string> {
  await page.goto("/products/new");
  await page.getByLabel("পণ্যের নাম").fill(m.name);
  await expect(page.getByTestId("pack-builder")).toBeVisible();
  await page.getByTestId("f-stripSize").fill(m.strip);
  if (m.box) await page.getByTestId("f-boxSize").fill(m.box);
  await page.getByTestId("f-mrp").fill(m.mrp);
  await page.getByTestId("mrp-for").click();
  await page.getByRole("option", { name: m.mrpFor, exact: true }).click();
  await page.locator("#f-purchasePrice").fill(m.cost);
  // A pharmacy's new medicine keeps batches unless told otherwise.
  await expect(page.getByTestId("track-batch")).toHaveAttribute(
    "aria-checked",
    "true",
  );
  await page.getByRole("button", { name: "সংরক্ষণ" }).click();
  await expect(page).toHaveURL(/\/products$/);
  await page.getByTestId("product-row").filter({ hasText: m.name }).click();
  await expect(page).toHaveURL(/\/products\/view\?id=/);
  return new URL(page.url()).searchParams.get("id") as string;
}

async function addSupplier(page: Page, name: string) {
  await page.goto("/suppliers");
  await page.getByRole("button", { name: "সরবরাহকারী যোগ করুন" }).click();
  await page.getByLabel("নাম", { exact: true }).fill(name);
  await page.getByRole("button", { name: "সংরক্ষণ" }).click();
  await expect(
    page.getByTestId("party-row").filter({ hasText: name }),
  ).toBeVisible();
}

/** A purchase line of the pharmacy grid, filled in the order the invoice reads. */
async function fillGridRow(
  page: Page,
  p: {
    medicine: string;
    qty: string;
    free?: string;
    tp: string;
    discountPct?: string;
    expiry: string;
    batch: string;
  },
) {
  await page.getByTestId("purchase-search").fill(p.medicine);
  await page.getByTestId("product-results").getByRole("button").first().click();
  const row = page
    .getByTestId("purchase-line")
    .filter({ hasText: p.medicine })
    .last();
  await row.getByTestId("grid-qty").fill(p.qty);
  if (p.free) await row.getByTestId("grid-free").fill(p.free);
  await row.getByTestId("grid-tp").fill(p.tp);
  if (p.discountPct) await row.getByTestId("grid-discount").fill(p.discountPct);
  await row.getByTestId("grid-expiry").fill(p.expiry);
  await row.getByTestId("grid-batch").fill(p.batch);
  return row;
}

/** The cart line sold in this unit (its chip is the pressed one). */
const lineIn = (page: Page, unit: "box" | "strip" | "tab") =>
  page
    .getByTestId("cart-panel")
    .getByTestId("cart-line")
    .filter({
      has: page.locator(
        `[data-testid="unit-chip-${unit}"][aria-pressed="true"]`,
      ),
    });

test("pharmacy: buy 10+1 boxes in a batch, sell a box, a strip and 7 tablets offline, and a second device agrees", async ({
  page,
  context,
  browser,
}, testInfo) => {
  test.skip(
    E2E_MODE === "online",
    "this is about the offline queue, which online mode does not use",
  );
  test.setTimeout(240_000);
  const username = `rx${Date.now()}${testInfo.project.name}`;
  await signUp(page, username, "রহিম ফার্মেসি");
  await becomePharmacy(page);

  // Product B: counted in tablets, 1 strip = 10, 1 box = 3 strips (30), MRP ৳455 for a box.
  const productId = await addMedicine(page, {
    name: "প্রোডাক্ট বি",
    strip: "10",
    box: "3",
    mrp: "455",
    mrpFor: "১ বক্স",
    cost: "12.75",
  });
  await addSupplier(page, "রেনেটা ডিপো");

  // Buy 10 boxes + 1 free at TP ৳382.50 a box, 2% off the line, batch BX2307A, expiry 07/27,
  // nothing paid: the supplier is owed ৳3,748.50.
  await page.goto("/purchases/new");
  await expect(page.getByTestId("pharmacy-grid")).toBeVisible();
  await page.getByTestId("supplier-button").click();
  await page.getByRole("button", { name: "রেনেটা ডিপো" }).click();
  const row = await fillGridRow(page, {
    medicine: "প্রোডাক্ট বি",
    qty: "10",
    free: "1",
    tp: "382.50",
    discountPct: "2",
    expiry: "07/27",
    batch: "BX2307A",
  });
  // The box is the unit the invoice counts in; the MRP comes from the product.
  await expect(
    row.getByTestId("grid-level").filter({ hasText: "বক্স" }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(row.getByTestId("grid-mrp")).toHaveValue(/^455(\.00)?$/);
  await page.getByTestId("purchase-paid").fill("0");
  await expect(page.getByTestId("purchase-total")).toHaveText(bn("৳3,748.50"));
  await expect(page.getByTestId("purchase-due")).toHaveText(bn("৳3,748.50"));
  await page.getByTestId("save-purchase").click();
  await expect(page).toHaveURL(/\/purchases\/view\?id=/);

  await page.goto("/suppliers");
  await expect(
    page.getByTestId("party-row").filter({ hasText: "রেনেটা ডিপো" }),
  ).toContainText(bn("আমরা দেব ৳3,748.50"));

  // 330 tablets came in, all in one batch.
  await page.goto(`/products/view?id=${productId}`);
  await expect(page.getByTestId("pack-stock")).toHaveText(bn("11 বক্স"));
  await expect(page.getByTestId("batch-row")).toHaveCount(1);
  await expect(page.getByTestId("batch-row")).toContainText("BX2307A");
  await expect(indicator(page, "synced")).toBeVisible({ timeout: 30_000 });

  // The shop loses internet and sells 1 box, 1 strip and 7 tablets.
  await context.setOffline(true);
  await page.goto("/pos");
  await expect(page.getByTestId("pos")).toBeVisible();
  await search(page).fill("প্রোডাক্ট");
  await tapProduct(page, "প্রোডাক্ট বি");
  await openCart(page);
  // A new line starts in strips; this one becomes the box.
  await lineIn(page, "strip").getByTestId("unit-chip-box").click();
  await expect(lineIn(page, "box")).toHaveCount(1);
  // The second line: 7 tablets.
  await closeCart(page);
  await tapProduct(page, "প্রোডাক্ট বি");
  await openCart(page);
  await expect(lineIn(page, "strip")).toHaveCount(1);
  await lineIn(page, "strip").getByTestId("unit-chip-tab").click();
  await lineIn(page, "tab").getByLabel("পরিমাণ").fill("7");
  // The third: one strip.
  await closeCart(page);
  await tapProduct(page, "প্রোডাক্ট বি");
  await openCart(page);
  const cart = page.getByTestId("cart-panel");
  await expect(cart.getByTestId("cart-line")).toHaveCount(3);

  await expect(lineIn(page, "box")).toContainText(bn("৳455"));
  await expect(lineIn(page, "strip")).toContainText(bn("৳151.66"));
  await expect(lineIn(page, "tab")).toContainText(bn("৳106.12"));
  // Every line is sold from batch BX2307A (expiry 07/27).
  for (const unit of ["box", "strip", "tab"] as const)
    await expect(lineIn(page, unit).getByTestId("batch-tag")).toContainText(
      "BX2307A",
    );
  // 455 + 151.66 + 106.12 = 712.78, rounded down to the whole taka (never above MRP).
  await expect(cart.getByTestId("cart-total")).toHaveText(bn("৳712"));

  await cart.getByTestId("complete-sale").click();
  const receipt = page.locator("#print-receipt");
  await expect(receipt).toBeVisible();
  await expect(receipt).toContainText("প্রোডাক্ট বি");
  // Each line names its batch and expiry (batch digits are never localised).
  await expect(receipt).toContainText("BX2307A");
  await expect(receipt).toContainText(bn("07/27"));
  await page.getByRole("button", { name: "নতুন বিক্রি" }).click();

  // 330 − 30 − 10 − 7 = 283 tablets: 9 boxes, 1 strip, 3 tablets.
  await page.goto(`/products/view?id=${productId}`);
  await expect(page.getByTestId("pack-stock")).toHaveText(
    bn("9 বক্স 1 পাতা 3 ট্যাব"),
  );
  await expect(page.getByTestId("batch-row")).toContainText(
    bn("9 বক্স 1 পাতা 3 ট্যাব"),
  );

  // Internet returns; the sale goes up and a second device sees the same stock.
  await context.setOffline(false);
  await expect(indicator(page, "synced")).toBeVisible({ timeout: 30_000 });

  const second = await browser.newContext(
    deviceOptions(testInfo.project.use.baseURL),
  );
  const pageB = await second.newPage();
  await signIn(pageB, username);
  await pageB.goto(`/products/view?id=${productId}`);
  await expect(pageB.getByTestId("pack-stock")).toHaveText(
    bn("9 বক্স 1 পাতা 3 ট্যাব"),
    { timeout: 20_000 },
  );
  await expect(pageB.getByTestId("batch-row")).toHaveCount(1);
  await expect(pageB.getByTestId("batch-row")).toContainText("BX2307A");
  await expect(pageB.getByTestId("batch-row")).toContainText(
    bn("9 বক্স 1 পাতা 3 ট্যাব"),
  );
  await pageB.goto("/sales");
  await expect(pageB.getByTestId("sale-row")).toHaveCount(1, {
    timeout: 20_000,
  });
  await expect(pageB.getByTestId("sale-row")).toContainText(bn("৳712"));
  await second.close();
});

/** Today's date in Dhaka (the shop's time zone), as [year, month]. */
function dhakaYearMonth(now = Date.now()): [number, number] {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Dhaka",
    year: "numeric",
    month: "2-digit",
  }).formatToParts(new Date(now));
  const get = (type: string) =>
    Number(parts.find((p) => p.type === type)?.value);
  return [get("year"), get("month")];
}

test("pharmacy: a medicine whose only stock has expired cannot be sold at the counter", async ({
  page,
  context,
}, testInfo) => {
  test.skip(
    E2E_MODE === "online",
    "the expired check here runs on the device, offline",
  );
  test.setTimeout(180_000);
  await signUp(
    page,
    `rxexp${Date.now()}${testInfo.project.name}`,
    "করিম ফার্মেসি",
  );
  await becomePharmacy(page);
  await addMedicine(page, {
    name: "পুরনো সিরাপ",
    strip: "10",
    mrp: "50",
    mrpFor: "১ পাতা",
    cost: "4",
  });

  // Bought with this month's expiry (short, but still in date today).
  const [year, month] = dhakaYearMonth();
  const expiry = `${String(month).padStart(2, "0")}/${String(year % 100).padStart(2, "0")}`;
  await page.goto("/purchases/new");
  await expect(page.getByTestId("pharmacy-grid")).toBeVisible();
  await fillGridRow(page, {
    medicine: "পুরনো সিরাপ",
    qty: "2",
    tp: "40",
    expiry,
    batch: "OLD1",
  });
  await page.getByTestId("save-purchase").click();
  await expect(page).toHaveURL(/\/purchases\/view\?id=/);
  await expect(indicator(page, "synced")).toBeVisible({ timeout: 30_000 });

  // A few days into next month (in Dhaka), with no internet: the batch has expired.
  await context.setOffline(true);
  const next =
    month === 12 ? Date.UTC(year + 1, 0, 3) : Date.UTC(year, month, 3);
  await page.clock.setFixedTime(new Date(next + 6 * 3600_000));
  await page.goto("/pos");
  await expect(page.getByTestId("pos")).toBeVisible();
  await search(page).fill("সিরাপ");
  await tapProduct(page, "পুরনো সিরাপ");
  await openCart(page);
  const line = page.getByTestId("cart-line").filter({ hasText: "পুরনো সিরাপ" });
  await expect(line.getByTestId("line-blocked")).toContainText(
    "বিক্রি করা যাবে না",
  );
  await expect(page.getByTestId("complete-sale")).toBeDisabled();
  // The search result says none of it can be sold.
  await expect(
    page.getByTestId("picker-row").filter({ hasText: "পুরনো সিরাপ" }),
  ).toContainText("বিক্রি করা যাবে না");

  // The batch picker lists it, but it cannot be chosen.
  await line.getByTestId("choose-batch").click();
  const option = page.getByTestId("batch-option").filter({ hasText: "OLD1" });
  await expect(option).toBeDisabled();
  await expect(option).toContainText("মেয়াদ শেষ");
});
