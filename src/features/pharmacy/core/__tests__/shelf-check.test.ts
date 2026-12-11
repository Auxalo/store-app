import { describe, expect, it } from "vitest";
import { shelfBatches, shelfFixes } from "../shelf-check";

const batches = [
  { id: "a", qty: 30_000 },
  { id: "b", qty: 20_000 },
  { id: "c", qty: 10_000 },
];

describe("the weekly expiry check", () => {
  it("records nothing when the shelf matches", () => {
    expect(
      shelfFixes(
        batches,
        new Map([
          ["a", 30_000],
          ["b", 20_000],
        ]),
      ),
    ).toEqual([]);
  });

  it("moves stock between batches when the total is right", () => {
    expect(
      shelfFixes(
        batches,
        new Map([
          ["a", 20_000],
          ["b", 25_000],
          ["c", 15_000],
        ]),
      ),
    ).toEqual([
      { kind: "transfer", fromBatchId: "a", toBatchId: "b", qty: 5_000 },
      { kind: "transfer", fromBatchId: "a", toBatchId: "c", qty: 5_000 },
    ]);
  });

  it("corrects each batch that differs when the total is wrong", () => {
    expect(
      shelfFixes(
        batches,
        new Map([
          ["a", 28_000],
          ["b", 20_000],
          ["c", 11_000],
        ]),
      ),
    ).toEqual([
      { kind: "adjust", batchId: "a", qtyDelta: -2_000 },
      { kind: "adjust", batchId: "c", qtyDelta: 1_000 },
    ]);
  });

  it("leaves a batch that was not counted alone", () => {
    expect(shelfFixes(batches, new Map([["c", 0]]))).toEqual([
      { kind: "adjust", batchId: "c", qtyDelta: -10_000 },
    ]);
  });
});

describe("the batches to count for one medicine", () => {
  const today = "2026-12-11";
  const near = { id: "A", qty: 0, expiry: "2027-01-31", status: "active" };
  const far = { id: "B", qty: 300_000, expiry: "2028-07-31", status: "active" };
  const gone = { id: "C", qty: 0, expiry: "2028-01-31", status: "active" };
  const merged = { id: "D", qty: 0, expiry: "2027-01-15", status: "merged" };

  it("keeps a near batch the app has at 0 and the later batches that hold stock", () => {
    expect(
      shelfBatches([far, gone, merged, near], today).map((b) => b.id),
    ).toEqual(["A", "B"]);
  });

  it("FEFO drift (20 sold from B, booked on A): counting both moves 20 from B to A", () => {
    const batches = shelfBatches([near, far], today);
    expect(
      shelfFixes(
        batches,
        new Map([
          ["A", 20_000],
          ["B", 280_000],
        ]),
      ),
    ).toEqual([
      { kind: "transfer", fromBatchId: "B", toBatchId: "A", qty: 20_000 },
    ]);
  });
});
