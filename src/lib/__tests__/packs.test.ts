import { describe, expect, it } from "vitest";
import {
  aboveMrp,
  costFor,
  defaultLevelFactor,
  derivedSellingPrice,
  formatPackQty,
  hasPharmacyFields,
  levelPrice,
  levelsOf,
  listPriceFor,
  mayHaveLevels,
  mrpProblem,
  packProblem,
  saleListPrice,
  stockQty,
} from "../packs";
import { qtyByProduct } from "../sale-math";

// Example B of the plan: 3 strips of 10 tablets in a box.
const box3x10 = {
  unit: "tab",
  packs: [
    { unit: "strip", base: 10 },
    { unit: "box", base: 30 },
  ],
};
const BN = "০১২৩৪৫৬৭৮৯";
const bnDigits = (n: number) =>
  String(n).replace(/\d/g, (d) => BN[Number(d)] ?? d);

describe("prices per level from the printed MRP", () => {
  it.each([
    // [mrp, mrpPer, tab, strip, box]
    [45_500, 30, 1516, 15_166, 45_500],
    [45_000, 30, 1500, 15_000, 45_000],
  ])("box %i for %i tablets", (mrp, mrpPer, tab, strip, box) => {
    expect(levelPrice(mrp, mrpPer, 1)).toBe(tab);
    expect(levelPrice(mrp, mrpPer, 10)).toBe(strip);
    expect(levelPrice(mrp, mrpPer, 30)).toBe(box);
  });

  it("Napa: MRP per tablet, strip of 10, box of 510", () => {
    expect(levelPrice(120, 1, 1)).toBe(120);
    expect(levelPrice(120, 1, 10)).toBe(1200);
    expect(levelPrice(120, 1, 510)).toBe(61_200);
  });

  it("no mix of levels that makes up the MRP's quantity ever costs more than the MRP", () => {
    for (const mrp of [1, 99, 120, 45_500, 45_001, 99_999, 123_457]) {
      for (const [mrpPer, bases] of [
        [30, [1, 10, 30]],
        [100, [1, 10, 100]],
        [10, [1, 10]],
        [14, [1, 14]],
        [7, [1, 7]],
      ] as const) {
        const [small, mid] = bases;
        // Every count of the middle level, the rest in the smallest.
        for (let m = 0; m * mid <= mrpPer; m++) {
          const rest = mrpPer - m * mid;
          const cost =
            m * levelPrice(mrp, mrpPer, mid) +
            (rest / small) * levelPrice(mrp, mrpPer, small);
          expect(cost).toBeLessThanOrEqual(mrp);
        }
      }
    }
  });

  it("a product with an MRP lists each level from it; without one, by its selling price", () => {
    const med = { sellingPrice: 1516, mrp: 45_500, mrpPer: 30 };
    expect(listPriceFor(med, 1)).toBe(1516);
    expect(listPriceFor(med, 10)).toBe(15_166);
    expect(listPriceFor(med, 30)).toBe(45_500);
    expect(listPriceFor({ sellingPrice: 2500 }, 1)).toBe(2500);
    expect(listPriceFor({ sellingPrice: 2500, mrp: null }, 12)).toBe(30_000);
    expect(costFor({ purchasePrice: 1200 }, 10)).toBe(12_000);
    expect(derivedSellingPrice(med)).toBe(1516);
    expect(derivedSellingPrice({ mrp: null })).toBeNull();
  });
});

describe("levels and stock", () => {
  it("lists the base unit first, then the packs", () => {
    expect(levelsOf(box3x10)).toEqual([
      { unit: "tab", base: 1 },
      { unit: "strip", base: 10 },
      { unit: "box", base: 30 },
    ]);
    expect(levelsOf({ unit: "pcs" })).toEqual([{ unit: "pcs", base: 1 }]);
  });

  it("starts a line in strips when there are strips, else the base unit", () => {
    expect(defaultLevelFactor(box3x10)).toBe(10);
    expect(defaultLevelFactor({ packs: [{ unit: "box", base: 5 }] })).toBe(1);
    expect(defaultLevelFactor({})).toBe(1);
  });

  it("moves stock by qty × factor, and lines without a factor as before", () => {
    expect(stockQty({ qty: 2000, factor: 10 })).toBe(20_000);
    expect(stockQty({ qty: 1500 })).toBe(1500);
    expect(
      qtyByProduct([
        { productId: "a", qty: 1000, factor: 10 },
        { productId: "a", qty: 3000 },
        { productId: "b", qty: 1250 },
      ]),
    ).toEqual(
      new Map([
        ["a", 13_000],
        ["b", 1250],
      ]),
    );
  });
});

