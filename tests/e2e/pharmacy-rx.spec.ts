import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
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
  catalogDownloaded,
  loadFixtureCatalog,
  setOwnerPin,
  switchUser,
  unlockAs,
} from "./pharmacy-helpers";

/**
 * Phase 2: counter compliance. Antibiotics go into the antibiotic register with no extra taps; a
 * narcotic needs the shop's DNC licence and a full prescription, used once; the cashier's discount
 * cap asks for a manager's PIN, a customer's own discount does not; the registers print and export.
 *
 * Narcotic and psychotropic classes are empty in the catalog until reviewed (plan Q4), so the
 * narcotic here is a custom medicine the owner marks narcotic (the store's own, stricter class).
 */

test.beforeAll(() => {
  loadFixtureCatalog();
});

test.afterEach(async ({ page }) => {
  await page.goto("about:blank").catch(() => undefined);
});

/** window.print never opens a dialog; the count says how often it was asked for. */
async function stubPrint(page: Page) {
  await page.addInitScript(() => {
    (window as unknown as { __prints: number }).__prints = 0;
    window.print = () => {
      (window as unknown as { __prints: number }).__prints += 1;
    };
  });
}

const prints = (page: Page) =>
  page.evaluate(() => (window as unknown as { __prints: number }).__prints);

async function newSale(page: Page) {
  await page.getByRole("button", { name: "নতুন বিক্রি" }).click();
  await expect(page.locator("#print-receipt")).toHaveCount(0);
}

