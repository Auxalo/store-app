import { expect, test } from "@playwright/test";

/**
 * The pharmacy address (plan §3.4): the same pages, with the pharmacy's name, manifest and kind of
 * shop. Any "pharmacy.…" host counts, so the tests use pharmacy.localhost (this machine too).
 */

test.afterEach(async ({ page }) => {
  await page.goto("about:blank").catch(() => undefined);
});

test("each address has its own manifest, name and suggested kind of shop", async ({
  page,
  baseURL,
}) => {
  const main = baseURL as string;
  const pharmacy = main.replace("//", "//pharmacy.");

  for (const [origin, brand, name, installed, type] of [
    [main, "Trade Hishab", "ট্রেড হিসাব", "Trade Hishab", "retail"],
    [
      pharmacy,
      "Trade Hishab Pharmacy",
      "ফার্মেসি হিসাব",
      "ফার্মেসি হিসাব",
      "pharmacy",
    ],
  ]) {
    await page.goto(`${origin}/login`);
    await expect(page.locator("header").getByText(name)).toBeVisible();
    await expect(page).toHaveTitle(brand);
    const manifest = await page.evaluate(async () => {
      const link = document.querySelector<HTMLLinkElement>(
        'link[rel="manifest"]',
      );
      return (await fetch(link?.href as string)).json();
    });
    expect(manifest.short_name).toBe(installed);
    expect(manifest.start_url).toBe("/");

    await page.goto(`${origin}/signup`);
    await expect(page.getByTestId(`signup-type-${type}`)).toBeChecked();
  }
});

test("a shop signed up on the pharmacy address is a pharmacy, and its owner can sign out and in there", async ({
  page,
  browser,
  baseURL,
}, testInfo) => {
  test.setTimeout(120_000);
  const pharmacy = (baseURL as string).replace("//", "//pharmacy.");
  const username = `host${Date.now()}${testInfo.project.name}`;
  await page.goto(`${pharmacy}/signup`);
  await page.getByLabel("দোকানের নাম").fill("রহিম ফার্মেসি");
  await page.getByLabel("আপনার নাম").fill("রহিম উদ্দিন");
  await page.getByLabel("মোবাইল নম্বর বা ইউজারনেম").fill(username);
  await page.getByLabel("ইমেইল").fill(`${username}@example.test`);
  await page.getByLabel("পাসওয়ার্ড").fill("password123");
  await page.getByRole("button", { name: "দোকান তৈরি করুন" }).click();
  await expect(page).toHaveURL(`${pharmacy}/settings/setup`);
  await page.getByTestId("setup-skip").click();
  await expect(page).toHaveURL(`${pharmacy}/dashboard`);
  await expect(page).toHaveTitle(/Trade Hishab Pharmacy/);
  const store = await page.evaluate(async () =>
    (await fetch("/api/stores/current")).json(),
  );
  expect(store.businessType).toBe("pharmacy");

  // The sign-in server accepts this address: signing out and in again from here works.
  const out = await page.evaluate(
    async () =>
      (
        await fetch("/api/auth/sign-out", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        })
      ).status,
  );
  expect(out).toBe(200);
  const again = await browser.newContext({ locale: "bn-BD" });
  const other = await again.newPage();
  await other.goto(`${pharmacy}/login`);
  await other.getByLabel("মোবাইল নম্বর বা ইউজারনেম").fill(username);
  await other.getByLabel("পাসওয়ার্ড").fill("password123");
  await other.getByRole("button", { name: "সাইন ইন", exact: true }).click();
  await expect(other).toHaveURL(`${pharmacy}/dashboard`);
  await other.goto("about:blank");
  await again.close();
});

test("the pharmacy's page about itself is readable on the main address too", async ({
  page,
}) => {
  await page.goto("/pharmacy-info");
  await expect(page.locator("h1").first()).toContainText("ফার্মেসি");
});
