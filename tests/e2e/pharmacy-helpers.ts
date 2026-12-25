import { execFileSync } from "node:child_process";
import { expect, type Page } from "@playwright/test";
import { openCart, search } from "./helpers";

/**
 * Shared steps for the Phase 2 pharmacy specs (pharmacy-rx, pharmacy-discounts). The earlier
 * pharmacy specs keep their own copies; these are the same steps.
 */

const dbPort = Number(process.env.DEV_DB_PORT ?? 27018);

/** Builds the fixture catalog into the tests' own database (the one playwright.config.ts uses). */
export function loadFixtureCatalog() {
  execFileSync(
    process.execPath,
    ["scripts/catalog-build.mjs", "--from", "scripts/catalog/fixtures"],
    {
      stdio: "pipe",
      timeout: 180_000,
      env: {
        ...process.env,
        MONGODB_URI:
          process.env.E2E_MONGODB_URI ??
          `mongodb://127.0.0.1:${dbPort}/?replicaSet=rs0`,
        MONGODB_DB: process.env.E2E_MONGODB_DB ?? "store_app_e2e",
      },
    },
  );
}

/** ASCII digits → Bangla digits (the app shows Bangla digits in Bangla). */
export const bn = (text: string) =>
  text.replace(/\d/g, (d) => "০১২৩৪৫৬৭৮৯"[Number(d)]);

/** The owner makes this shop a pharmacy (Customize → shop type). */
export async function becomePharmacy(page: Page) {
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

/** Waits until this device has the server's catalog. */
export async function catalogDownloaded(page: Page) {
  const res = await page.request.get("/api/catalog/manifest");
  expect(res.ok()).toBe(true);
  const { version } = (await res.json()) as { version: number };
  await page.goto("/pharmacy/catalog");
  const status = page.getByTestId("catalog-status");
  await expect(status).toHaveAttribute("data-status", "ready", {
    timeout: 60_000,
  });
  await expect(status).toContainText(bn(String(version)));
}

export type RxClassLabel =
  | "ওটিসি"
  | "প্রেসক্রিপশন"
  | "অ্যান্টিবায়োটিক"
  | "সাইকোট্রপিক"
  | "নারকোটিক";

/**
 * A custom medicine counted in tablets with a strip of `strip`, its MRP for one strip and the
 * purchase price of one tablet. Optionally a stricter class (the store's own override) or "never
 * discounted". Returns its product id.
 */
export async function addMedicine(
  page: Page,
  m: {
    name: string;
    strip: string;
    mrp: string;
    cost: string;
    rx?: RxClassLabel;
    noDiscount?: boolean;
  },
): Promise<string> {
  await page.goto("/products/new");
  await page.getByLabel("পণ্যের নাম").fill(m.name);
  await expect(page.getByTestId("pack-builder")).toBeVisible();
  await page.getByTestId("f-stripSize").fill(m.strip);
  await page.getByTestId("f-mrp").fill(m.mrp);
  await page.getByTestId("mrp-for").click();
  await page.getByRole("option", { name: "১ পাতা", exact: true }).click();
  await page.locator("#f-purchasePrice").fill(m.cost);
  await expect(page.getByTestId("track-batch")).toHaveAttribute(
    "aria-checked",
    "true",
  );
  if (m.noDiscount) {
    await page.getByTestId("no-discount").click();
    await expect(page.getByTestId("no-discount")).toHaveAttribute(
      "aria-checked",
      "true",
    );
  }
  if (m.rx) {
    await page.getByTestId("medicine-rx").click();
    await page.getByRole("option", { name: m.rx, exact: true }).click();
    await expect(page.getByTestId("medicine-rx")).toContainText(m.rx);
  }
  await page.getByRole("button", { name: "সংরক্ষণ" }).click();
  await expect(page).toHaveURL(/\/products$/);
  await page.getByTestId("product-row").filter({ hasText: m.name }).click();
  await expect(page).toHaveURL(/\/products\/view\?id=/);
  return new URL(page.url()).searchParams.get("id") as string;
}

/** "MM/YY" a year from now (a safe expiry for stock bought in a test). */
export function expiryNextYear(): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Dhaka",
    year: "numeric",
    month: "2-digit",
  }).formatToParts(new Date());
  const year = Number(parts.find((p) => p.type === "year")?.value) + 1;
  const month = parts.find((p) => p.type === "month")?.value as string;
  return `${month}/${String(year % 100).padStart(2, "0")}`;
}