test("pharmacy Rx: an antibiotic sells with no extra taps into the antibiotic register; a narcotic needs the DNC licence and a prescription used once; registers print and export", async ({
  page,
}, testInfo) => {
  test.setTimeout(360_000);
  await stubPrint(page);
  const owner = `rxreg${Date.now()}${testInfo.project.name}`;
  await signUp(page, owner, "সেবা ফার্মেসি");
  await becomePharmacy(page);
  await catalogDownloaded(page);

  // --- An antibiotic from the catalog (Zimax, azithromycin): added to the shop and sold.
  await page.goto("/pos");
  await expect(page.getByTestId("pos")).toBeVisible();
  await search(page).fill("zimax");
  const zimax = page
    .getByTestId("catalog-hit")
    .filter({ hasText: /Zimax/ })
    .first();
  await expect(zimax).toBeVisible();
  await expect(zimax.getByTestId("rx-badge")).toContainText("অ্যান্টিবায়োটিক");
  await zimax.click();
  const sheet = page.getByTestId("add-to-shop");
  await expect(sheet).toBeVisible();
  await sheet.getByTestId("add-strip").fill("6");
  await sheet.getByTestId("add-mrp").fill("35");
  await sheet.getByTestId("add-save").click();
  await expect(sheet).toHaveCount(0);

  await openCart(page);
  const cart = page.getByTestId("cart-panel");
  await expect(cart.getByTestId("cart-line")).toContainText("Zimax");
  // Zero extra taps: Complete goes straight to the receipt (the policy only records antibiotics).
  await cart.getByTestId("complete-sale").click();
  const receipt = page.locator("#print-receipt");
  await expect(receipt).toBeVisible();
  await expect(page.getByTestId("rx-sheet")).toHaveCount(0);
  await expect(receipt).toContainText("Zimax");
  // The course note on the antibiotic line, and the signature line at the bottom (policy default).
  await expect(receipt.getByTestId("receipt-line-note")).toContainText(
    "সম্পূর্ণ কোর্স শেষ করুন",
  );
  await expect(receipt.getByTestId("receipt-pharmacy-footer")).toContainText(
    "স্বাক্ষর",
  );
  await newSale(page);

  // --- A narcotic (the store marks its own medicine narcotic), with stock bought in a batch.
  await addMedicine(page, {
    name: "ঘুমের ট্যাবলেট",
    strip: "10",
    mrp: "60",
    cost: "4",
    rx: "নারকোটিক",
  });
  await buyStock(page, [
    { medicine: "ঘুমের ট্যাবলেট", qty: "5", tp: "40", batch: "NC001" },
  ]);
  await expect(indicator(page, "synced")).toBeVisible({ timeout: 30_000 });

  await page.goto("/pos");
  await expect(page.getByTestId("pos")).toBeVisible();
  await search(page).fill("ঘুমের");
  await tapProduct(page, "ঘুমের ট্যাবলেট");
  await openCart(page);
  await cart.getByTestId("complete-sale").click();

  // No DNC licence: blocked, even with the whole prescription filled in.
  const rx = page.getByTestId("rx-sheet");
  await expect(rx).toBeVisible();
  await expect(rx.getByTestId("rx-narcotic-blocked")).toBeVisible();
  await rx.getByTestId("rx-patient-name").fill("আবদুল করিম");
  await rx.getByTestId("rx-doctor-name").fill("ডা. রফিক");
  await rx.getByTestId("rx-doctor-reg").fill("A-12345");
  // A narcotic's prescription needs its date (or its no.): one purchase per paper.
  await rx.locator("#rx-date").fill("2026-11-20");
  await expect(rx.getByTestId("rx-narcotic-blocked")).toBeVisible();
  await expect(rx.getByTestId("rx-confirm")).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(rx).toHaveCount(0);
  await expect(receipt).toHaveCount(0);

  // The owner enters the shop's DNC licence.
  await page.goto("/pharmacy/profile");
  await page.getByTestId("profile-dncLicenceNo").fill("DNC-2026-0042");
  await page.getByTestId("save-profile").click();
  await expect(page.getByTestId("save-profile")).toBeDisabled();

  // Back at the counter the cart (and the prescription typed into it) is as it was: it sells.
  await page.goto("/pos");
  await openCart(page);
  await expect(cart.getByTestId("cart-line")).toContainText("ঘুমের ট্যাবলেট");
  await cart.getByTestId("complete-sale").click();
  const sheetOrReceipt = rx.or(receipt);
  await expect(sheetOrReceipt.first()).toBeVisible();
  if (await rx.isVisible()) await rx.getByTestId("rx-confirm").click();
  await expect(receipt).toBeVisible();
  await expect(receipt).toContainText("ঘুমের ট্যাবলেট");
  // The patient's name is printed when a prescription was captured.
  await expect(receipt.getByTestId("receipt-pharmacy-footer")).toContainText(
    "আবদুল করিম",
  );
  await newSale(page);

  // The same prescription again on this device: blocked (one purchase per narcotic prescription).
  await search(page).fill("ঘুমের");
  await tapProduct(page, "ঘুমের ট্যাবলেট");
  await openCart(page);
  await cart.getByTestId("complete-sale").click();
  await expect(rx).toBeVisible();
  await rx.getByTestId("rx-patient-name").fill("আবদুল করিম");
  await rx.getByTestId("rx-doctor-name").fill("ডা. রফিক");
  await rx.getByTestId("rx-doctor-reg").fill("A-12345");
  await rx.locator("#rx-date").fill("2026-11-20");
  await expect(rx.getByTestId("rx-reused-blocked")).toBeVisible();
  await expect(rx.getByTestId("rx-confirm")).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(receipt).toHaveCount(0);
  // A new prescription (another date) is a different one: it sells.
  await cart.getByTestId("complete-sale").click();
  await expect(rx).toBeVisible();
  await rx.locator("#rx-date").fill("2026-12-01");
  await expect(rx.getByTestId("rx-reused-blocked")).toHaveCount(0);
  await rx.getByTestId("rx-confirm").click();
  await expect(receipt).toBeVisible();
  await newSale(page);
  await expect(indicator(page, "synced")).toBeVisible({ timeout: 30_000 });

  // --- The registers.
  await page.goto("/pharmacy/registers");
  // The table on the screen (a printed copy stays in the hidden print area).
  const table = page.locator("main").getByTestId("register-table");
  // Antibiotic register (the first tab): the Zimax sale.
  await expect(page.getByTestId("register-tab-antibiotic")).toHaveAttribute(
    "data-state",
    "active",
  );
  await expect(table).toContainText("Zimax", { timeout: 20_000 });
  await expect(table.locator("tbody tr")).toHaveCount(1);
  await expect(table).not.toContainText("ঘুমের ট্যাবলেট");

  // Print on A4: one print, with the register in it.
  await page.getByTestId("register-print").click();
  await expect.poll(() => prints(page)).toBe(1);

  // CSV export.
  const [file] = await Promise.all([
    page.waitForEvent("download"),
    page.getByTestId("register-csv").click(),
  ]);
  expect(file.suggestedFilename()).toMatch(/^antibiotic-register-.*\.csv$/);
  const csv = readFileSync((await file.path()) as string, "utf8");
  expect(csv).toContain("Zimax");

  // Dispensing register: every sale with a prescription (the two narcotic sales).
  await page.getByTestId("register-tab-dispensing").click();
  await expect(table).toContainText("আবদুল করিম", { timeout: 20_000 });
  await expect(table).toContainText("ঘুমের ট্যাবলেট");

  // Controlled register: the narcotic's movements (bought in, then two sales).
  await page.getByTestId("register-tab-controlled").click();
  await page.getByTestId("register-product-search").fill("ঘুমের");
  await page.getByRole("button", { name: "ঘুমের ট্যাবলেট" }).click();
  await expect(page.getByTestId("register-product")).toContainText(
    "ঘুমের ট্যাবলেট",
  );
  await expect(table.locator("tbody tr")).toHaveCount(3, { timeout: 20_000 });
  await expect(table).toContainText("NC001");

  // Purchase register: the batch bought.
  await page.getByTestId("register-tab-purchase").click();
  await expect(table).toContainText("NC001", { timeout: 20_000 });
  const [purchaseCsv] = await Promise.all([
    page.waitForEvent("download"),
    page.getByTestId("register-csv").click(),
  ]);
  expect(readFileSync((await purchaseCsv.path()) as string, "utf8")).toContain(
    "NC001",
  );
});

