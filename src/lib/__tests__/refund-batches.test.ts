import { describe, expect, it } from "vitest";
import {
  allocationsLeft,
  defaultReturnBatches,
  returnBatchesProblem,
  returnedOf,
} from "../refund";
import { saleRecordIds } from "../sale-math";

const T = 1000;
// A strip line of 10 tablets taken from the pool (2), X (3, expires first) and Y (5).
const allocations = [
  { batchId: null, qty: 2 * T },
  { batchId: "x", qty: 3 * T, expiry: "2027-03-31" },
  { batchId: "y", qty: 5 * T, expiry: "2027-11-30" },
];

describe("returns per batch", () => {
  it("by default a return goes to the latest expiry first, the pool last", () => {
    expect(defaultReturnBatches(allocations, [], 4 * T)).toEqual([
      { batchId: "y", qty: 4 * T },
    ]);
    expect(defaultReturnBatches(allocations, [], 9 * T)).toEqual([
      { batchId: "y", qty: 5 * T },
      { batchId: "x", qty: 3 * T },
      { batchId: null, qty: T },
    ]);
  });

  it("earlier returns count: those that named batches and those that did not", () => {
    const earlier = [
      { base: 2 * T, batches: [{ batchId: "x", qty: 2 * T }] },
      { base: 4 * T }, // an older return without batches: from Y
    ];
    expect(allocationsLeft(allocations, earlier)).toEqual([2 * T, T, T]);
    expect(defaultReturnBatches(allocations, earlier, 3 * T)).toEqual([
      { batchId: "y", qty: T },
      { batchId: "x", qty: T },
      { batchId: null, qty: T },
    ]);
  });

  it("refuses a batch the line was not sold from, or more than is still out", () => {
    expect(
      returnBatchesProblem(
        allocations,
        [],
        [{ base: T, batches: [{ batchId: "z", qty: T }] }],
      ),
    ).toBe("INVALID_BATCH");
    expect(
      returnBatchesProblem(
        allocations,
        [],
        [{ base: 4 * T, batches: [{ batchId: "x", qty: 4 * T }] }],
      ),
    ).toBe("RETURN_TOO_MUCH");
    expect(
      returnBatchesProblem(
        allocations,
        [{ base: 3 * T, batches: [{ batchId: "x", qty: 3 * T }] }],
        [{ base: T, batches: [{ batchId: "x", qty: T }] }],
      ),
    ).toBe("RETURN_TOO_MUCH");
    expect(
      returnBatchesProblem(
        allocations,
        [],
        [{ base: 5 * T, batches: [{ batchId: "y", qty: 5 * T }] }],
      ),
    ).toBeNull();
  });

  it("a line that was not put back is not counted as restocked", () => {
    const { restocked } = returnedOf([
      {
        total: 0,
        restock: true,
        lines: [
          { itemIndex: 0, qty: 4 * T, restock: false },
          { itemIndex: 1, qty: 2 * T },
        ],
      },
      {
        total: 0,
        restock: false,
        lines: [{ itemIndex: 1, qty: T, restock: true }],
      },
      { total: 0, restock: false, lines: [{ itemIndex: 1, qty: 5 * T }] },
    ]);
    expect(restocked.get(0)).toBeUndefined();
    expect(restocked.get(1)).toBe(3 * T);
  });
});

describe("movement ids of allocations", () => {
  it("one allocation keeps the plain id, several get .k", () => {
    expect(saleRecordIds.allocMovement("s1", 2, 0, 1)).toBe("s1:m2");
    expect(saleRecordIds.allocMovement("s1", 2, 1, 3)).toBe("s1:m2.1");
    expect(saleRecordIds.voidAllocMovement("s1", 2, 0, 1)).toBe("s1:vm2");
    expect(saleRecordIds.voidAllocMovement("s1", 2, 2, 3)).toBe("s1:vm2.2");
  });
});
