import { describe, expect, it } from "vitest";
import { type RepeatProduct, repeatBill } from "../repeat-bill";

const products = new Map<string, RepeatProduct>([
  [
    "napa",
    {
      id: "napa",
      unit: "tab",
      packs: [
        { unit: "strip", base: 10 },
        { unit: "box", base: 100 },
      ],
    },
  ],
  ["seclo", { id: "seclo", unit: "cap", packs: [{ unit: "strip", base: 14 }] }],
  ["gone", { id: "gone", unit: "pcs", deletedAt: "2026-01-01" }],
  ["hidden", { id: "hidden", unit: "pcs", isActive: false }],
  ["rebased", { id: "rebased", unit: "tab", replacedBy: "rebased2" }],
  ["soap", { id: "soap", unit: "pcs" }],
]);

describe("repeat bill", () => {
  it("same products and levels, in order; current prices come from the cart", () => {
    const bill = repeatBill(
      [
        {
          productId: "napa",
          productName: "Napa",
          unit: "strip",
          qty: 2000,
          factor: 10,
        },
        { productId: "soap", productName: "Soap", unit: "pcs", qty: 1000 },
        // The strip of 10 is gone: added in capsules.
        {
          productId: "seclo",
          productName: "Seclo",
          unit: "strip",
          qty: 1000,
          factor: 10,
        },
        { productId: "gone", productName: "Gone", unit: "pcs", qty: 1000 },
        { productId: "hidden", productName: "Hidden", unit: "pcs", qty: 1000 },
        { productId: "rebased", productName: "Old", unit: "tab", qty: 1000 },
        {
          productId: "missing",
          productName: "Missing",
          unit: "pcs",
          qty: 1000,
        },
      ],
      products,
    );
    expect(bill.lines).toEqual([
      { productId: "napa", qty: 2000, factor: 10, itemIndex: 0 },
      { productId: "soap", qty: 1000, factor: 1, itemIndex: 1 },
      { productId: "seclo", qty: 10_000, factor: 1, itemIndex: 2 },
    ]);
    expect(bill.skipped.map((s) => [s.productId, s.reason])).toEqual([
      ["gone", "gone"],
      ["hidden", "inactive"],
      ["rebased", "replaced"],
      ["missing", "gone"],
    ]);
  });
});
