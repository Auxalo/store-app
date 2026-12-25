import { expect, type Page, test } from "@playwright/test";
import { indicator, openCart, search, tapProduct } from "./helpers";
import { E2E_MODE } from "./mode";
import { addMedicine, becomePharmacy, buyStock } from "./pharmacy-helpers";

/**
 * The precache split (plan §3.6, Phase 5): a grocery device saves no pharmacy file and still opens
 * every core page offline; a pharmacy device saves them when it becomes one, and opens its screens
 * offline, ones it never visited too. A shop that was a pharmacy, and is a grocery again, still sells
 * what it keeps in batches, on a device without the pharmacy files.
 */

test.afterEach(async ({ page }) => {
  await page.goto("about:blank").catch(() => undefined);
});

async function newShop(page: Page, project: string) {
  const username = `split${Date.now()}${project}`;
  await page.goto("/signup");
  await page.getByLabel("দোকানের নাম").fill("রহিম স্টোর");
  await page.getByLabel("আপনার নাম").fill("রহিম উদ্দিন");
  await page.getByLabel("মোবাইল নম্বর বা ইউজারনেম").fill(username);
  await page.getByLabel("ইমেইল").fill(`${username}@example.test`);
  await page.getByLabel("পাসওয়ার্ড").fill("password123");
  await page.getByRole("button", { name: "দোকান তৈরি করুন" }).click();
  await expect(page).toHaveURL(/\/settings\/setup$/);
  await page.getByTestId("setup-skip").click();
  await expect(page).toHaveURL(/\/dashboard$/);
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.reload();
  await expect
    .poll(() => page.evaluate(() => !!navigator.serviceWorker.controller))
    .toBe(true);
}

/** What the worker has saved: the paths in each of its caches. */
const saved = (page: Page) =>
  page.evaluate(async () => {
    const out: Record<string, string[]> = {};
    for (const name of await caches.keys())
      out[name] = (await (await caches.open(name)).keys()).map(
        (r) => new URL(r.url).pathname,
      );
    return out;
  });

