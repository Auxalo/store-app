import { describe, expect, it } from "vitest";
import {
  COUNTED_NOW_MS,
  type CountDraft,
  countedLines,
  countFromLevels,
  countProgress,
  freshened,
  keepOf,
  levelsFromCount,
  waitingProducts,
  withoutSaved,
  withTyped,
} from "../count-draft";

const levels = [{ base: 30 }, { base: 10 }, { base: 1 }];
const sheet = (...keys: string[]) =>
  ({
    asOfSyncSeq: 5,
    products: [
      {
        productId: "p1",
        name: "Seclo 20",
        nameBn: "",
        shelf: "A",
        lines: keys.map((key) => ({
          key,
          batchId: key,
          batchNo: key,
          expiry: "2027-07-31",
          expected: 30_000,
        })),
      },
    ],
  }) as unknown as CountDraft["sheet"];
const draft = (over: Partial<CountDraft> = {}): CountDraft => ({
  id: "c1",
  filter: {} as CountDraft["filter"],
  scope: "",
  startedAt: "2026-01-01T00:00:00Z",
  sheet: sheet("b1", "b2"),
  counted: {},
  found: [],
  ...over,
});

describe("counting in boxes, strips and tablets", () => {
  it("adds the levels up", () => {
    expect(countFromLevels(levels, { 30: "4", 10: "2", 1: "6" })).toBe(146_000);
  });
  it("tells not counted from zero, and refuses what is not a count", () => {
    expect(countFromLevels(levels, {})).toBeNull();
    expect(countFromLevels(levels, { 1: "0" })).toBe(0);
    expect(countFromLevels(levels, { 30: "1.5" })).toBeUndefined();
    expect(countFromLevels(levels, { 1: "abc" })).toBeUndefined();
    expect(countFromLevels(levels, { 1: "1.5" }, 0)).toBeUndefined();
  });
  it("splits a count back into the same boxes", () => {
    const texts = levelsFromCount(levels, 146_000);
    expect(texts).toEqual({ 30: "4", 10: "2", 1: "6" });
    expect(countFromLevels(levels, texts)).toBe(146_000);
    expect(levelsFromCount(levels, 0)).toEqual({ 1: "0" });
  });
});

describe("what a count saves", () => {
  it("leaves out the lines nobody counted, but keeps a counted zero", () => {
    const lines = countedLines(draft({ counted: { b1: 0 } }));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      batchId: "b1",
      expected: 30_000,
      counted: 0,
    });
  });

  it("adds a batch found on the shelf as a new one expected at zero", () => {
    const d = draft({
      counted: { b1: 30_000, x: 10_000 },
      found: [
        {
          batchId: "x",
          productId: "p1",
          batchNo: "NEW",
          expiry: "2028-01-31",
        },
      ],
    });
    expect(countedLines(d)[1]).toMatchObject({
      expected: 0,
      counted: 10_000,
      newBatch: { batchNo: "NEW" },
    });
    expect(countProgress(d)).toEqual({ lines: 3, counted: 2, different: 1 });
  });

  it("drops saved lines from the sheet, so they are never counted twice", () => {
    const d = draft({ counted: { b1: 1_000, b2: 2_000 } });
    const saved = countedLines(d).slice(0, 1);
    const rest = withoutSaved(d, saved);
    expect(rest?.counted).toEqual({ b2: 2_000 });
    expect(rest?.sheet.products[0].lines.map((l) => l.key)).toEqual(["b2"]);
    expect(withoutSaved(d, countedLines(d))).toBeNull();
  });
});

