import { describe, expect, it } from "vitest";
import { DEFAULT_PHARMACY_POLICY } from "../business-type";
import {
  allowedDiscountBp,
  belowCost,
  billPercentShares,
  capApplies,
  capCheck,
  cappedBp,
  customerBpAtSale,
  customerBpOf,
  lineCapBp,
  lineDefaultBp,
  marginBp,
  mayEditCustomerDiscount,
} from "../discount-cap";

const policy = {
  ...DEFAULT_PHARMACY_POLICY,
  companyMaxDiscountBp: { co_novo: 0, co_sq: 500 },
};

/** A line of `taka` taka listed, 1 unit. */
const line = (taka: number, discount = 0, unitPrice = taka * 100) => ({
  qty: 1000,
  listPrice: taka * 100,
  unitPrice,
  discount,
});

describe("who the caps apply to", () => {
  it("cashiers are capped; managers and owners are not", () => {
    expect(capApplies("cashier")).toBe(true);
    expect(capApplies("manager")).toBe(false);
    expect(capApplies("owner")).toBe(false);
    expect(capApplies(undefined)).toBe(true);
    expect(mayEditCustomerDiscount("cashier")).toBe(false);
    expect(mayEditCustomerDiscount("manager")).toBe(true);
  });
});

describe("line caps", () => {
  it("the lower of the product's own limit and its company's cap", () => {
    expect(lineCapBp({}, policy)).toBeNull();
    expect(lineCapBp({ maxDiscountBp: null }, policy)).toBeNull();
    expect(lineCapBp({ maxDiscountBp: 0 }, policy)).toBe(0);
    expect(lineCapBp({ companyId: "co_sq" }, policy)).toBe(500);
    expect(lineCapBp({ companyId: "co_sq", maxDiscountBp: 300 }, policy)).toBe(
      300,
    );
    expect(lineCapBp({ companyId: "co_sq", maxDiscountBp: 800 }, policy)).toBe(
      500,
    );
    expect(lineCapBp({ companyId: "co_novo" }, policy)).toBe(0);
    expect(lineCapBp({ companyId: "co_other" }, policy)).toBeNull();
    expect(cappedBp(1200, null)).toBe(1200);
    expect(cappedBp(1200, 500)).toBe(500);
  });

  it("default share: the customer's replaces the shop's, both within the cap", () => {
    const shop = { ...policy, defaultDiscountBp: 300 };
    expect(lineDefaultBp(shop, {})).toEqual({ bp: 300, source: "default" });
    expect(lineDefaultBp(shop, {}, 1200)).toEqual({
      bp: 1200,
      source: "customer",
    });
    // Insulin / baby formula: maxDiscountBp 0 stays per product.
    expect(lineDefaultBp(shop, { maxDiscountBp: 0 }, 1200)).toEqual({
      bp: 0,
      source: "customer",
    });
    expect(lineDefaultBp(shop, { companyId: "co_sq" }, 1200).bp).toBe(500);
    expect(lineDefaultBp(shop, {}, 0)).toEqual({ bp: 300, source: "default" });
    expect(customerBpOf(1.5)).toBeNull();
    expect(customerBpOf(10_001)).toBeNull();
  });

  it("the bill % button: eligible lines only, each capped", () => {
    expect(
      billPercentShares([{ capBp: null }, { capBp: 0 }, { capBp: 500 }], 1000),
    ).toEqual([1000, 0, 500]);
  });
});

