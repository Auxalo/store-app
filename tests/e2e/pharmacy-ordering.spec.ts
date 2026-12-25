import { expect, type Page, test } from "@playwright/test";
import {
  createProduct,
  indicator,
  openCart,
  search,
  signIn,
  signUp,
  tapProduct,
} from "./helpers";
import { deviceOptions, E2E_MODE } from "./mode";
import {
  addFromCatalog,
  addSupplier,
  becomePharmacy,
  bn,
  catalogDownloaded,
  expiryNextYear,
  loadFixtureCatalog,
  openSupplier,
  productIdOf,
  setSupplierTerms,
} from "./pharmacy-helpers";

/**
 * Phase 3: purchasing depth and ordering. Two suppliers whose invoices print the TP differently
 * (TP + 2.4% VAT, MRP − 12%), an invoice's VAT / transport spread over its lines, pay-by dates on
 * the supplier dues; the short list ("ঘাটতি খাতা") with a customer's advance, today's order by
 * company in boxes (and its WhatsApp text), and a purchase that closes the short-list row.
 *
 * The medicines come from the fixture catalog (test data, scripts/catalog/fixtures), so each has its
 * manufacturer: Seclo and Fexo (Square), Maxpro (Renata).
 */

test.beforeAll(() => {
  loadFixtureCatalog();
});

test.afterEach(async ({ page }) => {
  await page.goto("about:blank").catch(() => undefined);
});

/** One medicine on the pharmacy purchase grid (in its box, the invoice's unit). */
async function gridLine(
  page: Page,
  medicine: string,
  p: { qty: string; tp?: string; batch: string },
) {
  await page.getByTestId("purchase-search").fill(medicine);
  await page
    .getByTestId("product-results")
    .getByRole("button")
    .filter({ hasText: medicine })
    .first()
    .click();
  const row = page
    .getByTestId("purchase-line")
    .filter({ hasText: medicine })
    .last();
  await expect(
    row.getByTestId("grid-level").filter({ hasText: "বক্স" }),
  ).toHaveAttribute("aria-pressed", "true");
  await row.getByTestId("grid-qty").fill(p.qty);
  if (p.tp) await row.getByTestId("grid-tp").fill(p.tp);
  await row.getByTestId("grid-expiry").fill(expiryNextYear());
  await row.getByTestId("grid-batch").fill(p.batch);
  return row;
}

/** Chooses the purchase's supplier and waits until the grid has the TP mode it remembers. */
async function chooseSupplier(
  page: Page,
  name: string,
  rate: { field: "tp-vat-rate" | "tp-commission-rate"; value: RegExp },
) {
  await page.getByTestId("supplier-button").click();
  await page.getByRole("button", { name }).click();
  await expect(page.getByTestId("supplier-button")).toContainText(name);
  await expect(page.getByTestId(rate.field)).toHaveValue(rate.value);
}

/** The lines of a purchase as this device stored them (offline mode): unit cost and landed cost. */
function storedLines(page: Page, purchaseId: string) {
  return page.evaluate(
    (id) =>
      new Promise<Array<{ name: string; unitCost: number; landed?: number }>>(
        (resolve, reject) => {
          const open = indexedDB.open("store-app");
          open.onerror = () => reject(open.error);
          open.onsuccess = () => {
            const db = open.result;
            const all = db
              .transaction("purchaseItems")
              .objectStore("purchaseItems")
              .getAll();
            all.onerror = () => {
              db.close();
              reject(all.error);
            };
            all.onsuccess = () => {
              db.close();
              const items = (
                all.result as Array<{
                  purchaseId: string;
                  productName: string;
                  unitCost: number;
                  landed?: number;
                  createdAt: string;
                  id: string;
                }>
              ).filter((i) => i.purchaseId === id);
              resolve(
                items
                  .sort((a, b) => a.productName.localeCompare(b.productName))
                  .map((i) => ({
                    name: i.productName,
                    unitCost: i.unitCost,
                    landed: i.landed,
                  })),
              );
            };
          };
        },
      ),
    purchaseId,
  );
}

/** Today in Dhaka as "DD/MM/YYYY" (today's order text). */
function todayDmy(): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Dhaka",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const get = (type: string) => parts.find((p) => p.type === type)?.value;
  return `${get("day")}/${get("month")}/${get("year")}`;
}