/** Buys stock on the pharmacy purchase grid: one row per medicine (qty in the grid's unit). */
export async function buyStock(
  page: Page,
  rows: Array<{ medicine: string; qty: string; tp: string; batch: string }>,
) {
  await page.goto("/purchases/new");
  await expect(page.getByTestId("pharmacy-grid")).toBeVisible();
  for (const p of rows) {
    await page.getByTestId("purchase-search").fill(p.medicine);
    // The results follow the search: wait for this medicine's (not the last search's).
    await page
      .getByTestId("product-results")
      .getByRole("button")
      .filter({ hasText: p.medicine })
      .first()
      .click();
    const row = page
      .getByTestId("purchase-line")
      .filter({ hasText: p.medicine })
      .last();
    await row.getByTestId("grid-qty").fill(p.qty);
    await row.getByTestId("grid-tp").fill(p.tp);
    await row.getByTestId("grid-expiry").fill(expiryNextYear());
    await row.getByTestId("grid-batch").fill(p.batch);
  }
  await page.getByTestId("save-purchase").click();
  await expect(page).toHaveURL(/\/purchases\/view\?id=/);
}

export async function tapPin(page: Page, pin: string) {
  for (const digit of pin) await page.getByTestId(`pin-${digit}`).click();
  await page.getByTestId("pin-submit").click();
}

export async function switchUser(page: Page) {
  await page.getByRole("button", { name: "অ্যাকাউন্ট" }).click();
  await page.getByTestId("switch-user").click();
  await expect(page.getByTestId("lock-screen")).toBeVisible();
}

/** Unlocks the counter as `name` with their PIN. */
export async function unlockAs(page: Page, name: string, pin: string) {
  await expect(page.getByTestId("lock-screen")).toBeVisible();
  await page.getByTestId("lock-user").filter({ hasText: name }).click();
  await tapPin(page, pin);
  await expect(page.getByTestId("lock-screen")).toHaveCount(0, {
    timeout: 20_000,
  });
}

/**
 * The owner sets their own PIN on the staff screen they are on (no reload: once anyone at the
 * counter has a PIN, loading an owner's page asks who is working).
 */
export async function setOwnerPin(page: Page, pin: string) {
  await expect(page).toHaveURL(/\/settings\/staff$/);
  await page
    .getByTestId("staff-row")
    .filter({ hasText: "মালিক" })
    .getByTestId("staff-pin")
    .click();
  await page.getByTestId("pin-input").fill(pin);
  await page.getByTestId("pin-confirm").fill(pin);
  await page.getByTestId("save-pin").click();
  await expect(page.getByTestId("pin-input")).toHaveCount(0);
}

/** The bill's "% ছাড়" button: the same share on every line that may take one. */
export async function billPercent(page: Page, percent: string) {
  const cart = page.getByTestId("cart-panel");
  await cart.getByTestId("bill-percent").click();
  await page.getByTestId("bill-percent-value").fill(percent);
  await page.getByTestId("bill-percent-apply").click();
  await expect(page.getByTestId("bill-percent-value")).toHaveCount(0);
}

// ---------------------------------------------------------------------------------------------
// Phase 3 (ordering): catalog medicines with a company, suppliers with their purchasing terms.

/**
 * A catalog medicine added to the shop from the counter ("add to shop"): `box` strips of `strip`
 * tablets, `mrp` for one strip. The sheet puts it in the cart; the cart is emptied again. Returns
 * the shop product's name (the catalog's, as the sheet writes it).
 */
export async function addFromCatalog(
  page: Page,
  m: { query: string; hit: RegExp; box: string; strip: string; mrp: string },
): Promise<string> {
  await page.goto("/pos");
  await expect(page.getByTestId("pos")).toBeVisible();
  await search(page).fill(m.query);
  const hit = page
    .getByTestId("catalog-hit")
    .filter({ hasText: m.hit })
    .first();
  await expect(hit).toBeVisible();
  await hit.click();
  const sheet = page.getByTestId("add-to-shop");
  await expect(sheet).toBeVisible();
  const name = (await sheet.getByTestId("add-name").inputValue()).trim();
  await sheet.getByTestId("add-box").fill(m.box);
  await sheet.getByTestId("add-strip").fill(m.strip);
  await sheet.getByTestId("add-mrp").fill(m.mrp);
  await sheet.getByTestId("add-save").click();
  await expect(sheet).toHaveCount(0);
  await openCart(page);
  const cart = page.getByTestId("cart-panel");
  await expect(cart.getByTestId("cart-line")).toHaveCount(1);
  await cart.getByRole("button", { name: "মুছুন" }).click();
  await expect(cart.getByTestId("cart-line")).toHaveCount(0);
  await search(page).fill("");
  return name;
}

/** The shop product's id, from the products list. */
export async function productIdOf(page: Page, name: string): Promise<string> {
  await page.goto("/products");
  await page.getByTestId("product-row").filter({ hasText: name }).click();
  await expect(page).toHaveURL(/\/products\/view\?id=/);
  return new URL(page.url()).searchParams.get("id") as string;
}

export async function addSupplier(page: Page, name: string) {
  await page.goto("/suppliers");
  await page.getByRole("button", { name: "সরবরাহকারী যোগ করুন" }).click();
  await page.getByLabel("নাম", { exact: true }).fill(name);
  await page.getByRole("button", { name: "সংরক্ষণ" }).click();
  await expect(
    page.getByTestId("party-row").filter({ hasText: name }),
  ).toBeVisible();
}

