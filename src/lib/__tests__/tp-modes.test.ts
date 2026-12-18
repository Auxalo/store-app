import { describe, expect, it } from "vitest";
import { levelPrice } from "../packs";
import {
  daysUntilDue,
  dueDateAfter,
  dueState,
  isBonusLine,
  landedCosts,
  landedLineFlags,
  linePurchasePrice,
  MAX_CREDIT_DAYS,
  parseCreditDays,
  purchaseLineBase,
  purchaseTotals,
} from "../purchase-math";
import { computeTotals } from "../sale-math";
import { isTpMode, tpModeOf, tpModeRate, tpUnitCost } from "../tp-modes";

// Plan §7.2: Product B (3 × 10, MRP ৳455 a box), 10 boxes + 1 free, 2% line discount.
const lineB = (unitCost: number) => ({
  qty: 10_000,
  freeQty: 1000,
  factor: 30,
  unitCost,
  discount: Math.round((unitCost * 10 * 200) / 10_000),
});

describe("TP input modes (plan §7.3)", () => {
  it("(a) TP typed: the §7.2 numbers exactly", () => {
    const unitCost = tpUnitCost("tp", 38_250);
    expect(unitCost).toBe(38_250);
    const line = lineB(unitCost);
    expect(line.discount).toBe(7650);
    const [landed] = landedCosts([line], 0);
    expect(landed).toBe(374_850);
    expect(purchaseLineBase(line)).toBe(330_000);
    expect(purchaseTotals([line], 0, 0).due).toBe(374_850);
  });

  it("(b) TP + VAT%: 38250 + 2.4% = 39168 (৳391.68)", () => {
    expect(tpUnitCost("tpVat", 38_250, 240)).toBe(39_168);
    expect(tpUnitCost("tpVat", 38_250, 0)).toBe(38_250);
    // Half a poisha rounds away from zero.
    expect(tpUnitCost("tpVat", 125, 1000)).toBe(138);
  });

  it("(c) MRP − x%: box MRP 45500 − 12% = 40040 (৳400.40)", () => {
    const boxMrp = levelPrice(45_500, 30, 30);
    expect(boxMrp).toBe(45_500);
    expect(tpUnitCost("mrpLess", boxMrp, 1200)).toBe(40_040);
    // The commission is capped below 100%: the cost never reaches 0.
    expect(tpUnitCost("mrpLess", 10_000, 10_000)).toBe(100);
  });

  it("never negative; supplier defaults", () => {
    expect(tpUnitCost("tp", -5)).toBe(0);
    expect(isTpMode("tpVat")).toBe(true);
    expect(isTpMode("x")).toBe(false);
    expect(tpModeOf(null)).toBe("tp");
    expect(tpModeOf({ tpMode: "mrpLess" })).toBe("mrpLess");
    const s = { tpMode: "tpVat" as const, vatBp: 240, commissionBp: 1200 };
    expect(tpModeRate("tpVat", s)).toBe(240);
    expect(tpModeRate("mrpLess", s)).toBe(1200);
    expect(tpModeRate("tp", s)).toBe(0);
    expect(tpModeRate("tpVat", {})).toBe(0);
  });
});

describe("extraCost (plan §7.1)", () => {
  it("shares and totals add up exactly; old purchases (extraCost 0) are identical", () => {
    const lines = [
      lineB(38_250),
      { qty: 3000, unitCost: 1001, discount: 7 },
      { qty: 0, freeQty: 2000, unitCost: 0 },
      { qty: 7000, unitCost: 333 },
    ];
    const plain = landedCosts(lines, 999);
    expect(landedCosts(lines, 999, 0)).toEqual(plain);
    expect(purchaseTotals(lines, 999, 5000, 0)).toEqual(
      purchaseTotals(lines, 999, 5000),
    );
    for (const extra of [1, 7, 1001, 33_333]) {
      const landed = landedCosts(lines, 999, extra);
      const totals = purchaseTotals(lines, 999, 5000, extra);
      expect(landed.reduce((a, b) => a + b, 0)).toBe(totals.total);
      expect(totals.total).toBe(
        computeTotals(
          lines.map((l) => ({
            qty: l.qty,
            unitPrice: l.unitCost,
            discount: l.discount ?? 0,
          })),
          999,
          0,
        ).total + extra,
      );
      expect(totals.due).toBe(totals.total - 5000);
      // The free line gets nothing (spread by value).
      expect(landed[2]).toBe(0);
    }
  });

  it("stays exact for huge amounts", () => {
    const lines = [
      { qty: 1_000_000_000, unitCost: 9_999_999 },
      { qty: 1_000_000_000, unitCost: 7_777_777 },
    ];
    const extra = 9_999_999_999;
    const landed = landedCosts(lines, 0, extra);
    expect(landed[0] + landed[1]).toBe(
      purchaseTotals(lines, 0, 0, extra).total,
    );
  });
});