describe("stock read in the product's levels", () => {
  const levels = levelsOf({
    unit: "tab",
    packs: [
      { unit: "strip", base: 10 },
      { unit: "box", base: 100 },
    ],
  });
  const en = (code: string) => code;
  const bn = (code: string) =>
    ({ tab: "ট্যাব", strip: "পাতা", box: "বক্স" })[code] ?? code;

  it("shows the biggest level first", () => {
    expect(formatPackQty(476_000, levels, en, String)).toBe(
      "4 box 7 strip 6 tab",
    );
    expect(formatPackQty(500_000, levels, en, String)).toBe("5 box");
    expect(formatPackQty(6000, levels, en, String)).toBe("6 tab");
  });

  it("reads in Bangla with Bangla numerals", () => {
    expect(formatPackQty(476_000, levels, bn, bnDigits)).toBe(
      "৪ বক্স ৭ পাতা ৬ ট্যাব",
    );
  });

  it("zero, a part of a unit, and below zero", () => {
    expect(formatPackQty(0, levels, en, String)).toBe("0 tab");
    expect(formatPackQty(10_500, levels, en, String)).toBe("1 strip 0.5 tab");
    expect(formatPackQty(-12_000, levels, en, String)).toBe("-1 strip 2 tab");
  });

  it("a product without packs shows its own unit", () => {
    expect(formatPackQty(2500, levelsOf({ unit: "kg" }), en, String)).toBe(
      "2.5 kg",
    );
  });
});

describe("what makes packs or an MRP wrong", () => {
  it("accepts strips and boxes that are multiples of each other", () => {
    expect(packProblem("tab", box3x10.packs)).toBeNull();
    expect(packProblem("tab", undefined)).toBeNull();
    expect(packProblem("tab", [])).toBeNull();
  });

  it.each([
    [
      [
        { unit: "strip", base: 10 },
        { unit: "box", base: 100 },
        { unit: "pot", base: 1000 },
      ],
      "packTooMany",
    ],
    [[{ unit: "strip", base: 1 }], "packBase"],
    [[{ unit: "strip", base: 2.5 }], "packBase"],
    [
      [
        { unit: "box", base: 100 },
        { unit: "strip", base: 10 },
      ],
      "packOrder",
    ],
    [
      [
        { unit: "strip", base: 10 },
        { unit: "box", base: 25 },
      ],
      "packMultiple",
    ],
    [
      [
        { unit: "strip", base: 10 },
        { unit: "strip", base: 20 },
      ],
      "packUnit",
    ],
    [[{ unit: "tab", base: 10 }], "packUnit"],
  ])("%j → %s", (packs, problem) => {
    expect(packProblem("tab", packs)).toBe(problem);
  });

  it("every level must be counted in whole numbers", () => {
    const decimals = (code: string) => (code === "kg" ? 3 : 0);
    expect(packProblem("kg", [{ unit: "box", base: 10 }], decimals)).toBe(
      "packWhole",
    );
    expect(packProblem("tab", [{ unit: "kg", base: 10 }], decimals)).toBe(
      "packWhole",
    );
  });

  it("an MRP is printed for at most the biggest level", () => {
    expect(mrpProblem({ mrp: 45_500, mrpPer: 30, ...box3x10 })).toBeNull();
    expect(mrpProblem({ mrp: 45_500, mrpPer: 60, ...box3x10 })).toBe("mrpPer");
    expect(mrpProblem({ mrp: 8500, mrpPer: 1 })).toBeNull();
    expect(mrpProblem({ mrp: 8500, mrpPer: 2 })).toBe("mrpPer");
    expect(mrpProblem({ mrp: null })).toBeNull();
  });
});

