import { describe, expect, it } from "vitest";
import {
  isFullyReturned,
  lineNets,
  refundAmounts,
  returnedOf,
  returnedQuantities,
  returnLineBase,
  returnLinesProblem,
} from "../refund";
import { computeTotals, roundingFor } from "../sale-math";

// 1 strip of 10 tablets at ৳151.66, no discount.
const strip = {
  productId: "p1",
  qty: 1000,
  unitPrice: 15_166,
  discount: 0,
  factor: 10,
};

describe("returns in base units", () => {
  it("4 tablets of a strip come back pro rata", () => {
    expect(
      refundAmounts([strip], 0, new Map(), [
        { itemIndex: 0, qty: 4000, factor: 1, qtyBase: 4000 },
      ]),
    ).toEqual([6066]);
  });

  it("4 tablets then 6 tablets add up to exactly what the strip cost", () => {
    const first = refundAmounts([strip], 0, new Map(), [
      { itemIndex: 0, qty: 4000, factor: 1, qtyBase: 4000 },
    ]);
    const earlier = [
      { lines: [{ itemIndex: 0, qty: 4000, factor: 1, qtyBase: 4000 }] },
    ];
    const before = returnedQuantities(earlier, [strip]);
    expect(before.get(0)).toBe(4000);
    const second = refundAmounts([strip], 0, before, [
      { itemIndex: 0, qty: 6000, factor: 1, qtyBase: 6000 },
    ]);
    expect(first[0] + second[0]).toBe(15_166);
    expect(
      isFullyReturned(
        [strip],
        [
          ...earlier,
          { lines: [{ itemIndex: 0, qty: 6000, factor: 1, qtyBase: 6000 }] },
        ],
      ),
    ).toBe(true);
    expect(isFullyReturned([strip], earlier)).toBe(false);
  });

  it("checks what comes back against the base units sold", () => {
    const before = new Map([[0, 4000]]);
    const line = (qtyBase: number) => ({
      itemIndex: 0,
      productId: "p1",
      qty: qtyBase,
      factor: 1,
      qtyBase,
    });
    expect(returnLinesProblem([strip], before, [line(6000)])).toBeNull();
    expect(returnLinesProblem([strip], before, [line(7000)])).toBe(
      "RETURN_TOO_MUCH",
    );
    expect(
      returnLinesProblem([strip], before, [{ ...line(1000), productId: "x" }]),
    ).toBe("INVALID_LINE");
    expect(
      returnLinesProblem([strip], before, [{ ...line(1000), itemIndex: 3 }]),
    ).toBe("INVALID_LINE");
  });

  it("an older return line without qtyBase counts in the sold line's unit", () => {
    expect(returnLineBase({ itemIndex: 0, qty: 1000 }, 10)).toBe(10_000);
    expect(returnLineBase({ itemIndex: 0, qty: 3000, factor: 1 }, 10)).toBe(
      3000,
    );
    expect(returnLineBase({ itemIndex: 0, qty: 1, qtyBase: 7 }, 10)).toBe(7);
    const { restocked } = returnedOf(
      [{ lines: [{ itemIndex: 0, qty: 1000 }], total: 15_166 }],
      [strip],
    );
    expect(restocked.get(0)).toBe(10_000);
  });
});

describe("older sales (no factor) work as before", () => {
  const items = [
    { productId: "a", qty: 2000, unitPrice: 5000, discount: 0 },
    { productId: "b", qty: 1500, unitPrice: 3333, discount: 100 },
  ];

  it("same refunds, same quantities", () => {
    expect(
      refundAmounts(items, 500, new Map([[0, 1000]]), [
        { itemIndex: 0, qty: 1000 },
        { itemIndex: 1, qty: 1500 },
      ]),
    ).toEqual(
      // Worked out with the old rules: nets shared by value, then pro rata.
      (() => {
        const nets = lineNets(items, 500);
        return [nets[0] - Math.round((nets[0] * 1000) / 2000), nets[1]];
      })(),
    );
    expect(
      returnedQuantities([{ lines: [{ itemIndex: 1, qty: 500 }] }]).get(1),
    ).toBe(500);
    expect(isFullyReturned([2000, 1500], [])).toBe(false);
    expect(
      isFullyReturned(
        [2000, 1500],
        [
          {
            lines: [
              { itemIndex: 0, qty: 2000 },
              { itemIndex: 1, qty: 1500 },
            ],
          },
        ],
      ),
    ).toBe(true);
  });

  it("a sale without rounding has the same nets with or without it passed", () => {
    expect(lineNets(items, 500, false, 0)).toEqual(lineNets(items, 500));
  });
});

describe("a rounded bill refunds exactly what was paid", () => {
  // Example J: ৳712.78 of goods.
  const items = [
    { qty: 1000, unitPrice: 45_500, discount: 0, factor: 30 },
    { qty: 1000, unitPrice: 15_166, discount: 0, factor: 10 },
    { qty: 7000, unitPrice: 1516, discount: 0, factor: 1 },
  ];
  const all = [
    { itemIndex: 0, qty: 1000, factor: 30, qtyBase: 30_000 },
    { itemIndex: 1, qty: 1000, factor: 10, qtyBase: 10_000 },
    { itemIndex: 2, qty: 7000, factor: 1, qtyBase: 7000 },
  ];
  const paidFor = (rounding: number) =>
    computeTotals(items, 0, 0, 0, rounding).total;
  const refunded = (rounding: number) =>
    refundAmounts(items, 0, new Map(), all, false, rounding).reduce(
      (a, b) => a + b,
      0,
    );

  it("rounded down", () => {
    const rounding = roundingFor(
      items.map((l) => ({ ...l, listPrice: l.unitPrice })),
      0,
      100,
      true,
      "nearestCapped",
    );
    expect(rounding).toBe(-78);
    expect(refunded(rounding)).toBe(paidFor(rounding));
    expect(refunded(rounding)).toBe(71_200);
  });

  it("rounded up", () => {
    expect(paidFor(22)).toBe(71_300);
    expect(refunded(22)).toBe(71_300);
  });

  it("in pieces as well", () => {
    const rounding = -78;
    const pieces = [
      ...refundAmounts(items, 0, new Map(), [all[2]], false, rounding),
      ...refundAmounts(
        items,
        0,
        new Map([[2, 7000]]),
        [
          { itemIndex: 0, qty: 13_000, factor: 1, qtyBase: 13_000 },
          { itemIndex: 1, qty: 10_000, factor: 1, qtyBase: 10_000 },
        ],
        false,
        rounding,
      ),
      ...refundAmounts(
        items,
        0,
        new Map([
          [2, 7000],
          [0, 13_000],
          [1, 10_000],
        ]),
        [{ itemIndex: 0, qty: 17_000, factor: 1, qtyBase: 17_000 }],
        false,
        rounding,
      ),
    ];
    expect(pieces.reduce((a, b) => a + b, 0)).toBe(71_200);
  });
});
