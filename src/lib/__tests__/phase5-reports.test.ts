import { describe, expect, it } from "vitest";
import { addCatalogMiss, CATALOG_MISS_LOG_MAX } from "../catalog-miss-log";
import {
  approveReview,
  catalogReviewKinds,
  catalogReviewRows,
} from "../catalog-review";
import {
  addMonths,
  turnoverFrom,
  turnoverVsVat,
  VAT_LINE_YEARLY,
} from "../turnover-vat";

const taka = (n: number) => n * 100;

describe("turnover vs the VAT line", () => {
  const today = "2026-12-25";

  it("moves months across years", () => {
    expect(addMonths("2026-01", -1)).toBe("2025-12");
    expect(addMonths("2026-12", 1)).toBe("2027-01");
    expect(addMonths("2026-12", -12)).toBe("2025-12");
    expect(turnoverFrom(today)).toBe("2025-02");
  });

  it("adds up the last 12 months, the fiscal year and what is left", () => {
    const months = Array.from({ length: 24 }, (_, i) => ({
      month: addMonths("2026-12", -i),
      turnover: taka(3_00_000),
    }));
    const r = turnoverVsVat({ months, today });
    expect(r.line).toBe(VAT_LINE_YEARLY);
    expect(r.line).toBe(taka(50_00_000));
    expect(r.rows).toHaveLength(12);
    expect(r.rows[0]).toMatchObject({
      month: "2026-01",
      last12: taka(36_00_000),
      shareBp: 7200,
      partial: false,
    });
    expect(r.rows[11]).toMatchObject({ month: "2026-12", partial: true });
    expect(r.last12).toBe(taka(36_00_000));
    expect(r.last12Bp).toBe(7200);
    expect(r.left).toBe(taka(14_00_000));
    expect(r.fiscalYear).toEqual({
      from: "2026-07",
      to: "2027-06",
      turnover: taka(18_00_000),
    });
    expect(r.yearlyPace).toBe(taka(36_00_000));
    expect(r.state).toBe("below");
  });

  it("near from 80%, over only above the line", () => {
    const at = (n: number) =>
      turnoverVsVat({
        months: [{ month: "2026-12", turnover: taka(n) }],
        today,
      });
    expect(at(39_99_000).state).toBe("below");
    expect(at(40_00_000).state).toBe("near");
    expect(at(50_00_000).state).toBe("near");
    expect(at(50_00_001).state).toBe("over");
    expect(at(60_00_000).left).toBe(0);
  });

  it("a new shop: the pace of its full months; the fiscal year before July", () => {
    const r = turnoverVsVat({
      months: [
        { month: "2026-04", turnover: taka(5_00_000) },
        { month: "2026-05", turnover: taka(4_00_000) },
        { month: "2026-05", turnover: taka(3_00_000) },
        { month: "2026-06", turnover: taka(1) },
        { month: "2026-07", turnover: taka(9_99_999) },
      ],
      today: "2026-06-02",
    });
    expect(r.yearlyPace).toBe(taka(72_00_000));
    expect(r.last12).toBe(taka(12_00_001));
    expect(r.fiscalYear.from).toBe("2025-07");
    const empty = turnoverVsVat({ months: [], today });
    expect(empty).toMatchObject({
      last12: 0,
      yearlyPace: null,
      state: "below",
    });
  });
});

describe("the not-in-catalog review", () => {
  const product = (id: string, extra = {}) => ({
    id,
    name: id,
    stock: 1000,
    isActive: true,
    ...extra,
  });

  it("custom and quick-added medicines, newest first; the rest left out", () => {
    const rows = catalogReviewRows(
      [
        product("custom"),
        product("quick"),
        product("linked"),
        product("checked"),
        product("soap"),
        product("gone", { deletedAt: "2026-01-01" }),
        product("replaced", { replacedBy: "quick" }),
        product("hidden", { isActive: false }),
      ],
      [
        { productId: "custom", catalogId: null, createdAt: "2026-01-01" },
        {
          productId: "quick",
          catalogId: "m1",
          review: true,
          createdAt: "2026-02-01",
        },
        { productId: "linked", catalogId: "m2" },
        { productId: "checked", catalogId: null, customOk: true },
        { productId: "gone", catalogId: null },
        { productId: "replaced", catalogId: null },
        { productId: "hidden", catalogId: null },
        { productId: "unknown", catalogId: null },
      ],
    );
    expect(rows.map((r) => [r.productId, r.kinds])).toEqual([
      ["quick", ["quickAdd"]],
      ["custom", ["custom"]],
    ]);
  });

  it("approving takes it off the list", () => {
    for (const ph of [
      { catalogId: null },
      { catalogId: null, review: true },
      { catalogId: "m1", review: true },
    ]) {
      const kinds = catalogReviewKinds(ph);
      expect(kinds.length).toBeGreaterThan(0);
      expect(
        catalogReviewKinds({ ...ph, ...approveReview({ kinds }) }),
      ).toEqual([]);
    }
  });
});

describe("the miss log", () => {
  it("counts repeats and keeps a word typed letter by letter once", () => {
    let log = addCatalogMiss([], "xyl", 1000);
    log = addCatalogMiss(log, "Xylo", 2000);
    log = addCatalogMiss(log, "xylom", 3000);
    expect(log).toEqual([{ q: "xylom", n: 1, at: 3000 }]);
    log = addCatalogMiss(log, "abc", 60_000);
    log = addCatalogMiss(log, "xylom ", 120_000);
    expect(log).toEqual([
      { q: "xylom", n: 2, at: 120_000 },
      { q: "abc", n: 1, at: 60_000 },
    ]);
    // Later, a longer word is another search; a letter is none.
    expect(addCatalogMiss(log, "xylometa", 999_000)).toHaveLength(3);
    expect(addCatalogMiss(log, "x", 999_000)).toEqual(log);
    // Typing on past a word searched before keeps that word's earlier count.
    expect(addCatalogMiss(log, "xylometa", 121_000).slice(0, 2)).toEqual([
      { q: "xylometa", n: 1, at: 121_000 },
      { q: "xylom", n: 1, at: 120_000 },
    ]);
  });

  it("taking a word back letter by letter keeps the whole word", () => {
    let log = addCatalogMiss([], "abc", 0);
    ["xylo", "xylom", "xylome", "xylomet"].forEach((q, i) => {
      log = addCatalogMiss(log, q, 60_000 + i * 200);
    });
    const typed = log;
    ["xylome", "xylom", "xylo", "xy"].forEach((q, i) => {
      log = addCatalogMiss(log, q, 61_000 + i * 200);
    });
    expect(log).toEqual(typed);
    expect(log.map((m) => m.q)).toEqual(["xylomet", "abc"]);
    // Later, the shorter word is a search of its own.
    expect(addCatalogMiss(log, "xylo", 120_000)[0].q).toBe("xylo");
  });

  it("keeps the last 200", () => {
    let log = addCatalogMiss([], "first", 0);
    for (let i = 0; i < CATALOG_MISS_LOG_MAX; i++)
      log = addCatalogMiss(log, `word ${i} x`, (i + 1) * 60_000);
    expect(log).toHaveLength(CATALOG_MISS_LOG_MAX);
    expect(log.some((m) => m.q === "first")).toBe(false);
  });
});
