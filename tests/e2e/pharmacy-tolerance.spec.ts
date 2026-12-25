import { expect, test } from "@playwright/test";
import { search, signUp } from "./helpers";
import {
  becomePharmacy,
  catalogDownloaded,
  loadFixtureCatalog,
} from "./pharmacy-helpers";

/** Phase 5: a misspelt or Bangla search at the counter, and what the operator sees of the rest. */

test.beforeAll(() => {
  loadFixtureCatalog();
});
test.afterEach(async ({ page }) => {
  await page.goto("about:blank").catch(() => undefined);
});

/** The queries in this device's miss log. */
const missLog = () =>
  new Promise<string[]>((resolve, reject) => {
    const open = indexedDB.open("hishab-med-catalog");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const read = db.transaction("meta").objectStore("meta").get("misses");
      read.onerror = () => reject(read.error);
      read.onsuccess = () => {
        db.close();
        resolve(
          ((read.result?.value ?? []) as Array<{ q: string }>).map((m) => m.q),
        );
      };
    };
  });

test("'seklo' finds Seclo, 'নাপা' finds Napa, and what finds nothing is listed for the operator", async ({
  page,
}, testInfo) => {
  test.setTimeout(180_000);
  await signUp(page, `tol${Date.now()}${testInfo.project.name}`);
  await becomePharmacy(page);
  await catalogDownloaded(page);

  await page.goto("/pos");
  const hits = page.getByTestId("catalog-hit");
  await search(page).fill("seklo");
  await expect(hits.first()).toContainText("Seclo");
  await search(page).fill("নাপা");
  await expect(hits.first()).toContainText("Napa");
  await search(page).fill("zzqqwx");
  await expect(hits).toHaveCount(0);
  // Noted a moment later, once the shop's own list has had time to answer too: leaving the page
  // sooner than that is no search given up on.
  await expect.poll(() => page.evaluate(missLog)).toContain("zzqqwx");

  await expect(async () => {
    await page.goto("/pharmacy/catalog");
    await expect(
      page.getByTestId("catalog-miss").filter({ hasText: "zzqqwx" }),
    ).toBeVisible({ timeout: 3000 });
  }).toPass();
  await expect(
    page.getByTestId("catalog-miss").filter({ hasText: "seklo" }),
  ).toHaveCount(0);
});