describe("the figure a line is counted against", () => {
  /** The records later: position 9, with these figures. */
  const later = (expected: Record<string, number>) => {
    const now = sheet(...Object.keys(expected));
    now.asOfSyncSeq = 9;
    for (const l of now.products[0].lines) l.expected = expected[l.key];
    return now;
  };
  const line = (d: CountDraft, key: string) =>
    d.sheet.products.flatMap((p) => p.lines).find((l) => l.key === key);

  it("is read when the shelf is counted: a sale since the sheet was opened is in it", () => {
    // 30 on the sheet, 10 sold, then 20 counted: nothing is missing.
    const typed = withTyped(draft(), "b1", 20_000, 1_000);
    expect(waitingProducts(typed)).toEqual(["p1"]);
    const { draft: d, again } = freshened(
      typed,
      later({ b1: 20_000, b2: 30_000 }),
      1_500,
      new Set(["p1"]),
    );
    expect(again).toEqual([]);
    expect(waitingProducts(d)).toEqual([]);
    expect(countedLines(d)).toEqual([
      expect.objectContaining({
        key: "b1",
        expected: 20_000,
        counted: 20_000,
        asOfSyncSeq: 9,
      }),
    ]);
  });

  it("stays with the line once read: a sale after the shelf was counted keeps its effect", () => {
    const counted = draft({ counted: { b1: 29_000 } });
    const { draft: d } = freshened(
      counted,
      later({ b1: 20_000, b2: 25_000 }),
      5_000_000,
    );
    expect(countedLines(d)[0]).toMatchObject({
      expected: 30_000,
      counted: 29_000,
      asOfSyncSeq: 5,
    });
    // Nobody counted the other one: as the records are now.
    expect(line(d, "b2")?.expected).toBe(25_000);
  });

  it("moved, and read too late to say when: the line is counted again", () => {
    const typed = withTyped(
      withTyped(draft(), "b1", 30_000, 1_000),
      "b2",
      28_000,
      1_000,
    );
    const { draft: d, again } = freshened(
      typed,
      later({ b1: 20_000, b2: 30_000 }),
      1_000 + COUNTED_NOW_MS + 1,
    );
    expect(again).toEqual(["Seclo 20"]);
    expect(d.again).toEqual(["b1"]);
    // The other did not move, so it does not matter when.
    expect(d.counted).toEqual({ b2: 28_000 });
    expect(withTyped(d, "b1", 20_000, 9_000_000).again).toEqual([]);
    // The one to count again keeps the draft open after the rest is saved.
    expect(withoutSaved(d, countedLines(d))?.again).toEqual(["b1"]);
  });

  it("typed while the records were being read: that reading is too early for it", () => {
    const { draft: d } = freshened(
      withTyped(draft(), "b1", 20_000, 2_000),
      later({ b1: 25_000, b2: 30_000 }),
      1_900,
      new Set(["p1"]),
    );
    expect(waitingProducts(d)).toEqual(["p1"]);
    expect(line(d, "b1")).toMatchObject({ expected: 30_000, asOfSyncSeq: 5 });
  });

  it("typing on is the same count; typing again later is a new one", () => {
    const read = { ...withTyped(draft(), "b1", 9_000, 1_000), waiting: {} };
    expect(withTyped(read, "b1", 95_000, 1_500, true).waiting).toEqual({});
    expect(withTyped(read, "b1", 95_000, 900_000).waiting).toEqual({
      b1: 900_000,
    });
    expect(withTyped(read, "b1", undefined, 2_000).counted).toEqual({});
  });

  it("a deleted product goes with its figures, and is named", () => {
    const d = draft({ counted: { b1: 1_000 } });
    d.sheet.products.push({
      ...sheet("c1").products[0],
      productId: "p2",
      name: "Napa",
    });
    d.counted.c1 = 5_000;
    const result = freshened(d, later({ b1: 30_000, b2: 30_000 }), 9_000);
    expect(result.gone).toEqual(["Napa"]);
    expect(result.draft.counted).toEqual({ b1: 1_000 });
    expect(keepOf(d)).toEqual({
      products: new Set(["p1", "p2"]),
      lines: new Set(["b1", "c1"]),
    });
  });

  it("a counted batch merged away since keeps its own line and figure", () => {
    const { draft: d } = freshened(
      draft({ counted: { b1: 30_000 } }),
      later({ b2: 60_000 }),
      9_000,
    );
    expect(countedLines(d)).toEqual([
      expect.objectContaining({ batchId: "b1", expected: 30_000 }),
    ]);
    expect(line(d, "b2")?.expected).toBe(60_000);
  });

  it("a found batch the records have by now is still what it was: none expected then", () => {
    const { draft: d } = freshened(
      draft({
        counted: { x: 10_000 },
        found: [
          {
            batchId: "x",
            productId: "p1",
            batchNo: "NEW",
            expiry: "2028-01-31",
          },
        ],
      }),
      later({ b1: 30_000, x: 40_000 }),
      9_000,
    );
    expect(d.found).toEqual([]);
    expect(countedLines(d)[0]).toMatchObject({
      key: "x",
      expected: 0,
      asOfSyncSeq: 5,
    });
  });
});
