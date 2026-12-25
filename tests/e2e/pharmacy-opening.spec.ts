import { expect, type Page, test } from "@playwright/test";
import { signUp } from "./helpers";

test.afterEach(async ({ page }) => {
  await page.goto("about:blank").catch(() => undefined);
});

/** ASCII digits → Bangla digits (the app shows Bangla digits in Bangla). */
const bn = (text: string) =>
  text.replace(/\d/g, (d) => "০১২৩৪৫৬৭৮৯"[Number(d)]);

async function becomePharmacy(page: Page) {
  await page.goto("/customize/business-type");
  const choice = page.getByTestId("business-type-pharmacy");
  await expect(choice).toBeEnabled();
  await choice.click();
  // (First the device saves the pharmacy screens.)
  await expect(choice).toHaveAttribute("aria-pressed", "true", {
    timeout: 60_000,
  });
}

/** "YYYY-MM" and "MM/YY" of the month `ahead` months after this one (in Dhaka). */
function monthAhead(ahead: number): { key: string; text: string } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Dhaka",
    year: "numeric",
    month: "2-digit",
  }).formatToParts(new Date());
  const year = Number(parts.find((p) => p.type === "year")?.value);
  const month = Number(parts.find((p) => p.type === "month")?.value);
  const index = year * 12 + (month - 1) + ahead;
  const y = Math.floor(index / 12);
  const m = String((index % 12) + 1).padStart(2, "0");
  return { key: `${y}-${m}`, text: `${m}/${String(y % 100).padStart(2, "0")}` };
}

test("pharmacy opening stock: paste rows from Excel, type one more, and see them on the expiry screen", async ({
  page,
}, testInfo) => {
  test.setTimeout(180_000);
  await signUp(
    page,
    `rxopen${Date.now()}${testInfo.project.name}`,
    "সেবা ফার্মেসি",
  );
  await becomePharmacy(page);

  // A medicine the shop already has (no stock yet).
  await page.goto("/products/new");
  await page.getByLabel("পণ্যের নাম").fill("এইস প্লাস");
  await page.getByTestId("f-stripSize").fill("10");
  await page.getByTestId("f-mrp").fill("25");
  await page.getByTestId("mrp-for").click();
  await page.getByRole("option", { name: "১ পাতা", exact: true }).click();
  await page.locator("#f-purchasePrice").fill("2");
  await page.getByRole("button", { name: "সংরক্ষণ" }).click();
  await expect(page).toHaveURL(/\/products$/);

  const soon = monthAhead(4);
  const later = monthAhead(6);

  // Opening stock: the same screen as a purchase, without a supplier or payment.
  await page.goto("/purchases/new");
  await page.getByTestId("mode-opening").click();
  await expect(page.getByTestId("pharmacy-grid")).toHaveAttribute(
    "data-mode",
    "opening",
  );
  await expect(page.getByTestId("supplier-button")).toHaveCount(0);

  // Two rows pasted from a spreadsheet (with its header row): both medicines are new to the shop.
  await page.getByTestId("opening-paste").click();
  const pasted = [
    ["name", "strip", "box", "batch", "expiry", "mrp", "qty", "cost"],
    ["Napa 500", "10", "200", "NP2401", soon.text, "12", "400", "10"],
    ["Seclo 20", "10", "", "SC77", later.text, "70", "60", "55"],
  ]
    .map((r) => r.join("\t"))
    .join("\n");
  await page.getByTestId("opening-paste-text").fill(pasted);
  await expect(page.getByTestId("opening-paste-problems")).toHaveCount(0);
  await page.getByTestId("opening-paste-add").click();
  await expect(page.getByTestId("opening-paste-dialog")).toBeHidden();
  await expect(page.getByTestId("purchase-line")).toHaveCount(2);

  // One more typed in: 3 strips of the medicine the shop already had.
  await page.getByTestId("purchase-search").fill("এইস");
  await page.getByTestId("product-results").getByRole("button").first().click();
  const typed = page
    .getByTestId("purchase-line")
    .filter({ hasText: "এইস প্লাস" });
  await typed.getByTestId("grid-qty").fill("3");
  await typed.getByTestId("grid-expiry").fill(soon.text);
  await typed.getByTestId("grid-batch").fill("AP9");
  await expect(page.getByTestId("purchase-line")).toHaveCount(3);

  await page.getByTestId("save-purchase").click();
  await expect(page).toHaveURL(/\/pharmacy\/expiry$/);

  // By month: Napa and Ace Plus expire in the first month, Seclo two months later.
  const soonBucket = page
    .getByTestId("expiry-bucket")
    .and(page.locator(`[data-key="${soon.key}"]`));
  await expect(soonBucket).toContainText(bn("2"));
  await soonBucket.click();
  const list = page.getByTestId("expiry-batches");
  await expect(list.getByTestId("expiry-batch")).toHaveCount(2);
  const napa = list.getByTestId("expiry-batch").filter({ hasText: "Napa 500" });
  await expect(napa).toContainText("NP2401");
  await expect(napa).toContainText(bn(soon.text));
  await expect(napa).toContainText(bn("2 বক্স")); // 400 tablets, 200 a box
  const ace = list.getByTestId("expiry-batch").filter({ hasText: "এইস প্লাস" });
  await expect(ace).toContainText("AP9");
  await expect(ace).toContainText(bn("3 পাতা"));

  await page
    .getByTestId("expiry-bucket")
    .and(page.locator(`[data-key="${later.key}"]`))
    .click();
  const seclo = page
    .getByTestId("expiry-batches")
    .getByTestId("expiry-batch")
    .filter({ hasText: "Seclo 20" });
  await expect(seclo).toContainText("SC77");
  await expect(seclo).toContainText(bn("6 পাতা")); // 60 tablets
});
