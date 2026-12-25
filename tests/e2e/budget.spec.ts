import { expect, test } from "@playwright/test";
import { signUp } from "./helpers";

test.afterEach(async ({ page }) => {
  await page.goto("about:blank").catch(() => undefined);
});

/**
 * Size budgets for the pages people open all day, measured as the JavaScript a phone downloads the
 * first time (compressed, as sent over the network). If a change pushes a page past its budget, this
 * fails, so the app does not quietly get heavier on cheap phones and slow connections.
 */
// Measured at the end of Sprint 3: login 373, app pages 503-527 on a phone and up to 540 on a desktop
// (the sidebar loads too). Each budget is the largest measurement plus about 20 KB. The sign-in
// page grew by about 24 KB during Sprint 2 and 3 (more strings, the data layer's small shared
// pieces); worth trimming later.
// Raised by about 15 KB after the signing of offline work (src/auth/op-proof.ts and its hashing
// library), the PIN rules, and the usability pass: measured 373 / 544 / 552 / 555 / 555 on a desktop.
// Raised by about 20 KB for the cash drawer, the period chips, the receipt's account lines, the full
// product list, the dues and stock cards, and their words in both languages: measured 384 / 568 /
// 576 / 582 / 579 on a desktop. (Reports and the dashboard could load the cards and charts only when
// opened; worth trimming later.)
// Raised for the dashboard by about 20 KB for the money in/out cards and the shared invoice button:
// measured 393 / 576 / 602 / 590 / 588 on a desktop.
// Raised by about 4 KB for the label printing words in both languages (they ship in the shared
// messages; the label screens themselves load only when opened): measured 405 / 592 / 619 / 606 / 607
// on a desktop.
// Lowered after the pharmacy (it had grown to 452 / 709 / 729 / 724 / 728): only the language in use
// and, in a pharmacy, its texts are loaded (src/i18n/messages.ts), zod is imported as
// `import * as z` (else all its languages come along), what several first screens share is loaded
// once (src/components/layout/shared-parts.ts), and the pharmacy's own commands and batch screens
// load when first used: measured 342 / 577 / 597 / 592 / 587 on a desktop.
const BUDGET_KB: Record<string, number> = {
  "/login": 365,
  "/pos": 596,
  "/dashboard": 617,
  "/reports": 610,
  "/products": 607,
};

test("first-load JavaScript stays within budget", async ({
  browser,
  baseURL,
}, testInfo) => {
  const sizes: Record<string, number> = {};
  const seeder = await browser.newContext({
    baseURL: baseURL ?? undefined,
    locale: "bn-BD",
  });
  const seed = await seeder.newPage();
  await signUp(seed, `bud${Date.now()}${testInfo.project.name}`);
  const state = await seeder.storageState();
  await seeder.close();

  for (const path of Object.keys(BUDGET_KB)) {
    // A new visitor each time: nothing cached, service worker not yet in charge.
    const context = await browser.newContext({
      baseURL: baseURL ?? undefined,
      locale: "bn-BD",
      storageState: path === "/login" ? undefined : state,
      serviceWorkers: "block",
    });
    const page = await context.newPage();
    let bytes = 0;
    page.on("response", async (response) => {
      if (response.request().resourceType() !== "script") return;
      const sizeInfo = await response
        .request()
        .sizes()
        .catch(() => null);
      bytes += sizeInfo?.responseBodySize ?? 0;
    });
    await page.goto(path);
    await page.waitForLoadState("networkidle");
    sizes[path] = Math.round(bytes / 1024);
    await context.close();
  }
  console.log("first-load JS (KB, compressed):", JSON.stringify(sizes));
  for (const [path, budget] of Object.entries(BUDGET_KB)) {
    expect(sizes[path], `${path} first-load JS`).toBeLessThanOrEqual(budget);
  }
});