describe("cashier cap on a bill", () => {
  it("a customer at 12% sells through a cashier capped at 10%", () => {
    const allowed = allowedDiscountBp({
      cashierMaxDiscountBp: 1000,
      defaultDiscountBp: 0,
      customerBp: 1200,
    });
    expect(allowed).toBe(1200);
    // ৳100 + ৳33.33 lines, 12% each (rounded per line).
    const lines = [
      { qty: 1000, listPrice: 10_000, unitPrice: 10_000, discount: 1200 },
      { qty: 1000, listPrice: 3333, unitPrice: 3333, discount: 400 },
    ];
    expect(capCheck(lines, 0, allowed).ok).toBe(true);
  });

  it("a plain 12% from a cashier capped at 10% needs a manager", () => {
    const allowed = allowedDiscountBp({
      cashierMaxDiscountBp: 1000,
      defaultDiscountBp: 0,
    });
    const result = capCheck([line(100, 1200)], 0, allowed);
    expect(result).toEqual({ ok: false, given: 1200, limit: 1001, over: 199 });
    expect(capCheck([line(100, 1000)], 0, allowed).ok).toBe(true);
  });

  it("price cuts and the bill discount count; raised prices do not", () => {
    // ৳100 listed sold at ৳95, plus ৳6 off the bill = ৳11 > ৳10 + 1 poisha.
    expect(capCheck([line(100, 0, 9500)], 600, 1000).ok).toBe(false);
    expect(capCheck([line(100, 0, 9500)], 500, 1000).ok).toBe(true);
    expect(capCheck([line(100, 0, 11_000)], 1000, 1000).ok).toBe(true);
  });

  it("one poisha of slack per line absorbs rounding", () => {
    // Three ৳0.35 lines at 10%: 3.5 → 4 poisha each, 12 in all; 10% of 105 = 10.5 → 11, +3.
    const lines = [1, 2, 3].map(() => ({
      qty: 1000,
      listPrice: 35,
      unitPrice: 35,
      discount: 4,
    }));
    expect(capCheck(lines, 0, 1000)).toMatchObject({ ok: true, limit: 14 });
  });

  it("a clearance nobody applied is not room for another line's discount", () => {
    // Two ৳1,000 lines, a cashier at 5%: the first may go 50% off but is given 1%, the second 50%.
    const under = { ...line(1000, 1000), exemptBp: 5000 };
    const over = line(1000, 50_000);
    expect(capCheck([under, over], 0, 500)).toEqual({
      ok: false,
      given: 51_000,
      limit: 10_002,
      over: 40_998,
    });
    // The clearance itself never needs a PIN, whole or in part, with 5% on the other line.
    for (const given of [50_000, 30_000, 1000])
      expect(
        capCheck(
          [{ ...line(1000, given), exemptBp: 5000 }, line(1000, 5000)],
          0,
          500,
        ).ok,
      ).toBe(true);
  });

  it("the shop's default counts as policy", () => {
    expect(
      allowedDiscountBp({ cashierMaxDiscountBp: 500, defaultDiscountBp: 800 }),
    ).toBe(800);
  });
});

describe("below cost and margin", () => {
  it("red only when the line comes to less than it cost", () => {
    expect(
      belowCost({ qty: 2000, unitPrice: 1000, discount: 300, unitCost: 900 }),
    ).toBe(true);
    expect(
      belowCost({ qty: 2000, unitPrice: 1000, discount: 200, unitCost: 900 }),
    ).toBe(false);
    expect(
      belowCost({ qty: 2000, unitPrice: 1000, discount: 2000, unitCost: 0 }),
    ).toBe(false);
  });

  it("margin in bp of the price", () => {
    expect(marginBp(1000, 800)).toBe(2000);
    expect(marginBp(0, 800)).toBeNull();
    expect(marginBp(1000, 1100)).toBe(-1000);
  });
});

describe("the customer's share a phone's sale is judged by", () => {
  const at = "2026-12-01T10:00:00.000Z";
  it("the stored share, unless the customer was changed after the sale", () => {
    const unchanged = { discountBp: 0, updatedAt: "2026-11-30T10:00:00.000Z" };
    const changed = { discountBp: 0, updatedAt: "2026-12-02T10:00:00.000Z" };
    expect(customerBpAtSale(unchanged, 1200, at)).toBeNull();
    expect(customerBpAtSale(changed, 1200, at)).toBe(1200);
    expect(
      customerBpAtSale({ ...changed, discountBp: 1500 }, 0, at),
    ).toBeNull();
    // An older app sends none: the stored share.
    expect(
      customerBpAtSale({ ...changed, discountBp: 1500 }, undefined, at),
    ).toBe(1500);
    expect(customerBpAtSale(null, 1200, at)).toBeNull();
  });
});
