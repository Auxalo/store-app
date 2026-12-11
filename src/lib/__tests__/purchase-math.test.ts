import { describe, expect, it } from "vitest";
import { avgCost, costAtPrice, costFromBatch } from "../batches";
import {
  isPackPurchaseLine,
  landedCosts,
  landedPerBase,
  linePurchasePrice,
  purchaseLineBase,
  purchaseReturnValue,
  purchaseTotals,
} from "../purchase-math";
import { computeTotals } from "../sale-math";

// Plan §7.2: 10 boxes of Product B (3 × 10) at TP ৳382.50, 1 box free, 2% line discount.
const productB = {
  qty: 10_000,
  freeQty: 1000,
  factor: 30,
  unitCost: 38_250,
  discount: 7650,
};

describe("the worked purchase (plan §7.2)", () => {
  it("landed ৳3,748.50, 330 tablets in, average 1135.9, supplier owed ৳3,748.50", () => {
    const [landed] = landedCosts([productB], 0);
    expect(landed).toBe(374_850);
    expect(purchaseLineBase(productB)).toBe(330_000);
    expect(landedPerBase(landed, purchaseLineBase(productB))).toBeCloseTo(
      1135.909,
      3,
    );
    expect(
      avgCost({ costTotal: landed, costQty: purchaseLineBase(productB) }, 0),
    ).toBeCloseTo(1135.9, 1);
    const totals = purchaseTotals([productB], 0, 0);
    expect(totals.total).toBe(374_850);
    expect(totals.due).toBe(374_850);
  });

  it("returning 1 box (30 tablets) gives back its landed share; all returns add up to the line", () => {
    expect(purchaseReturnValue(374_850, 330_000, 0, 30_000)).toBe(34_077);
    let back = 0;
    let total = 0;
    for (let i = 0; i < 11; i++) {
      total += purchaseReturnValue(374_850, 330_000, back, 30_000);
      back += 30_000;
    }
    expect(total).toBe(374_850);
    expect(purchaseReturnValue(374_850, 0, 0, 30_000)).toBe(0);
  });

  it("stays exact for huge lines", () => {
    expect(
      purchaseReturnValue(3_000_000_001, 1_000_000_000_000, 0, 999_999_999_999),
    ).toBe(3000000001);
    expect(
      purchaseReturnValue(7_777_777_777, 987_654_321_098, 0, 123_456_789_012),
    ).toBe(972222213);
  });
});

describe("landedCosts", () => {
  it("shares the bill discount by value, adding up exactly", () => {
    const lines = [
      { qty: 3000, unitCost: 333 },
      { qty: 1000, unitCost: 1001 },
      { qty: 0, freeQty: 5000, unitCost: 0 },
    ];
    const landed = landedCosts(lines, 100);
    expect(landed.reduce((a, b) => a + b, 0)).toBe(999 + 1001 - 100);
    expect(landed[2]).toBe(0);
    expect(purchaseTotals(lines, 100, 0).total).toBe(1900);
  });

  it("matches the old totals for grocery purchases", () => {
    const lines = [
      { qty: 2500, unitCost: 4000, discount: 50 },
      { qty: 1000, unitCost: 12_000, discount: 0 },
    ];
    const old = computeTotals(
      lines.map((l) => ({
        qty: l.qty,
        unitPrice: l.unitCost,
        discount: l.discount,
      })),
      300,
      5000,
    );
    expect(purchaseTotals(lines, 300, 5000)).toEqual(old);
    expect(landedCosts(lines, 300).reduce((a, b) => a + b, 0)).toBe(old.total);
  });

  it("spreads extra cost by value, or by quantity when nothing was paid", () => {
    expect(
      landedCosts(
        [
          { qty: 1000, unitCost: 300 },
          { qty: 1000, unitCost: 100 },
        ],
        0,
        100,
      ),
    ).toEqual([375, 125]);
    expect(
      landedCosts(
        [
          { qty: 0, freeQty: 1000, factor: 10, unitCost: 0 },
          { qty: 0, freeQty: 3000, factor: 10, unitCost: 0 },
        ],
        0,
        100,
      ),
    ).toEqual([25, 75]);
    const totals = purchaseTotals([{ qty: 1000, unitCost: 300 }], 0, 100, 50);
    expect(totals.total).toBe(350);
    expect(totals.due).toBe(250);
  });
});

// One rule for the device handler, its overlay and the server (they used to differ on a plain line
// with a printed MRP, a free-only line and rounding).
describe("a purchase line's new purchase price (device = server)", () => {
  it("a pack / free / batch line: landed over paid + free base units, rounded half up", () => {
    expect(linePurchasePrice(productB, 374_850)).toBe(1136);
    expect(isPackPurchaseLine({ factor: 1, freeQty: 0, batchId: "b_x" })).toBe(
      true,
    );
  });
  it("a plain line (even with a printed MRP or a discount) keeps the old rule: its price per unit", () => {
    const plain = { qty: 3000, unitCost: 1000, discount: 500, factor: 1 };
    expect(isPackPurchaseLine(plain)).toBe(false);
    expect(linePurchasePrice(plain, 2500)).toBe(1000);
  });
  it("a line that is only free goods (or has no price) changes nothing", () => {
    expect(
      linePurchasePrice(
        { qty: 0, freeQty: 1000, unitCost: 38_250, factor: 30 },
        0,
      ),
    ).toBeNull();
    expect(linePurchasePrice({ qty: 1000, unitCost: 0 }, 0)).toBeNull();
  });
});

describe("stock-move costs (plan §6.1, device = server)", () => {
  it("in at the purchase price; nothing while no price is known", () => {
    expect(costAtPrice(1136, 30_000)).toBe(34_080);
    expect(costAtPrice(0, 30_000)).toBeUndefined();
  });
  it("out at the batch's average; all of it when all of its costed stock goes; none from an uncosted batch", () => {
    const batch = { costTotal: 374_850, costQty: 330_000 };
    expect(costFromBatch(batch, 0, 30_000)).toBe(34_077);
    expect(costFromBatch(batch, 0, 330_000)).toBe(374_850);
    expect(costFromBatch({ costTotal: 0, costQty: 0 }, 1136, 30_000)).toBe(
      undefined,
    );
  });
});
