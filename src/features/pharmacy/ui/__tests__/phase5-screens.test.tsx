// @vitest-environment jsdom
import "fake-indexeddb/auto";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import core from "@/i18n/messages/en.json";
import pharmacy from "@/i18n/messages/en.pharmacy.json";
import type { CatalogReviewRow } from "@/lib/catalog-review";
import { turnoverVsVat } from "@/lib/turnover-vat";
import { usePreferences } from "@/stores/preferences";
import { getCatalogDb } from "../../catalog/db";
import type { CatalogHit } from "../../catalog/search";
import { CatalogMisses } from "../catalog-misses";
import { CatalogReviewScreen } from "../catalog-review-screen";
import { SimilarNote } from "../catalog-ui";
import { TurnoverTable } from "../turnover-table";

const run = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => ({})));
vi.mock("@/data/hooks", () => ({ useCommand: () => run }));
vi.mock("@/hooks/use-batches", () => ({
  loadProductsOf: async (ids: string[]) =>
    new Map(ids.map((id) => [id, { id, name: id, version: 7 }])),
}));
const row = (over: Partial<CatalogReviewRow>): CatalogReviewRow => ({
  productId: "p1",
  name: "Herbal X",
  nameBn: "",
  stock: 5000,
  kinds: ["custom"],
  catalogId: null,
  generic: "",
  company: "",
  createdAt: "2026-12-01T00:00:00.000Z",
  createdBy: "u1",
  ...over,
});
vi.mock("@/reports/use-pharmacy-info", () => ({
  useCatalogReview: () => [
    row({}),
    row({
      productId: "p2",
      name: "Napa 500",
      kinds: ["quickAdd"],
      catalogId: "i-napa",
    }),
  ],
}));
vi.mock("../link-dialog", () => ({
  LinkDialog: ({ product }: { product: { id: string } }) => (
    <p data-testid="linking">{product.id}</p>
  ),
}));
vi.mock("../rebase-dialog", () => ({ RebaseDialog: () => null }));

const en = { ...core, ...pharmacy };
usePreferences.getState().setLocale("en");
const show = (node: React.ReactNode) =>
  render(
    <NextIntlClientProvider locale="en" messages={en} timeZone="Asia/Dhaka">
      {node}
    </NextIntlClientProvider>,
  );
afterEach(() => {
  cleanup();
  run.mockClear();
});

describe("medicines to check", () => {
  it("approves each for its own reason, against the product as it is now", async () => {
    show(<CatalogReviewScreen />);
    const [custom, quick] = screen.getAllByTestId("review-approve");
    await act(async () => fireEvent.click(custom));
    await act(async () => fireEvent.click(quick));
    expect(run.mock.calls).toEqual([
      [
        "medicine.update",
        { id: "p1", pharmacy: { customOk: true } },
        { baseVersion: 7 },
      ],
      [
        "medicine.update",
        { id: "p2", pharmacy: { review: false } },
        { baseVersion: 7 },
      ],
    ]);
  });

  it("offers a link only to a medicine without one", async () => {
    show(<CatalogReviewScreen />);
    const links = screen.getAllByTestId("review-link");
    expect(links).toHaveLength(1);
    await act(async () => fireEvent.click(links[0]));
    expect(screen.getByTestId("linking").textContent).toBe("p1");
  });
});

describe("turnover next to the VAT line", () => {
  it("shows where the shop stands, this month first and marked as not over", () => {
    show(
      <TurnoverTable
        report={turnoverVsVat({
          today: "2026-12-25",
          months: [
            { month: "2026-11", turnover: 42_00_000_00 },
            { month: "2026-12", turnover: 1_00_000_00 },
          ],
        })}
      />,
    );
    expect(screen.getByTestId("turnover-state").dataset.state).toBe("near");
    const last12 = screen.getByTestId("turnover-last12").textContent;
    expect(last12).toContain("৳43,00,000");
    expect(last12).toContain("86% of ৳50,00,000");
    const rows = screen.getAllByTestId("turnover-row");
    expect(rows).toHaveLength(12);
    expect(rows[0].dataset.month).toBe("2026-12");
    expect(rows[0].textContent).toContain(en.pharmacy.turnover.partial);
    expect(rows[1].textContent).not.toContain(en.pharmacy.turnover.partial);
  });
});

describe("the catalog's search helpers", () => {
  it("says so when results only sound alike", () => {
    const hit = (stage: CatalogHit["stage"]) => [{ stage } as CatalogHit];
    const { rerender } = show(<SimilarNote hits={hit("exact")} />);
    expect(screen.queryByTestId("catalog-similar")).toBeNull();
    rerender(
      <NextIntlClientProvider locale="en" messages={en} timeZone="Asia/Dhaka">
        <SimilarNote hits={hit("phonetic")} />
      </NextIntlClientProvider>,
    );
    expect(screen.getByTestId("catalog-similar")).toBeTruthy();
  });

  it("lists the searches that found nothing, and clears them", async () => {
    await getCatalogDb().meta.put({
      key: "misses",
      value: [{ q: "xylomet", n: 3, at: Date.parse("2026-12-20") }],
    });
    show(<CatalogMisses />);
    const miss = await screen.findByTestId("catalog-miss");
    expect(miss.textContent).toContain("xylomet");
    expect(miss.textContent).toContain("3 times");
    fireEvent.click(screen.getByTestId("catalog-misses-clear"));
    await screen.findByText(en.pharmacy.catalog.missEmpty);
  });
});
