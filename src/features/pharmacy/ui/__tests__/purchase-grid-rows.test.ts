import { describe, expect, it } from "vitest";
import {
  bonusIndexes,
  effectiveRow,
  followFactor,
  type GridRowUi,
  lineMrpOf,
  nextTpMode,
  rowUnitCost,
  switchTpMode,
} from "../purchase-grid-rows";

/** A grid row with only what these rules read (the rest is the core's). */
const row = (over: Partial<GridRowUi>): GridRowUi =>
  ({
    key: "r1",
    factor: 100,
    qty: 1,
    freeQty: 0,
    unitCost: null,
    mrp: null,
    mrpPer: 1,
    tpMode: "tp",
    tpTyped: null,
    bonusFor: null,
    batchNoOk: false,
    ...over,
  }) as GridRowUi;

const rates = { vatBp: 240, commissionBp: 1200 };

describe("purchase grid TP modes (plan §7.3)", () => {
  it("(a) uses the TP as typed", () => {
    expect(rowUnitCost(row({ unitCost: 38250 }), rates)).toBe(38250);
  });

  it("(b) TP + VAT: 38250 + 2.4% = 39168", () => {
    const r = row({ tpMode: "tpVat", tpTyped: 38250 });
    expect(rowUnitCost(r, rates)).toBe(39168);
    expect(effectiveRow(r, rates).unitCost).toBe(39168);
  });

  it("(c) MRP less commission: box MRP 45500 − 12% = 40040", () => {
    // MRP per tablet ৳4.55, a box of 100: the box's MRP is ৳455.
    const perTablet = row({ tpMode: "mrpLess", mrp: 455, mrpPer: 1 });
    expect(lineMrpOf(perTablet)).toBe(45500);
    expect(rowUnitCost(perTablet, rates)).toBe(40040);
    // Typed per box (mrpPer = the box).
    const perBox = row({ tpMode: "mrpLess", mrp: 45500, mrpPer: 100 });
    expect(rowUnitCost(perBox, rates)).toBe(40040);
  });

  it("has nothing to work from yet: null", () => {
    expect(rowUnitCost(row({ tpMode: "tpVat" }), rates)).toBeNull();
    expect(rowUnitCost(row({ tpMode: "mrpLess" }), rates)).toBeNull();
  });

  it("cycles a → b → c → a, keeping the worked-out TP when going back to (a)", () => {
    expect(nextTpMode("tp")).toBe("tpVat");
    expect(nextTpMode("tpVat")).toBe("mrpLess");
    expect(nextTpMode("mrpLess")).toBe("tp");
    const b = row({ tpMode: "tpVat", tpTyped: 38250 });
    expect(switchTpMode(b, "tp", rates)).toEqual({
      tpMode: "tp",
      unitCost: 39168,
    });
    expect(switchTpMode(row({ unitCost: 100 }), "tpVat", rates)).toEqual({
      tpMode: "tpVat",
      tpTyped: null,
    });
  });

  it("a TP before VAT follows a change of level", () => {
    const r = row({ tpMode: "tpVat", tpTyped: 38250, factor: 100 });
    expect(followFactor(r, { factor: 10 }).tpTyped).toBe(3825);
    expect(followFactor(r, { qty: 2 })).toEqual({ qty: 2 });
  });
});

describe("cross-product bonus rows (plan §7.1 bonusForLine)", () => {
  it("links a free-only row to a paid row by index", () => {
    const rows = [
      row({ key: "a", qty: 10 }),
      row({ key: "b", qty: 0, freeQty: 1, bonusFor: "a" }),
    ];
    expect(bonusIndexes(rows)).toEqual([null, 0]);
  });

  it("drops a link that is no longer a valid bonus", () => {
    const rows = [
      row({ key: "a", qty: 10 }),
      // Now paid for itself: not a bonus.
      row({ key: "b", qty: 2, freeQty: 1, bonusFor: "a" }),
      // Its paid row was removed.
      row({ key: "c", qty: 0, freeQty: 1, bonusFor: "gone" }),
      // Points at another free row.
      row({ key: "d", qty: 0, freeQty: 1, bonusFor: "c" }),
    ];
    expect(bonusIndexes(rows)).toEqual([null, null, null, null]);
  });
});
