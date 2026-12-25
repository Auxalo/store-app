import { execFileSync } from "node:child_process";
import { expect, type Page, test } from "@playwright/test";
import { addCashier, indicator, openCart, search, signUp } from "./helpers";
import { deviceOptions, E2E_MODE } from "./mode";

/**
 * Phase 1C: the medicine catalog. The test fixture (scripts/catalog/fixtures — hand-written test
 * data, not registry data) is built into the e2e database first, the way an operator runs
 * `pnpm catalog:build`; a pharmacy's devices then download it and search it at the counter.
 */

const dbPort = Number(process.env.DEV_DB_PORT ?? 27018);

/** Builds the fixture catalog into the tests' own database (the one playwright.config.ts uses). */
function loadFixtureCatalog() {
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

test.beforeAll(() => {
  // Building the same fixture again publishes nothing new: the version stays.
  loadFixtureCatalog();
});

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

/** The catalog version the server publishes now. */
async function serverCatalogVersion(page: Page): Promise<number> {
  const res = await page.request.get("/api/catalog/manifest");
  expect(res.ok()).toBe(true);
  const manifest = (await res.json()) as { version: number };
  return manifest.version;
}

/** Waits until this device has the server's catalog (the catalog page says which version). */
async function catalogDownloaded(page: Page, version: number) {
  await page.goto("/pharmacy/catalog");
  const status = page.getByTestId("catalog-status");
  await expect(status).toHaveAttribute("data-status", "ready", {
    timeout: 60_000,
  });
  await expect(status).toContainText(bn(String(version)));
  // Source attribution.
  await expect(page.getByTestId("catalog-source")).toContainText("DGDA");
}

const catalogHit = (page: Page, text: string | RegExp) =>
  page.getByTestId("catalog-hit").filter({ hasText: text });

test("pharmacy catalog: download, 'napa 500' below the divider, add to the shop, quick-add by a cashier, banned blocked", async ({
  page,
  browser,
}, testInfo) => {
  test.setTimeout(300_000);
  const owner = `rxcat${Date.now()}${testInfo.project.name}`;
  await signUp(page, owner, "রহিম ফার্মেসি");
  await becomePharmacy(page);

  // The device downloads the catalog (it shows the server's version).
  const version = await serverCatalogVersion(page);
  await catalogDownloaded(page, version);

  // A misspelt name and a name typed in Bangla find their medicine too.
  await page.goto("/pos");
  await expect(page.getByTestId("pos")).toBeVisible();
  await search(page).fill("seklo");
  await expect(catalogHit(page, "Seclo").first()).toBeVisible();
  await search(page).fill("নাপা");
  await expect(catalogHit(page, "Napa").first()).toBeVisible();

  // POS: "napa 500" finds nothing in the shop, and the catalog below the divider.
  await page.goto("/pos");
  await expect(page.getByTestId("pos")).toBeVisible();
  await search(page).fill("napa 500");
  await expect(page.getByTestId("catalog-divider")).toContainText(
    "তালিকা থেকে — দোকানে নেই",
  );
  const napa = catalogHit(page, /Napa 500/)
    .filter({ hasNotText: "Extra" })
    .first();
  await expect(napa).toBeVisible();
  const napaId = await napa.getAttribute("data-catalog-id");
  // The best match comes first.
  await expect(page.getByTestId("catalog-hit").first()).toHaveAttribute(
    "data-catalog-id",
    napaId as string,
  );

  // The owner (a manager or more) adds it to the shop: the pack and the printed MRP.
  await napa.click();
  const sheet = page.getByTestId("add-to-shop");
  await expect(sheet).toBeVisible();
  await expect(sheet).not.toHaveAttribute("data-quick", "true");
  await expect(sheet.getByTestId("add-name")).toHaveValue(/^Napa 500/);
  await sheet.getByTestId("add-box").fill("20");
  await sheet.getByTestId("add-strip").fill("10");
  await sheet.getByTestId("add-mrp").fill("12");
  await sheet.getByTestId("add-save").click();
  await expect(sheet).toHaveCount(0);

  // It went into the cart; now it is a shop product, found by the shop search and no longer
  // offered from the catalog.
  await openCart(page);
  const cart = page.getByTestId("cart-panel");
  await expect(cart.getByTestId("cart-line")).toHaveCount(1);
  await expect(cart.getByTestId("cart-line")).toContainText("Napa 500");
  await cart.getByRole("button", { name: "মুছুন" }).click();
  await expect(cart.getByTestId("cart-line")).toHaveCount(0);
  await search(page).fill("");
  await search(page).fill("napa 500");
  await expect(
    page.getByTestId("picker-row").filter({ hasText: "Napa 500" }),
  ).toBeVisible();
  await expect(
    page.locator(`[data-testid="catalog-hit"][data-catalog-id="${napaId}"]`),
  ).toHaveCount(0);

  // The product has its pharmacy record (linked to the catalog, not a custom medicine).
  await page.goto("/products");
  await page.getByTestId("product-row").filter({ hasText: "Napa 500" }).click();
  await expect(page).toHaveURL(/\/products\/view\?id=/);
  await expect(page.getByTestId("medicine-panel")).toBeVisible();
  await expect(page.getByTestId("custom-badge")).toHaveCount(0);

  // A banned medicine (the fixture's Neoceptin R) can be added, but the counter refuses to sell it.
  await page.goto("/pos");
  await search(page).fill("neoceptin");
  const banned = catalogHit(page, "Neoceptin");
  await expect(banned.first()).toBeVisible();
  await expect(
    banned.first().getByTestId("catalog-status-badge"),
  ).toHaveAttribute("data-status", "banned");
  await banned.first().click();
  await expect(sheet).toBeVisible();
  await sheet.getByTestId("add-mrp").fill("30");
  await sheet.getByTestId("add-save").click();
  await expect(sheet).toHaveCount(0);
  await openCart(page);
  const bannedLine = cart
    .getByTestId("cart-line")
    .filter({ hasText: "Neoceptin" });
  await expect(bannedLine.getByTestId("line-banned")).toContainText(
    "নিষিদ্ধ ওষুধ",
  );
  await cart.getByTestId("complete-sale").click();
  await expect(page.getByText("নিষিদ্ধ ওষুধ — বিক্রি করা যাবে না।")).toBeVisible();
  await expect(page.locator("#print-receipt")).toHaveCount(0);
  await cart.getByRole("button", { name: "মুছুন" }).click();
  await expect(cart.getByTestId("cart-line")).toHaveCount(0);
  await expect(indicator(page, "synced")).toBeVisible({ timeout: 30_000 });

  // A cashier at the counter quick-adds Seclo 20 (nothing on the shelf counted yet) and sells it.
  const cashier = `rxcash${Date.now()}${testInfo.project.name}`;
  await addCashier(page, "সুমন", cashier);
  const second = await browser.newContext(
    deviceOptions(testInfo.project.use.baseURL),
  );
  const till = await second.newPage();
  await till.goto("/login");
  await till.getByLabel("মোবাইল নম্বর বা ইউজারনেম").fill(cashier);
  await till.getByLabel("পাসওয়ার্ড").fill("password123");
  await till.getByRole("button", { name: "সাইন ইন", exact: true }).click();
  await expect(till).toHaveURL(/\/pos$/);
  await expect(till.getByTestId("pos")).toBeVisible();
  await search(till).fill("seclo 20");
  const seclo = catalogHit(till, /Seclo 20/).first();
  await expect(seclo).toBeVisible({ timeout: 60_000 });
  await seclo.click();
  const quick = till.getByTestId("add-to-shop");
  await expect(quick).toHaveAttribute("data-quick", "true");
  // A cashier cannot set the class or the shelf.
  await expect(quick.getByTestId("add-rx")).toHaveCount(0);
  await quick.getByTestId("add-mrp").fill("70");
  await quick.getByTestId("add-save").click();
  await expect(quick).toHaveCount(0);
  await openCart(till);
  const tillCart = till.getByTestId("cart-panel");
  await expect(tillCart.getByTestId("cart-line")).toContainText("Seclo 20");
  await tillCart.getByTestId("complete-sale").click();
  await expect(till.locator("#print-receipt")).toBeVisible();
  await expect(till.locator("#print-receipt")).toContainText("Seclo 20");
  await till.getByRole("button", { name: "নতুন বিক্রি" }).click();
  await expect(indicator(till, "synced")).toBeVisible({ timeout: 30_000 });
  await second.close();

  // The owner sees it marked for review, and the shop's opening stock for it still to count.
  await page.goto("/products");
  await page.getByTestId("medicine-filter-review").click();
  await expect(
    page
      .getByTestId("medicine-filtered")
      .getByTestId("medicine-row")
      .filter({ hasText: "Seclo 20" }),
  ).toBeVisible({ timeout: 30_000 });
  await page.goto("/dashboard");
  await expect(page.getByTestId("pharmacy-card-uncounted")).toBeVisible({
    timeout: 30_000,
  });
  await page.goto("/products");
  await page.getByTestId("product-row").filter({ hasText: "Seclo 20" }).click();
  await expect(page.getByTestId("medicine-review")).toBeVisible();
  // Sold before anything was counted: the pool is below zero until the first stock entry nets it.
  await expect(page.getByTestId("pack-stock")).toHaveText(bn("-1 পাতা"));
  await page.goto("/sales");
  await expect(page.getByTestId("sale-row")).toHaveCount(1, {
    timeout: 20_000,
  });
});

test("grocery: never asks for the medicine catalog", async ({
  page,
}, testInfo) => {
  test.setTimeout(180_000);
  const catalogCalls: string[] = [];
  page.on("request", (req) => {
    if (new URL(req.url()).pathname.startsWith("/api/catalog"))
      catalogCalls.push(req.url());
  });
  await signUp(page, `groc${Date.now()}${testInfo.project.name}`);
  await page.goto("/pos");
  await expect(page.getByTestId("pos")).toBeVisible();
  await search(page).fill("napa 500");
  await expect(page.getByTestId("catalog-divider")).toHaveCount(0);
  await expect(page.getByTestId("catalog-banner")).toHaveCount(0);
  await page.goto("/products");
  await expect(page.getByTestId("medicine-filters")).toHaveCount(0);
  await page.goto("/purchases/new");
  await page.goto("/dashboard");
  await expect(indicator(page, "synced")).toBeVisible({ timeout: 30_000 });
  // Give a deferred (idle-time) download every chance to start.
  await page.waitForTimeout(3_000);
  expect(catalogCalls).toEqual([]);
  // In online mode too.
  if (E2E_MODE !== "online") {
    await page.evaluate(() => localStorage.setItem("sa.dataMode", "online"));
    await page.goto("/pos");
    await expect(page.getByTestId("pos")).toBeVisible();
    await search(page).fill("napa");
    await page.waitForTimeout(2_000);
    expect(catalogCalls).toEqual([]);
  }
});