describe("cross-product bonus (plan §7.1)", () => {
  const x = { qty: 10_000, unitCost: 10_000, factor: 10, mrp: 1200, mrpPer: 1 };
  const y = {
    qty: 0,
    freeQty: 1000,
    unitCost: 0,
    factor: 10,
    mrp: 600,
    mrpPer: 1,
    bonusForLine: 0,
  };
  const other = { qty: 1000, unitCost: 5000 };

  it("off by default: the free line comes in at 0", () => {
    expect(landedCosts([x, y, other], 0)).toEqual([100_000, 0, 5000]);
    expect(landedCosts([x, y, other], 0, 0, { moveBonusValue: false })).toEqual(
      [100_000, 0, 5000],
    );
  });

  it("on: the paid line's cost is shared with its free line by value at MRP, exactly", () => {
    // X: 100 tabs × ৳12 = 120000; Y: 10 tabs × ৳6 = 6000 → 100000 × 120/126, 100000 × 6/126.
    const landed = landedCosts([x, y, other], 0, 0, { moveBonusValue: true });
    expect(landed).toEqual([95_238, 4762, 5000]);
    expect(landed.reduce((a, b) => a + b, 0)).toBe(105_000);
    // With extra cost and a bill discount, the total is still exact.
    const withExtra = landedCosts([x, y, other], 1000, 777, {
      moveBonusValue: true,
    });
    expect(withExtra.reduce((a, b) => a + b, 0)).toBe(
      purchaseTotals([x, y, other], 1000, 0, 777).total,
    );
    // Totals never change.
    expect(purchaseTotals([x, y, other], 0, 0)).toEqual(
      purchaseTotals([x, other], 0, 0),
    );
  });

  it("by base quantity when an MRP is missing", () => {
    const yNoMrp = { ...y, mrp: undefined };
    expect(landedCosts([x, yNoMrp], 0, 0, { moveBonusValue: true })).toEqual([
      90_909, 9091,
    ]);
  });

  it("only a free-only line naming another, paid line is a bonus", () => {
    expect(isBonusLine([x, y], 1)).toBe(true);
    expect(isBonusLine([x, y], 0)).toBe(false);
    expect(isBonusLine([x, { ...y, bonusForLine: 1 }], 1)).toBe(false);
    expect(isBonusLine([x, { ...y, bonusForLine: 5 }], 1)).toBe(false);
    expect(isBonusLine([x, { ...y, qty: 1000, unitCost: 1 }], 1)).toBe(false);
    expect(isBonusLine([{ ...x, qty: 0 }, y], 1)).toBe(false);
    // Invalid bonus lines move nothing.
    expect(
      landedCosts([x, { ...y, bonusForLine: 7 }], 0, 0, {
        moveBonusValue: true,
      }),
    ).toEqual([100_000, 0]);
  });
});

describe("which lines keep their landed cost", () => {
  // A plain line (factor 1, nothing free, no batch) and a free line of an untracked product.
  const plain = { qty: 10_000, unitCost: 5000 };
  const free = { qty: 0, freeQty: 1000, unitCost: 0, bonusForLine: 0 };
  const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

  it("grocery: a plain line keeps its price paid, as before", () => {
    expect(landedLineFlags([plain, { qty: 2000, unitCost: 300 }])).toEqual([
      false,
      false,
    ]);
    expect(linePurchasePrice(plain, 50_000, false)).toBe(5000);
  });

  it("a moved bonus: both lines carry their share, and their prices add up to the total", () => {
    const lines = [plain, free];
    const options = { moveBonusValue: true };
    const landed = landedCosts(lines, 0, 0, options);
    expect(landed).toEqual([45_455, 4545]);
    const flags = landedLineFlags(lines, 0, options);
    expect(flags).toEqual([true, true]);
    // Each product's purchase price comes from its share, so stock value = what was paid.
    const prices = lines.map((l, i) =>
      linePurchasePrice(l, landed[i], flags[i]),
    );
    expect(prices).toEqual([4546, 4545]);
    expect(sum(landed)).toBe(purchaseTotals(lines, 0, 0).total);
    // Toggle off: nothing moved, the plain line is kept as before and the free line says nothing.
    expect(landedLineFlags(lines, 0, {})).toEqual([false, true]);
    expect(linePurchasePrice(free, 0, true)).toBeNull();
  });

  it("an extra cost reaches every line's landed cost and purchase price", () => {
    const lines = [plain, { qty: 2000, unitCost: 2500 }];
    const landed = landedCosts(lines, 0, 1100);
    expect(landed).toEqual([51_000, 5100]);
    const flags = landedLineFlags(lines, 1100);
    expect(flags).toEqual([true, true]);
    expect(linePurchasePrice(lines[0], landed[0], flags[0])).toBe(5100);
    expect(linePurchasePrice(lines[1], landed[1], flags[1])).toBe(2550);
  });
});

describe("due date (credit days)", () => {
  it("reads credit days typed in Bangla or ASCII digits", () => {
    expect(parseCreditDays("৩০")).toBe(30);
    expect(parseCreditDays("30")).toBe(30);
    expect(parseCreditDays("১,২০")).toBe(120);
    expect(parseCreditDays("")).toBeNull();
    expect(parseCreditDays("abc")).toBeNull();
    expect(parseCreditDays("99999")).toBe(MAX_CREDIT_DAYS);
  });

  it("counts days to the due date; overdue is negative", () => {
    expect(dueDateAfter("2026-12-28", 5)).toBe("2027-01-02");
    expect(daysUntilDue("2026-12-23", "2026-12-18")).toBe(5);
    expect(daysUntilDue("2026-12-15", "2026-12-18")).toBe(-3);
    expect(daysUntilDue(null, "2026-12-18")).toBeNull();
    expect(dueState({ dueDate: "2026-12-23", due: 100 }, "2026-12-18")).toBe(
      "upcoming",
    );
    expect(dueState({ dueDate: "2026-12-18", due: 100 }, "2026-12-18")).toBe(
      "today",
    );
    expect(dueState({ dueDate: "2026-12-01", due: 100 }, "2026-12-18")).toBe(
      "overdue",
    );
    expect(dueState({ dueDate: "2026-12-01", due: 0 }, "2026-12-18")).toBe(
      "none",
    );
  });
});
