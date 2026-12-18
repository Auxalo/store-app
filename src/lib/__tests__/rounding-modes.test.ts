import { describe, expect, it } from "vitest";
import {
  cashRoundingSettingOf,
  DEFAULT_PHARMACY_POLICY,
  defaultDiscountBp,
  effectiveCashRounding,
  pharmacyPolicyOf,
  pharmacySwitchProblem,
} from "../business-type";
import { percentOf } from "../money";
import { lineTotal } from "../qty";
import { cashRounding, computeTotals, roundingFor } from "../sale-math";

describe("rounding modes", () => {
  it("nearest is today's rounding", () => {
    expect(cashRounding(509, 5)).toBe(cashRounding(509, 5, "nearest"));
    expect(cashRounding(71_278, 100, "nearest")).toBe(22);
    expect(cashRounding(14_408, 100, "nearest")).toBe(-8);
  });

  it("down always takes the odd amount off", () => {
    expect(cashRounding(71_278, 100, "down")).toBe(-78);
    expect(cashRounding(71_299, 100, "down")).toBe(-99);
    expect(cashRounding(71_200, 100, "down")).toBe(0);
    expect(Object.is(cashRounding(0, 100, "down"), 0)).toBe(true);
  });

  it("none and a step of 0 or 1 never round", () => {
    expect(cashRounding(71_278, 100, "none")).toBe(0);
    expect(cashRounding(71_278, 0, "down")).toBe(0);
    expect(cashRounding(71_278, 1, "nearestCapped", 0)).toBe(0);
  });

  it("nearestCapped rounds to the nearest unless that goes above the cap", () => {
    expect(cashRounding(71_278, 100, "nearestCapped", 71_278)).toBe(-78);
    expect(cashRounding(71_278, 100, "nearestCapped", 71_300)).toBe(22);
    expect(cashRounding(14_408, 100, "nearestCapped", 15_166)).toBe(-8);
  });

  it("example J: box + strip + 7 tablets is capped down to ৳712", () => {
    const lines = [
      { qty: 1000, unitPrice: 45_500, listPrice: 45_500, discount: 0 },
      { qty: 1000, unitPrice: 15_166, listPrice: 15_166, discount: 0 },
      { qty: 7000, unitPrice: 1516, listPrice: 1516, discount: 0 },
    ];
    const rounding = roundingFor(lines, 0, 100, true, "nearestCapped");
    expect(rounding).toBe(-78);
    expect(computeTotals(lines, 0, 0, 0, rounding).total).toBe(71_200);
  });

  it("example I: a strip at 5% off rounds to ৳144", () => {
    const discount = percentOf(lineTotal(15_166, 1000), 500);
    expect(discount).toBe(758);
    const lines = [
      { qty: 1000, unitPrice: 15_166, listPrice: 15_166, discount },
    ];
    const rounding = roundingFor(lines, 0, 100, true, "nearestCapped");
    expect(rounding).toBe(-8);
    expect(computeTotals(lines, 0, 0, 0, rounding).total).toBe(14_400);
  });

  it("the capped total never goes above what the lines are listed at", () => {
    for (let a = 0; a < 2000; a += 7) {
      const lines = [
        {
          qty: 1000,
          unitPrice: 10_000 + a,
          listPrice: 10_000 + a,
          discount: 0,
        },
        { qty: 3000, unitPrice: 1516, listPrice: 1516, discount: a % 90 },
      ];
      const cap = lines.reduce((n, l) => n + lineTotal(l.listPrice, l.qty), 0);
      const rounding = roundingFor(lines, a % 300, 100, true, "nearestCapped");
      const { total } = computeTotals(lines, a % 300, 0, 0, rounding);
      expect(total).toBeLessThanOrEqual(cap);
      expect(total % 100).toBe(0);
      expect(rounding).toBeGreaterThanOrEqual(-99);
      expect(rounding).toBeLessThanOrEqual(50);
    }
  });

  it("without a list price the cap is the price charged", () => {
    const lines = [{ qty: 1000, unitPrice: 12_360, discount: 0 }];
    expect(roundingFor(lines, 0, 100, true, "nearestCapped")).toBe(-60);
  });

  it("with tax added on top, the cap includes the tax on the listed prices", () => {
    // Listed 101.00, sold at 100.45, 15% added on top: 115.52 charged, 116.15 listed with its tax.
    // Rounding up to 116.00 stays under the listed value, so it is allowed.
    const lines = [
      {
        qty: 1000,
        unitPrice: 10_045,
        listPrice: 10_100,
        discount: 0,
        taxRate: 1500,
      },
    ];
    const charged = computeTotals(lines, 0, 0, 0, 0, false).total;
    expect(charged).toBe(11_552);
    expect(roundingFor(lines, 0, 100, false, "nearestCapped")).toBe(48);
    // Sold at the list price, rounding up would go above it: down instead.
    const full = [{ ...lines[0], unitPrice: 10_100, listPrice: 10_100 }];
    const total = computeTotals(full, 0, 0, 0, 0, false).total; // 116.15
    expect(roundingFor(full, 0, 100, false, "nearestCapped")).toBe(
      -(total % 100),
    );
  });
});