test("pharmacy ordering: TP+VAT and MRP−% suppliers, extra cost spread, pay-by dates, short list with an advance, today's order by company, a purchase closes the row", async ({
  page,
  browser,
}, testInfo) => {
  test.setTimeout(420_000);
  const owner = `rxord${Date.now()}${testInfo.project.name}`;
  await signUp(page, owner, "সেবা ফার্মেসি");
  await becomePharmacy(page);
  await catalogDownloaded(page);

  // --- Three catalog medicines, each a box of 10 strips of 10, MRP ৳45.50 a strip (৳455 a box).
  const pack = { box: "10", strip: "10", mrp: "45.50" };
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

  // --- Two suppliers: Square's depot prints TP + 2.4% VAT; a wholesaler gives MRP − 12% (Renata).
  await addSupplier(page, "স্কয়ার ডিপো");
  await addSupplier(page, "মেডিসিন হাউস");
  await setSupplierTerms(page, "স্কয়ার ডিপো", {
    mode: "TP + ভ্যাট %",
    vat: "2.4",
    companies: ["Square"],
  });
  await setSupplierTerms(page, "মেডিসিন হাউস", {
    mode: "MRP থেকে কমিশন % বাদ",
    commission: "12",
    companies: ["Renata"],
  });

  // --- Purchase 1 (Square depot, TP + VAT): Seclo ৳382.50 + 2.4% = ৳391.68, Fexo ৳200 + 2.4% =
  // ৳204.80; ৳100 VAT / transport on the invoice; nothing paid, 30 days' credit.
  await page.goto("/purchases/new");
  await expect(page.getByTestId("pharmacy-grid")).toBeVisible();
  await chooseSupplier(page, "স্কয়ার ডিপো", {
    field: "tp-vat-rate",
    value: /^2\.40?$/,
  });
  const secloRow = await gridLine(page, seclo, {
    qty: "1",
    tp: "382.50",
    batch: "SC2401",
  });
  await expect(secloRow.getByTestId("grid-tp-mode")).toHaveAttribute(
    "data-mode",
    "tpVat",
  );
  await expect(secloRow.getByTestId("grid-tp-computed")).toContainText(
    bn("৳391.68"),
  );
  const fexoRow = await gridLine(page, fexo, {
    qty: "1",
    tp: "200",
    batch: "FX2401",
  });
  await expect(fexoRow.getByTestId("grid-tp-computed")).toContainText(
    bn("৳204.80"),
  );
  await page.getByTestId("purchase-extra-cost").fill("100");
  await page.getByTestId("purchase-paid").fill("0");
  await page.getByTestId("purchase-credit-days").fill("30");
  // 391.68 + 204.80 + 100 = 696.48, all owed.
  await expect(page.getByTestId("purchase-extra")).toContainText(bn("৳100"));
  await expect(page.getByTestId("purchase-total")).toHaveText(bn("৳696.48"));
  await expect(page.getByTestId("purchase-due")).toHaveText(bn("৳696.48"));
  await page.getByTestId("save-purchase").click();
  await expect(page).toHaveURL(/\/purchases\/view\?id=/);
  const purchase1 = new URL(page.url()).searchParams.get("id") as string;

  const items = page.getByTestId("purchase-items");
  await expect(items).toContainText(bn("× ৳391.68"));
  await expect(items).toContainText(bn("× ৳204.80"));
  await expect(page.getByText(bn("+৳100"))).toBeVisible();
  await expect(page.getByTestId("purchase-due-state")).toHaveText(
    bn("30 দিন পরে পরিশোধ"),
  );
  if (E2E_MODE === "offline") {
    // The ৳100 is spread by value from the running total: Seclo round(100 × 391.68 / 596.48) =
    // ৳65.67, Fexo the rest (৳34.33); the lines land at exactly the purchase total.
    const lines = await storedLines(page, purchase1);
    const byName = new Map(lines.map((l) => [l.name, l]));
    expect(byName.get(seclo)).toMatchObject({
      unitCost: 39_168,
      landed: 39_168 + 6_567,
    });
    expect(byName.get(fexo)).toMatchObject({
      unitCost: 20_480,
      landed: 20_480 + 3_433,
    });
    await expect(indicator(page, "synced")).toBeVisible({ timeout: 30_000 });
  }
  // The server, with its own copy of the rules, stored the same costs and total.
  const stored = await page.request.get(`/api/data/purchases/${purchase1}`);
  expect(stored.ok()).toBe(true);
  const { record } = (await stored.json()) as {
    record: {
      total: number;
      due: number;
      extraCost: number;
      dueDate: string;
      items: Array<{ productName: string; unitCost: number; landed: number }>;
    };
  };
  expect(record).toMatchObject({
    total: 69_648,
    due: 69_648,
    extraCost: 10_000,
  });
  expect(record.dueDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  expect(
    record.items.map((i) => [i.productName, i.unitCost, i.landed]).sort(),
  ).toEqual(
    [
      [seclo, 39_168, 45_735],
      [fexo, 20_480, 23_913],
    ].sort(),
  );

  // Fexo is reordered when 150 tablets or fewer are left (set once it has a purchase price).
  const fexoId = await productIdOf(page, fexo);
  await page.goto(`/products/edit?id=${fexoId}`);
  await page.locator("#f-lowStockThreshold").fill("150");
  await page.getByRole("button", { name: "সংরক্ষণ" }).click();
  await expect(page).not.toHaveURL(/\/products\/edit/);

  // --- At the counter: a customer asks for Maxpro (none in stock). It goes on the short list with
  // their mobile, "2 strips", and ৳100 paid ahead.
  await page.goto("/pos");
  await expect(page.getByTestId("pos")).toBeVisible();
  await search(page).fill("maxpro");
  await expect(
    page.getByTestId("picker-row").filter({ hasText: maxpro }),
  ).toBeVisible();
  await page.getByTestId("add-to-short-list").click();
  const add = page.getByTestId("short-list-add");
  await expect(add).toBeVisible();
  await expect(add.getByTestId("short-list-name")).toHaveValue("maxpro");
  // Linked to the shop's product, so a purchase of it closes the row.
  await add
    .getByTestId("short-list-match")
    .getByRole("button", { name: maxpro })
    .click();
  await expect(add.getByTestId("short-list-name")).toHaveValue(maxpro);
  await add.getByTestId("short-list-qty").fill("2 পাতা");
  // An advance needs the customer: added on the spot, their mobile comes with them.
  await add.getByTestId("short-list-advance").fill("100");
  await expect(add.getByTestId("short-list-save")).toBeDisabled();
  await add.getByTestId("short-list-customer").click();
  await page.getByRole("button", { name: "ক্রেতা যোগ করুন" }).click();
  await page.getByLabel("নাম", { exact: true }).fill("করিম");
  await page.getByLabel("মোবাইল নম্বর").fill("01711111111");
  await page.getByRole("button", { name: "সংরক্ষণ" }).click();
  await expect(add.getByTestId("short-list-customer")).toContainText("করিম");
  await expect(add.getByTestId("short-list-phone")).toHaveValue("01711111111");
  await add.getByTestId("short-list-save").click();
  await expect(add).toHaveCount(0);
  await expect(
    page.getByText(bn("ঘাটতি খাতায় যোগ হয়েছে। অগ্রিম ৳100 ক্রেতার হিসাবে জমা।")),
  ).toBeVisible();

  // The advance is the customer's store credit.
  await page.goto("/customers");
  await expect(
    page
      .getByTestId("party-row")
      .filter({ hasText: "করিম" })
      .getByTestId("party-balance"),
  ).toHaveText(bn("অগ্রিম ৳100"));

  // The short list has the row, with the mobile and the advance.
  await page.goto("/pharmacy/short-list");
  const row = page.getByTestId("short-list-row").filter({ hasText: maxpro });
  await expect(row).toHaveAttribute("data-status", "open");
  await expect(row).toContainText("2 পাতা");
  await expect(row).toContainText("01711111111");
  await expect(row.getByTestId("short-list-advance-badge")).toHaveText(
    bn("অগ্রিম ৳100"),
  );

  // --- Today's order: by company (Renata, then Square), with the supplier who brings each; Fexo is
  // low (100 tablets left, at most 150): 300 − 100 = 200 tablets = 2 boxes. Seclo has no threshold.
  await page.goto("/pharmacy/orders");
  const groups = page.getByTestId("order-group");
  await expect(groups).toHaveCount(2);
  const renata = groups.nth(0);
  const square = groups.nth(1);
  await expect(renata).toContainText("Renata");
  await expect(renata).toContainText("মেডিসিন হাউস");
  await expect(renata.getByTestId("order-line")).toHaveCount(1);
  await expect(renata.getByTestId("order-line")).toContainText(maxpro);
  await expect(renata.getByTestId("order-line")).toContainText("ক্রেতা চেয়েছেন");
  // 2 strips asked for, ordered in whole boxes, rounded up (plan §7.6).
  await expect(renata.getByTestId("order-qty")).toHaveText(bn("1 বক্স"));
  await expect(square).toContainText("Square");
  await expect(square).toContainText("স্কয়ার ডিপো");
  await expect(square.getByTestId("order-line")).toHaveCount(1);
  await expect(square.getByTestId("order-line")).toContainText(fexo);
  await expect(square.getByTestId("order-line")).toContainText("কম স্টক");
  await expect(square.getByTestId("order-qty")).toHaveText(bn("2 বক্স"));
  await expect(
    page.getByTestId("order-line").filter({ hasText: seclo }),
  ).toHaveCount(0);

  // The WhatsApp text, in Bangla.
  const href = await page.getByTestId("order-whatsapp").getAttribute("href");
  const text = new URL(href as string).searchParams.get("text") as string;
  const renataName = (
    await renata.locator("[data-slot='card-title']").textContent()
  )?.trim();
  const squareName = (
    await square.locator("[data-slot='card-title']").textContent()
  )?.trim();
  expect(text).toBe(
    [
      `*আজকের অর্ডার* — ${bn(todayDmy())}`,
      "সেবা ফার্মেসি",
      "",
      `*${renataName}*`,
      `১. ${maxpro} — ১ বক্স`,
      "",
      `*${squareName}*`,
      `১. ${fexo} — ২ বক্স`,
      "",
      "মোট ২টি আইটেম",
    ].join("\n"),
  );

  // --- Purchase 2 (the wholesaler, MRP − 12%): one box of Maxpro, its MRP ৳455 from the product:
  // ৳455 − 12% = ৳400.40. Nothing paid, 5 days' credit.
  await page.goto("/purchases/new");
  await expect(page.getByTestId("pharmacy-grid")).toBeVisible();
  await chooseSupplier(page, "মেডিসিন হাউস", {
    field: "tp-commission-rate",
    value: /^12(\.00?)?$/,
  });
  const maxproRow = await gridLine(page, maxpro, { qty: "1", batch: "MX2401" });
  await expect(maxproRow.getByTestId("grid-tp-mode")).toHaveAttribute(
    "data-mode",
    "mrpLess",
  );
  await expect(maxproRow.getByTestId("grid-tp")).toHaveValue(/^455(\.00)?$/);
  await expect(maxproRow.getByTestId("grid-tp-computed")).toContainText(
    bn("৳400.40"),
  );
  await page.getByTestId("purchase-paid").fill("0");
  await page.getByTestId("purchase-credit-days").fill("5");
  await expect(page.getByTestId("purchase-total")).toHaveText(bn("৳400.40"));
  await page.getByTestId("save-purchase").click();
  await expect(page).toHaveURL(/\/purchases\/view\?id=/);
  await expect(page.getByTestId("purchase-items")).toContainText(
    bn("× ৳400.40"),
  );
  await expect(page.getByTestId("purchase-due-state")).toHaveText(
    bn("5 দিন পরে পরিশোধ"),
  );

  // Receiving it closed the short-list row (it links to the purchase), and today's order no longer
  // asks for Maxpro.
  await page.goto("/pharmacy/short-list");
  await page.getByTestId("short-list-filter-all").click();
  const closed = page.getByTestId("short-list-row").filter({ hasText: maxpro });
  await expect(closed).toHaveAttribute("data-status", "done");
  await expect(closed).toContainText("একটি ক্রয়ে বন্ধ হয়েছে");
  // The advance is still theirs, waiting for the sale.
  await expect(closed.getByTestId("short-list-advance-badge")).toBeVisible();
  await page.goto("/pharmacy/orders");
  await expect(page.getByTestId("order-group")).toHaveCount(1);
  await expect(page.getByTestId("order-group")).toContainText(fexo);

  // --- Supplier dues by pay-by date: the wholesaler's ৳400.40 falls due in 5 days (this week), the
  // depot's ৳696.48 in 30.
  await openSupplier(page, "মেডিসিন হাউস");
  const due = page.getByTestId("supplier-due-row");
  await expect(due).toHaveCount(1);
  await expect(due).toContainText(bn("৳400.40"));
  await expect(due).toContainText(bn("5 দিন পরে পরিশোধ"));
  await expect(due).toHaveAttribute("data-state", "upcoming");
  await openSupplier(page, "স্কয়ার ডিপো");
  await expect(page.getByTestId("supplier-due-row")).toContainText(
    bn("৳696.48"),
  );
  await expect(page.getByTestId("supplier-due-row")).toContainText(
    bn("30 দিন পরে পরিশোধ"),
  );
  await page.goto("/suppliers");
  const summary = page.getByTestId("supplier-dues-summary");
  await expect(summary).toContainText(bn("৭ দিনের মধ্যে: ৳400.40"));

  // --- The customer comes back and buys 3 strips of Maxpro: the advance is their store credit,
  // used on this bill.
  await page.goto("/pos");
  await expect(page.getByTestId("pos")).toBeVisible();
  await search(page).fill("maxpro");
  await tapProduct(page, maxpro);
  await openCart(page);
  const cart = page.getByTestId("cart-panel");
  await cart.getByTestId("cart-line").getByLabel("পরিমাণ").fill("3");
  await cart.getByTestId("customer-button").click();
  await page.getByRole("button", { name: /করিম/ }).click();
  await expect(cart.getByTestId("customer-button")).toContainText("করিম");
  await expect(cart.getByTestId("store-credit")).toContainText(bn("৳100"));
  await expect(cart.getByTestId("use-credit")).toBeChecked();
  await expect(cart.getByTestId("short-list-advance-note")).toContainText(
    bn("৳100"),
  );
  await expect(cart.getByTestId("short-list-advance-note")).toContainText(
    maxpro,
  );
  await expect(cart.getByTestId("credit-used")).toContainText(bn("৳100"));
  await cart.getByTestId("complete-sale").click();
  await expect(page.locator("#print-receipt")).toBeVisible();
  await page.getByRole("button", { name: "নতুন বিক্রি" }).click();

  // The credit is used up, and the short list says the advance went on that sale.
  await page.goto("/customers");
  await page.getByTestId("party-row").filter({ hasText: "করিম" }).click();
  await expect(page.getByTestId("party-balance-total")).toHaveText("৳০");
  await page.goto("/pharmacy/short-list");
  await page.getByTestId("short-list-filter-all").click();
  const used = page.getByTestId("short-list-row").filter({ hasText: maxpro });
  await expect(used).toContainText(bn("অগ্রিম ৳100 বিক্রিতে কাটা হয়েছে"));
  await expect(used.getByTestId("short-list-advance-badge")).toHaveCount(0);

  if (E2E_MODE === "online") return;
  await expect(indicator(page, "synced")).toBeVisible({ timeout: 30_000 });

  // A second device (offline mode) pulls the short list and the suppliers' terms.
  const second = await browser.newContext(
    deviceOptions(testInfo.project.use.baseURL),
  );
  const pageB = await second.newPage();
  await signIn(pageB, owner);
  await pageB.goto("/pharmacy/short-list");
  await pageB.getByTestId("short-list-filter-all").click();
  const rowB = pageB.getByTestId("short-list-row").filter({ hasText: maxpro });
  await expect(rowB).toHaveAttribute("data-status", "done", {
    timeout: 20_000,
  });
  await expect(rowB).toContainText(bn("অগ্রিম ৳100 বিক্রিতে কাটা হয়েছে"));
  await openSupplier(pageB, "মেডিসিন হাউস");
  await expect(pageB.getByTestId("supplier-tp-mode")).toContainText(
    "MRP থেকে কমিশন % বাদ",
  );
  await expect(pageB.getByTestId("supplier-company")).toContainText("Renata");
  await second.close();
});

test("grocery: the purchase form and the supplier page have no pharmacy ordering fields", async ({
  page,
}, testInfo) => {
  await signUp(page, `grord${Date.now()}${testInfo.project.name}`);
  await addSupplier(page, "করিম ট্রেডার্স");
  await openSupplier(page, "করিম ট্রেডার্স");
  await expect(page.getByTestId("party-balance-total")).toBeVisible();
  await expect(page.getByTestId("supplier-terms")).toHaveCount(0);
  await expect(page.getByTestId("supplier-dues")).toHaveCount(0);

  await createProduct(page, { name: "ফ্রেশ দুধ", price: "50", stock: "0" });
  await page.goto("/purchases/new");
  await page.getByPlaceholder("পণ্য যোগ করুন: নাম বা বারকোড লিখুন").fill("দুধ");
  await page.getByTestId("product-results").getByRole("button").first().click();
  await page.getByLabel("পরিমাণ").fill("10");
  await page.getByLabel("প্রতিটির দাম").fill("45");
  await expect(page.getByTestId("purchase-total")).toHaveText("৳৪৫০");
  await expect(page.getByTestId("pharmacy-grid")).toHaveCount(0);
  await expect(page.getByTestId("purchase-extra-cost")).toHaveCount(0);
  await expect(page.getByTestId("purchase-credit-days")).toHaveCount(0);
  await expect(page.getByTestId("purchase-due-date")).toHaveCount(0);

  await page.goto("/pos");
  await expect(page.getByTestId("pos")).toBeVisible();
  await search(page).fill("নেই এমন কিছু");
  await expect(page.getByTestId("add-to-short-list")).toHaveCount(0);
});
