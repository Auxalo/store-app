import { describe, expect, it } from "vitest";
import { type GridRow, newRow, type RowProduct } from "../purchase-rows";
import {
  afterSettlement,
  checkReplacement,
  draftValue,
  lineLevel,
  overBatch,
  type ReturnDraftLine,
  replacementLineOf,
  returnLinesOf,
} from "../return-lines";

const product: RowProduct = {
  id: "p1",
  name: "Seclo 20",
  unit: "tab",
  packs: [
    { unit: "strip", base: 10 },
    { unit: "box", base: 30 },
  ],
  purchasePrice: 1300,
  mrp: 45_500,
  mrpPer: 30,
  trackBatch: true,
  stock: 0,
};
/** 60 tablets that cost ৳12.00 each. */
const batch = { qty: 60_000, costTotal: 72_000, costQty: 60_000 };
const line = (over: Partial<ReturnDraftLine> = {}): ReturnDraftLine => ({
  batchId: "b1",
  productId: "p1",
  productName: "Seclo 20",
  on: true,
  qtyBase: 20_000,
  reason: "expired",
  ...over,
});
const products = new Map([["p1", product]]);
const batches = new Map([["b1", batch]]);

describe("the lines of a company return", () => {
  it("says whole strips as strips and anything else in tablets", () => {
    expect(lineLevel(product, 20_000)).toEqual({
      unit: "strip",
      factor: 10,
      qty: 2_000,
    });
    expect(lineLevel(product, 7_000)).toEqual({
      unit: "tab",
      factor: 1,
      qty: 7_000,
    });
  });

  it("is worth the batch's own cost, not the MRP or today's purchase price", () => {
    expect(draftValue(line(), batch, 1300)).toBe(24_000);
    expect(draftValue(line({ qtyBase: 0 }), batch, 1300)).toBe(0);
  });

  it("sends only the chosen lines, numbered from 0, with qty × factor = base units", () => {
    const sent = returnLinesOf(
      [
        line({ on: false }),
        line({ qtyBase: 0 }),
        line(),
        line({ qtyBase: 5_000, reason: "damaged" }),
      ],
      products,
      batches,
    );
    expect(sent.map((l) => l.itemIndex)).toEqual([0, 1]);
    expect(sent[0]).toMatchObject({
      unit: "strip",
      amount: 24_000,
      unitCost: 12_000,
      reason: "expired",
    });
    for (const l of sent) expect(l.qty * l.factor).toBe(l.qtyBase);
  });

  it("finds the lines that send back more than the batch holds", () => {
    expect(overBatch([line()], batches)).toHaveLength(0);
    expect(overBatch([line({ qtyBase: 70_000 })], batches)).toHaveLength(1);
    expect(
      overBatch([line({ qtyBase: 70_000, on: false })], batches),
    ).toHaveLength(0);
  });
});

describe("settling a company return", () => {
  it("sends replacement goods as free goods with their TP, needing batch and expiry", () => {
    const row: GridRow = {
      ...newRow("r1", product, "purchase"),
      qty: 2_000,
      unitCost: 38_250,
      expiryText: "07/28",
      batchNo: "N1",
    };
    const check = checkReplacement(row, "2026-06-01", []);
    const sent = replacementLineOf("s1", row, check);
    expect(sent).toMatchObject({ freeQty: 2_000, tp: 38_250 });
    expect(sent).not.toHaveProperty("unitCost");
    expect(sent).not.toHaveProperty("qty");
  });

  it("knows where the return stands after the next settlement", () => {
    const amounts = (cashBack: number) => ({
      cashBack,
      credited: 0,
      replaced: 0,
      writtenOff: 0,
    });
    const state = afterSettlement(
      { total: 1_000 },
      [amounts(400)] as never,
      amounts(600) as never,
    );
    expect(state).toEqual(
      expect.objectContaining({
        settled: 1_000,
        remaining: 0,
        status: "settled",
      }),
    );
  });
});