/** The files this build saves for pharmacies only, as its service worker lists them. */
async function pharmacyOnlyFiles(page: Page): Promise<string[]> {
  const worker = await (await page.request.get("/serwist/sw.js")).text();
  const list = /files:\[("[^\]]*")\]/.exec(worker)?.[1] ?? "";
  const files = list.split(",").map((f) => f.replaceAll('"', ""));
  expect(files.length).toBeGreaterThan(5);
  for (const file of files) expect(file).toMatch(/^\/_next\/static\/chunks\//);
  return files;
}

/** Opens a page offline; collects scripts that failed to load and page errors. */
async function opensOffline(page: Page, path: string) {
  const problems: string[] = [];
  const failed = (r: { url(): string }) => {
    if (r.url().includes("/_next/static/")) problems.push(r.url());
  };
  const crashed = (e: Error) => problems.push(e.message);
  page.on("requestfailed", failed);
  page.on("pageerror", crashed);
  await page.goto(path);
  await page.waitForTimeout(700);
  await expect
    .poll(
      async () => (await page.locator("main").last().innerText()).trim().length,
      {
        message: path,
      },
    )
    .toBeGreaterThan(20);
  page.off("requestfailed", failed);
  page.off("pageerror", crashed);
  expect(problems, path).toEqual([]);
  expect(new URL(page.url()).pathname, path).toBe(path);
}

test("a grocery device saves no pharmacy file, and its pages open offline", async ({
  page,
  context,
}, info) => {
  test.setTimeout(180_000);
  await newShop(page, info.project.name);
  const before = await saved(page);
  expect(Object.keys(before).filter((n) => n.startsWith("pharmacy-"))).toEqual(
    [],
  );
  const paths = Object.values(before).flat();
  expect(paths).toContain("/pos");
  expect(paths.filter((p) => p.startsWith("/pharmacy/"))).toEqual([]);

  await context.setOffline(true);
  for (const path of [
    "/pos",
    "/sales",
    "/products",
    "/products/new",
    "/inventory",
    "/inventory/count",
    "/purchases",
    "/purchases/new",
    "/customers",
    "/suppliers",
    "/returns",
    "/expenses",
    "/money",
    "/payments",
    "/reports",
    "/categories",
    "/billing",
    "/settings",
    "/settings/audit",
    "/settings/devices",
    "/settings/printer",
    "/settings/setup",
    "/settings/staff",
    "/customize",
    "/customize/business-type",
    "/customize/currency",
    "/customize/payments",
    "/customize/tax",
    "/customize/time-zone",
    "/customize/units",
    "/products/edit",
    "/products/view",
    "/sales/view",
    "/purchases/view",
    "/customers/view",
    "/suppliers/view",
    "/dashboard",
    "/sync",
  ])
    await opensOffline(page, path);
  await context.setOffline(false);

  // Nothing only a pharmacy uses came along, in any cache, after all those pages either.
  const pharmacyOnly = new Set(await pharmacyOnlyFiles(page));
  const after = Object.values(await saved(page)).flat();
  expect(after.length).toBeGreaterThan(50);
  expect(after.filter((p) => pharmacyOnly.has(p))).toEqual([]);
});

test("a pharmacy device saves the pharmacy screens, and opens them offline", async ({
  page,
  context,
}, info) => {
  test.setTimeout(180_000);
  await newShop(page, info.project.name);
  await becomePharmacy(page);
  await page.goto("/dashboard");
  await expect
    .poll(
      async () => {
        const all = await saved(page);
        const name = Object.keys(all).find((n) => n.startsWith("pharmacy-"));
        return name
          ? all[name].filter((p) => p.startsWith("/pharmacy/")).length
          : 0;
      },
      { timeout: 60_000 },
    )
    .toBeGreaterThanOrEqual(10);
  const all = await saved(page);
  const own = Object.keys(all).filter((n) => n.startsWith("pharmacy-"));
  expect(own).toHaveLength(1);
  expect(all[own[0]]).toEqual(
    expect.arrayContaining(await pharmacyOnlyFiles(page)),
  );

  await context.setOffline(true);
  for (const path of [
    "/pharmacy/expiry",
    "/pharmacy/orders",
    "/pharmacy/short-list",
    "/pharmacy/returns",
    "/pharmacy/returns/new",
    "/pharmacy/returns/view",
    "/pharmacy/review",
    "/pharmacy/registers",
    "/pharmacy/policy",
    "/pharmacy/profile",
    "/pharmacy/catalog",
    "/inventory/count",
    "/pos",
    "/products/new",
    "/purchases/new",
    "/dashboard",
    "/suppliers",
  ])
    await opensOffline(page, path);
  await context.setOffline(false);
});

test("a grocery device offline is not made a pharmacy without its screens", async ({
  page,
  context,
}, info) => {
  test.skip(E2E_MODE === "online", "online mode saves nothing offline anyway");
  test.setTimeout(180_000);
  await newShop(page, info.project.name);
  await context.setOffline(true);
  await page.goto("/customize/business-type");
  const choice = page.getByTestId("business-type-pharmacy");
  await expect(choice).toBeEnabled();
  await choice.click();
  await expect(
    page.getByText("ফার্মেসির স্ক্রিনগুলো এই ডিভাইসে সেভ করা যায়নি"),
  ).toBeVisible({ timeout: 30_000 });
  await expect(choice).toHaveAttribute("aria-pressed", "false");
  await opensOffline(page, "/pos");
  await context.setOffline(false);
});

test("a grocery that was a pharmacy sells a batched product offline without the pharmacy files", async ({
  page,
  context,
}, info) => {
  test.skip(E2E_MODE === "online", "online mode does not sell offline");
  test.setTimeout(240_000);
  await newShop(page, info.project.name);
  await becomePharmacy(page);
  await addMedicine(page, {
    name: "নাপা ৫০০",
    strip: "10",
    mrp: "20",
    cost: "1.5",
  });
  await buyStock(page, [
    { medicine: "নাপা ৫০০", qty: "5", tp: "15", batch: "OLD1" },
  ]);
  await page.goto("/customize/business-type");
  const retail = page.getByTestId("business-type-retail");
  await retail.click();
  await expect(retail).toHaveAttribute("aria-pressed", "true");
  await expect(indicator(page, "synced")).toBeVisible({ timeout: 30_000 });

  // As on another device of the shop, or after the next app update: no pharmacy cache.
  const http = await context.newCDPSession(page);
  await http.send("Network.clearBrowserCache");
  await page.evaluate(async () => {
    for (const name of await caches.keys())
      if (name.startsWith("pharmacy-")) await caches.delete(name);
  });
  await context.setOffline(true);
  await opensOffline(page, "/pos");
  await search(page).fill("নাপা");
  await tapProduct(page, "নাপা ৫০০");
  await openCart(page);
  const cart = page.getByTestId("cart-panel");
  await expect(cart.getByTestId("cart-line")).toHaveCount(1);
  await expect(cart.getByTestId("batch-tag")).toContainText("OLD1");
  await cart.getByTestId("complete-sale").click();
  await expect(page.locator("#print-receipt")).toContainText("নাপা ৫০০");
  await context.setOffline(false);
});