test("pharmacy discounts: a cashier's 12% needs a manager's PIN; a customer with their own 12% sells through the cashier without it", async ({
  page,
}, testInfo) => {
  test.skip(
    E2E_MODE === "online",
    "switching people at the counter is the same either way; run once",
  );
  test.setTimeout(300_000);
  const stamp = `${Date.now()}${testInfo.project.name}`;
  await signUp(page, `rxcap${stamp}`, "আরোগ্য ফার্মেসি");
  await becomePharmacy(page);
  await addMedicine(page, {
    name: "গ্যাস্ট্রো ক্যাপ",
    strip: "10",
    mrp: "100",
    cost: "5",
  });
  await buyStock(page, [
    { medicine: "গ্যাস্ট্রো ক্যাপ", qty: "10", tp: "50", batch: "GC01" },
  ]);

  // A regular customer the owner gives 12% of their own.
  await page.goto("/customers");
  await page.getByRole("button", { name: "ক্রেতা যোগ করুন" }).click();
  await page.getByLabel("নাম", { exact: true }).fill("নিয়মিত রহমান");
  await page.getByTestId("customer-discount-input").fill("12");
  await page.getByRole("button", { name: "সংরক্ষণ" }).click();
  await expect(
    page.getByTestId("party-row").filter({ hasText: "নিয়মিত রহমান" }),
  ).toBeVisible();

  await addCashier(page, "সুমি", `rxcapc${stamp}`, "1234");
  await setOwnerPin(page, "482913");
  await expect(indicator(page, "synced")).toBeVisible({ timeout: 30_000 });

  // The counter is handed to the cashier.
  await switchUser(page);
  await unlockAs(page, "সুমি", "1234");
  // In the app (a reload would ask who is working again).
  await page.locator('a[href="/pos"]').first().click();
  await expect(page.getByTestId("pos")).toBeVisible();
  const cart = page.getByTestId("cart-panel");
  const receipt = page.locator("#print-receipt");

  // The customer at 12%: their own discount applies by itself and is within what the cashier may.
  await search(page).fill("গ্যাস্ট্রো");
  await tapProduct(page, "গ্যাস্ট্রো ক্যাপ");
  await openCart(page);
  await cart.getByTestId("customer-button").click();
  await page.getByTestId("customer-list").getByText("নিয়মিত রহমান").click();
  await expect(cart.getByTestId("cart-total")).toHaveText("৳৮৮");
  await cart.getByTestId("complete-sale").click();
  await expect(receipt).toBeVisible();
  await expect(page.getByTestId("cap-needs-manager")).toHaveCount(0);
  await newSale(page);

  // A walk-in, and the cashier gives 12% (the cap is 10%): a manager's PIN is needed.
  await search(page).fill("গ্যাস্ট্রো");
  await tapProduct(page, "গ্যাস্ট্রো ক্যাপ");
  await openCart(page);
  await billPercent(page, "12");
  await expect(cart.getByTestId("cart-total")).toHaveText("৳৮৮");
  await cart.getByTestId("complete-sale").click();
  const ask = page.getByTestId("cap-needs-manager");
  await expect(ask).toBeVisible();
  await expect(page.getByRole("dialog").filter({ has: ask })).toContainText(
    "ম্যানেজারের পিন লাগবে",
  );
  // What was given against what the cashier may give (৳12 against ৳10 and the rounding slack).
  await expect(ask.getByTestId("cap-amounts")).toContainText("৳১২");
  await expect(receipt).toHaveCount(0);

  // The owner unlocks with their PIN; the cart is as it was and the sale goes through.
  await ask.getByTestId("manager-switch").click();
  await unlockAs(page, "মালিক", "482913");
  await openCart(page);
  await expect(cart.getByTestId("cart-total")).toHaveText("৳৮৮");
  await cart.getByTestId("complete-sale").click();
  await expect(receipt).toBeVisible();
  await newSale(page);
  await expect(indicator(page, "synced")).toBeVisible({ timeout: 30_000 });

  // Both sales were made (in the app: a reload would ask who is working again).
  await page.locator('a[href="/sales"]').first().click();
  await expect(page.getByTestId("sale-row")).toHaveCount(2, {
    timeout: 20_000,
  });
});