/** Opens a supplier's page from the suppliers list. */
export async function openSupplier(page: Page, name: string) {
  await page.goto("/suppliers");
  await page
    .getByTestId("party-row")
    .filter({ hasText: name })
    .getByRole("link")
    .click();
  await expect(page).toHaveURL(/\/suppliers\/view\?id=/);
}

/**
 * A pharmacy supplier's purchasing terms (supplier page → "ক্রয়"): how their invoices print the TP,
 * its VAT or commission %, and the catalog companies they bring.
 */
export async function setSupplierTerms(
  page: Page,
  name: string,
  terms: {
    mode: "ছাপানো TP" | "TP + ভ্যাট %" | "MRP থেকে কমিশন % বাদ";
    vat?: string;
    commission?: string;
    /** Catalog companies, by a word of their name ("Square"). */
    companies: string[];
  },
) {
  await openSupplier(page, name);
  const card = page.getByTestId("supplier-terms");
  await expect(card).toBeVisible();
  await card.getByTestId("supplier-tp-mode").click();
  await page.getByRole("option", { name: terms.mode, exact: true }).click();
  if (terms.vat) await card.getByTestId("supplier-vat").fill(terms.vat);
  if (terms.commission)
    await card.getByTestId("supplier-commission").fill(terms.commission);
  const companies = card.getByTestId("supplier-companies");
  for (const word of terms.companies) {
    const company = new RegExp(word, "i");
    await card.getByTestId("supplier-company-search").fill(word);
    await companies
      .getByRole("button")
      .filter({ hasText: company })
      .first()
      .click();
    await expect(
      companies.getByTestId("supplier-company").filter({ hasText: company }),
    ).toBeVisible();
  }
  await card.getByTestId("supplier-terms-save").click();
  // Saved: the card starts again from the supplier as stored (nothing left to save).
  await expect(card.getByTestId("supplier-terms-save")).toBeDisabled();
  await expect(card.getByTestId("supplier-tp-mode")).toContainText(terms.mode);
}

// ---------------------------------------------------------------------------------------------
// Phase 4 (company returns, stock count, exchange).

/** "MM/YY" so many months from now in Dhaka: 0 expires at the end of this month. */
export function expiryIn(months: number): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Dhaka",
    year: "numeric",
    month: "2-digit",
  }).formatToParts(new Date());
  const get = (type: string) =>
    Number(parts.find((p) => p.type === type)?.value);
  const at = get("year") * 12 + get("month") - 1 + months;
  return `${String((at % 12) + 1).padStart(2, "0")}/${String(Math.floor(at / 12) % 100).padStart(2, "0")}`;
}

/** One invoice from a supplier with nothing paid; quantities and TP in the level named. */
export async function buyOnCredit(
  page: Page,
  supplier: string,
  rows: Array<{
    medicine: string;
    level: "বক্স" | "পাতা";
    qty: string;
    tp: string;
    expiry: string;
    batch: string;
  }>,
) {
  await page.goto("/purchases/new");
  await expect(page.getByTestId("pharmacy-grid")).toBeVisible();
  await page.getByTestId("supplier-button").click();
  await page.getByRole("button", { name: supplier }).click();
  await expect(page.getByTestId("supplier-button")).toContainText(supplier);
  for (const p of rows) {
    await page.getByTestId("purchase-search").fill(p.medicine);
    await page
      .getByTestId("product-results")
      .getByRole("button")
      .filter({ hasText: p.medicine })
      .first()
      .click();
    const row = page
      .getByTestId("purchase-line")
      .filter({ hasText: p.medicine })
      .last();
    const level = row.getByTestId("grid-level").filter({ hasText: p.level });
    await level.click();
    await expect(level).toHaveAttribute("aria-pressed", "true");
    await row.getByTestId("grid-qty").fill(p.qty);
    await row.getByTestId("grid-tp").fill(p.tp);
    await row.getByTestId("grid-expiry").fill(p.expiry);
    await row.getByTestId("grid-batch").fill(p.batch);
  }
  await page.getByTestId("purchase-paid").fill("0");
  await page.getByTestId("save-purchase").click();
  await expect(page).toHaveURL(/\/purchases\/view\?id=/);
}

/** A batch's row on its product's page. */
export const batchRow = (page: Page, batchNo: string) =>
  page.getByTestId("batch-row").filter({ hasText: batchNo });

/** What a product's page says its batches hold, by batch no. */
export async function expectBatches(
  page: Page,
  productId: string,
  held: Record<string, string>,
) {
  await page.goto(`/products/view?id=${productId}`);
  for (const [batchNo, qty] of Object.entries(held))
    await expect(batchRow(page, batchNo).getByTestId("batch-qty")).toHaveText(
      bn(qty),
      { timeout: 20_000 },
    );
}