describe("which rounding a shop gets", () => {
  it("a retail shop keeps its currency's step", () => {
    expect(
      effectiveCashRounding({ businessType: "retail", currency: "EUR" }),
    ).toEqual({ mode: "nearest", step: 5 });
    expect(
      effectiveCashRounding({ businessType: "retail", currency: "BDT" }),
    ).toEqual({ mode: "nearest", step: 0 });
  });

  it("a pharmacy rounds to the taka, never above MRP", () => {
    expect(
      effectiveCashRounding({ businessType: "pharmacy", currency: "BDT" }),
    ).toEqual({ mode: "nearestCapped", step: 100 });
  });

  it("the shop's own setting wins; a broken one is ignored", () => {
    expect(
      effectiveCashRounding({
        setting: { mode: "down", step: 100 },
        businessType: "pharmacy",
        currency: "BDT",
      }),
    ).toEqual({ mode: "down", step: 100 });
    expect(cashRoundingSettingOf({ mode: "up", step: 100 })).toBeNull();
    expect(cashRoundingSettingOf({ mode: "down", step: 500 })).toBeNull();
  });
});

describe("pharmacy rules", () => {
  it("needs taka and tax inside the prices", () => {
    const off = { enabled: false, inclusive: false };
    expect(pharmacySwitchProblem({ currency: "BDT", tax: off })).toBeNull();
    expect(
      pharmacySwitchProblem({
        currency: "BDT",
        tax: { enabled: true, inclusive: true },
      }),
    ).toBeNull();
    expect(
      pharmacySwitchProblem({
        currency: "BDT",
        tax: { enabled: true, inclusive: false },
      }),
    ).toBe("pharmacyNeedsInclusiveTax");
    expect(pharmacySwitchProblem({ currency: "EUR", tax: off })).toBe(
      "pharmacyNeedsTaka",
    );
  });

  it("the default discount is capped by the product", () => {
    const policy = pharmacyPolicyOf({ defaultDiscountBp: 500 });
    expect(policy).toEqual({
      ...DEFAULT_PHARMACY_POLICY,
      defaultDiscountBp: 500,
      receiptShowBatch: true,
    });
    expect(defaultDiscountBp(policy, {})).toBe(500);
    expect(defaultDiscountBp(policy, { maxDiscountBp: null })).toBe(500);
    expect(defaultDiscountBp(policy, { maxDiscountBp: 0 })).toBe(0);
    expect(defaultDiscountBp(policy, { maxDiscountBp: 300 })).toBe(300);
    expect(pharmacyPolicyOf("junk")).toEqual(DEFAULT_PHARMACY_POLICY);
    expect(DEFAULT_PHARMACY_POLICY).toMatchObject({
      defaultDiscountBp: 0,
      receiptShowBatch: true,
    });
  });
});