describe("which products show the pack builder in any shop", () => {
  it("one with packs or an MRP; a plain grocery product does not", () => {
    expect(hasPharmacyFields(undefined)).toBe(false);
    expect(hasPharmacyFields({})).toBe(false);
    expect(hasPharmacyFields({ packs: [], mrp: null })).toBe(false);
    expect(hasPharmacyFields({ packs: [{ unit: "strip", base: 10 }] })).toBe(
      true,
    );
    // A syrup bottle: an MRP, no packs.
    expect(hasPharmacyFields({ mrp: 8_500 })).toBe(true);
  });
});

describe("where levels can matter", () => {
  it("only in a pharmacy, or on a line already sold in a pack", () => {
    expect(mayHaveLevels("retail", {})).toBe(false);
    expect(mayHaveLevels("retail", { factor: 1 })).toBe(false);
    expect(mayHaveLevels("retail", { factor: 10 })).toBe(true);
    expect(mayHaveLevels("pharmacy", { factor: 1 })).toBe(true);
  });
});

describe("the list price the server gives a sale line", () => {
  const product = {
    sellingPrice: 1516,
    mrp: 45_500,
    mrpPer: 30,
    previousMrp: 48_000,
    previousMrpPer: 30,
    mrpChangedAt: "2026-12-01T10:00:00.000Z",
  };
  const ref = (mrp: number) => ({ batchId: null, mrp, mrpPer: 30 });

  it("is the level price of the current MRP", () => {
    expect(
      saleListPrice(
        product,
        { factor: 10, priceRef: ref(45_500) },
        "2026-12-02T00:00:00.000Z",
      ),
    ).toBe(15_166);
  });

  it("honours the old MRP on a sale rung up before the owner changed it", () => {
    expect(
      saleListPrice(
        product,
        { factor: 10, priceRef: ref(48_000) },
        "2026-12-01T09:00:00.000Z",
      ),
    ).toBe(16_000);
  });

  it("uses the current MRP for an old MRP after the change, or an unknown one", () => {
    expect(
      saleListPrice(
        product,
        { factor: 10, priceRef: ref(48_000) },
        "2026-12-01T11:00:00.000Z",
      ),
    ).toBe(15_166);
    expect(
      saleListPrice(
        product,
        { factor: 10, priceRef: ref(99_000) },
        "2026-12-01T11:00:00.000Z",
      ),
    ).toBe(15_166);
    expect(saleListPrice(product, { factor: 30 }, "2026-12-01")).toBe(45_500);
  });

  it("honours the old MRP after the owner removed it, on a sale rung up before", () => {
    const removed = {
      sellingPrice: 1516,
      mrp: null,
      mrpPer: null,
      previousMrp: 45_500,
      previousMrpPer: 30,
      mrpChangedAt: "2026-12-01T10:00:00.000Z",
    };
    // Not 1516 × 10 = 15160: the strip keeps its MRP level price.
    expect(
      saleListPrice(
        removed,
        { factor: 10, priceRef: ref(45_500) },
        "2026-12-01T09:00:00.000Z",
      ),
    ).toBe(15_166);
    // Rung up after the removal: the selling price.
    expect(
      saleListPrice(
        removed,
        { factor: 10, priceRef: ref(45_500) },
        "2026-12-01T11:00:00.000Z",
      ),
    ).toBe(15_160);
  });

  it("is the selling price times the level for a product without an MRP", () => {
    expect(
      saleListPrice({ sellingPrice: 2500 }, { factor: 6 }, "2026-12-01"),
    ).toBe(15_000);
    expect(saleListPrice({ sellingPrice: 2500 }, {}, "2026-12-01")).toBe(2500);
  });

  it("a line priced above its own MRP is a contradiction; at or below it is not", () => {
    const line = { factor: 10, priceRef: ref(45_500) };
    expect(aboveMrp({ ...line, unitPrice: 15_167 })).toBe(true);
    expect(aboveMrp({ ...line, unitPrice: 15_166 })).toBe(false);
    expect(aboveMrp({ ...line, unitPrice: 14_000 })).toBe(false);
    expect(aboveMrp({ unitPrice: 99_999 })).toBe(false);
  });
});
