import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it } from "vitest";
import type { Product } from "@/db/local/types";
import { cartTotals, useCart } from "../cart";

/** A medicine counted in tablets: a strip of 10, a box of 30 (3 strips), MRP ৳455 per box. */
const medicine = (over: Partial<Product> = {}): Product =>
  ({
    id: "m1",
    name: "Seclo 20",
    nameBn: "",
    unit: "tab",
    packs: [
      { unit: "strip", base: 10 },
      { unit: "box", base: 30 },
    ],
    mrp: 45_500,
    mrpPer: 30,
    sellingPrice: 1516,
    purchasePrice: 1200,
    stock: 300_000,
    ...over,
  }) as Product;

const milk = (over: Partial<Product> = {}): Product =>
  ({
    id: "g1",
    name: "Milk",
    nameBn: "",
    unit: "pcs",
    sellingPrice: 5000,
    purchasePrice: 4000,
    stock: 100_000,
    ...over,
  }) as Product;

const PHARMACY_ROUNDING = { mode: "nearestCapped", step: 100 } as const;

beforeEach(() => {
  useCart.setState({
    lines: [],
    customerId: null,
    customerName: "",
    discount: 0,
    tendered: null,
    paymentMethod: "cash",
    notes: "",
    held: [],
    attempt: null,
    saving: false,
  });
});

const state = () => useCart.getState();

describe("a grocery line is exactly what it always was", () => {
  it("has no factor, pack, MRP or discount share", () => {
    state().addProduct(milk());
    const line = state().lines[0];
    expect(line).toMatchObject({
      unit: "pcs",
      listPrice: 5000,
      unitPrice: 5000,
      unitCost: 4000,
      discount: 0,
    });
    for (const field of [
      "factor",
      "pack",
      "priceRef",
      "discountBp",
      "discountSource",
      "maxDiscountBp",
    ])
      expect(line).not.toHaveProperty(field);
  });

  it("a plain step still rounds to the nearest, as before (euro)", () => {
    state().addProduct(milk({ sellingPrice: 509 }));
    expect(cartTotals(state(), 5).total).toBe(510);
  });
});

describe("a medicine line", () => {
  it("starts in strips, priced from the MRP, with the cost of a strip and its MRP", () => {
    state().addProduct(medicine());
    expect(state().lines[0]).toMatchObject({
      unit: "strip",
      factor: 10,
      listPrice: 15_166,
      unitPrice: 15_166,
      unitCost: 12_000,
      priceRef: { batchId: null, mrp: 45_500, mrpPer: 30 },
    });
  });

  it("a product without a strip starts in its base unit", () => {
    state().addProduct(medicine({ packs: [{ unit: "box", base: 30 }] }));
    expect(state().lines[0]).toMatchObject({ unit: "tab", listPrice: 1516 });
    expect(state().lines[0]).not.toHaveProperty("factor");
  });

  it("switching the unit keeps the count and reprices the line", () => {
    state().addProduct(medicine(), 2000);
    const key = state().lines[0].key;
    state().setLevel(key, 30);
    expect(state().lines[0]).toMatchObject({
      unit: "box",
      factor: 30,
      qty: 2000,
      listPrice: 45_500,
      unitPrice: 45_500,
      unitCost: 36_000,
    });
    state().setLevel(key, 1);
    expect(state().lines[0]).toMatchObject({ unit: "tab", listPrice: 1516 });
    expect(state().lines[0]).not.toHaveProperty("factor");
    // A level the product does not have changes nothing.
    state().setLevel(key, 7);
    expect(state().lines[0].unit).toBe("tab");
  });

  it("merges a second tap into the line in the same unit only", () => {
    state().addProduct(medicine());
    state().addProduct(medicine());
    expect(state().lines).toHaveLength(1);
    expect(state().lines[0].qty).toBe(2000);
    state().setLevel(state().lines[0].key, 1);
    state().addProduct(medicine());
    expect(state().lines).toHaveLength(2);
  });

  it("is never priced above its MRP", () => {
    state().addProduct(medicine());
    state().setUnitPrice(state().lines[0].key, 20_000);
    expect(state().lines[0].unitPrice).toBe(15_166);
    state().setUnitPrice(state().lines[0].key, 15_000);
    expect(state().lines[0].unitPrice).toBe(15_000);
  });
});

describe("the default discount", () => {
  it("example I: a strip at 5% is 758 off, and the bill rounds down to ৳144", () => {
    state().addProduct(medicine(), 1000, { discountBp: 500 });
    expect(state().lines[0]).toMatchObject({
      discount: 758,
      discountBp: 500,
      discountSource: "default",
    });
    const totals = cartTotals(state(), PHARMACY_ROUNDING);
    expect(totals.rounding).toBe(-8);
    expect(totals.total).toBe(14_400);
  });

  it("follows the quantity and the unit", () => {
    state().addProduct(medicine(), 1000, { discountBp: 500 });
    const key = state().lines[0].key;
    state().setQty(key, 2000);
    expect(state().lines[0].discount).toBe(1517); // round(30 332 × 5%)
    state().setLevel(key, 30);
    expect(state().lines[0].discount).toBe(4550); // round(91 000 × 5%)
  });

  it("a cashier's own discount is kept apart, and never above the product's limit", () => {
    state().addProduct(medicine({ maxDiscountBp: 300 }), 1000, {
      discountBp: 300,
    });
    const key = state().lines[0].key;
    state().setLineDiscountBp(key, 1000);
    expect(state().lines[0]).toMatchObject({
      discountBp: 300,
      discountSource: "manual",
    });
    // A manual discount is not merged into by the next tap.
    state().addProduct(medicine({ maxDiscountBp: 300 }), 1000, {
      discountBp: 300,
    });
    expect(state().lines).toHaveLength(2);
  });

  it("a product marked 'no discount' never gets one", () => {
    state().addProduct(medicine({ maxDiscountBp: 0 }));
    state().setLineDiscountBp(state().lines[0].key, 500);
    expect(state().lines[0].discount).toBe(0);
  });
});

describe("pharmacy rounding", () => {
  it("example J: 71 278 rounds down to 71 200, never above the MRPs", () => {
    state().addProduct(medicine(), 1000, { factor: 30 }); // 45 500
    state().addProduct(medicine({ id: "m2" }), 1000); // a strip: 15 166
    state().addProduct(medicine({ id: "m3", mrp: 10_612, mrpPer: 10 }), 1000); // a strip: 10 612
    const totals = cartTotals(state(), PHARMACY_ROUNDING);
    expect(totals.subtotal).toBe(71_278);
    expect(totals.rounding).toBe(-78);
    expect(totals.total).toBe(71_200);
  });

  it("rounds up to the taka when that stays within the MRPs", () => {
    state().addProduct(medicine(), 1000, { discountBp: 500 });
    state().setUnitPrice(state().lines[0].key, 15_116);
    // 15 116 − 756 = 14 360 → 14 400 (+40), still under the 15 166 the strip is listed at.
    const totals = cartTotals(state(), PHARMACY_ROUNDING);
    expect(totals.rounding).toBe(40);
    expect(totals.total).toBe(14_400);
  });
});
