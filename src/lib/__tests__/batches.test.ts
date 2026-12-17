import { describe, expect, it } from "vitest";
import {
  allocateCart,
  allocationsUnitCost,
  avgCost,
  type BatchProduct,
  type BatchRow,
  batchCostFor,
  batchFitsLevel,
  batchIdentity,
  batchIdFor,
  batchKey,
  extendsExpiry,
  fefoCompare,
  linePrice,
  nearestExpiry,
  OLD_STOCK_RECEIVED,
  oldStockKey,
  poolQty,
  quarantineBatchId,
  resolveBatchId,
  sellableBatches,
  sellableQty,
} from "../batches";
import { NO_EXPIRY } from "../expiry";
import { base32 } from "../ids";

const T = 1000; // one tablet, in milli base units
const today = "2026-12-11";

/** Product B: 3 × 10 tablets, box MRP ৳455 (plan §5.4 B). */
const productB = (
  stock: number,
  extra: Partial<BatchProduct> = {},
): BatchProduct => ({
  id: "pB",
  stock,
  unit: "tab",
  packs: [
    { unit: "strip", base: 10 },
    { unit: "box", base: 30 },
  ],
  sellingPrice: 1516,
  mrp: 45_500,
  mrpPer: 30,
  trackBatch: true,
  stockStatus: "tracked",
  ...extra,
});

const batch = (id: string, over: Partial<BatchRow> = {}): BatchRow => ({
  id,
  productId: "pB",
  batchNo: id.toUpperCase(),
  expiry: "2027-11-30",
  mrp: 45_500,
  mrpPer: 30,
  qty: 0,
  costTotal: 0,
  costQty: 0,
  receivedAt: "2026-10-01",
  status: "active",
  ...over,
});

const ctxFor = (
  product: BatchProduct,
  batches: BatchRow[],
  extra: { roleCanOverdraw?: boolean; today?: string } = {},
) => ({
  productsById: new Map([[product.id, product]]),
  batchesByProduct: new Map([[product.id, batches]]),
  today: extra.today ?? today,
  roleCanOverdraw: extra.roleCanOverdraw ?? false,
});

describe("identity", () => {
  it("base32 follows RFC 4648 (lower case, no padding)", () => {
    const bytes = (s: string) => new TextEncoder().encode(s);
    expect(base32(bytes(""))).toBe("");
    expect(base32(bytes("f"))).toBe("my");
    expect(base32(bytes("fo"))).toBe("mzxq");
    expect(base32(bytes("foo"))).toBe("mzxw6");
    expect(base32(bytes("foobar"))).toBe("mzxw6ytboi");
  });

  it("normalises batch numbers", () => {
    expect(batchKey("bx-2307a")).toBe("BX2307A");
    expect(batchKey(" BX 2307/A. ")).toBe("BX2307A");
    expect(batchKey("বিএক্স-২৩০৭")).toBe("বিএক্স2307".toUpperCase());
    expect(batchKey("ＢＸ２３０７")).toBe("BX2307");
  });

  it("an invoice without a batch no. is identified by its expiry month", () => {
    expect(batchIdentity({ batchNo: "", expiry: "2027-07-31" })).toBe(
      "NB:2027-07",
    );
    expect(batchIdentity({ batchNo: " - ", expiry: "2027-07-31" })).toBe(
      "NB:2027-07",
    );
    expect(batchIdentity({ batchNo: "bx-2307a", expiry: "2027-07-31" })).toBe(
      "BX2307A",
    );
  });

  it("ids are stable, 22 characters, and differ by shop, product and key", () => {
    const id = batchIdFor("s1", "pB", "BX2307A");
    expect(id).toMatch(/^b_[a-z2-7]{20}$/);
    expect(batchIdFor("s1", "pB", "BX2307A")).toBe(id);
    expect(batchIdFor("s2", "pB", "BX2307A")).not.toBe(id);
    expect(batchIdFor("s1", "pC", "BX2307A")).not.toBe(id);
    expect(batchIdFor("s1", "pB", oldStockKey("op1"))).not.toBe(id);
    expect(quarantineBatchId("s1", "pB", id)).toBe(
      batchIdFor("s1", "pB", `${id}:q`),
    );
  });

  it("resolveBatchId follows merges, and stops on a loop", () => {
    const byId = new Map([
      ["a", { mergedInto: "b" }],
      ["b", { mergedInto: "c" }],
      ["c", {}],
      ["x", { mergedInto: "y" }],
      ["y", { mergedInto: "x" }],
    ]);
    expect(resolveBatchId("a", byId)).toBe("c");
    expect(resolveBatchId("c", byId)).toBe("c");
    expect(resolveBatchId("unknown", byId)).toBe("unknown");
    expect(["x", "y"]).toContain(resolveBatchId("x", byId));
  });
});

describe("order, stock and cost", () => {
  it("FEFO: old stock first, then expiry (none last), then arrival, then id", () => {
    const rows = [
      batch("n", { expiry: NO_EXPIRY }),
      batch("late", { expiry: "2028-01-31" }),
      batch("b", { expiry: "2027-03-31", receivedAt: "2026-11-01" }),
      batch("a", { expiry: "2027-03-31", receivedAt: "2026-11-01" }),
      batch("early", { expiry: "2027-03-31", receivedAt: "2026-01-01" }),
      batch("old", { expiry: "2029-01-31", receivedAt: OLD_STOCK_RECEIVED }),
    ];
    expect(rows.sort(fefoCompare).map((b) => b.id)).toEqual([
      "old",
      "early",
      "a",
      "b",
      "late",
      "n",
    ]);
  });

  it("sellable: active, not expired, with stock; the pool counts when positive", () => {
    const rows = [
      batch("ok", { qty: 10 * T }),
      batch("today", { qty: 5 * T, expiry: today }),
      batch("expired", { qty: 7 * T, expiry: "2026-12-10" }),
      batch("q", { qty: 3 * T, status: "quarantined" }),
      batch("neg", { qty: -2 * T }),
    ];
    expect(sellableBatches(rows, today).map((b) => b.id)).toEqual([
      "today",
      "ok",
    ]);
    const product = productB(30 * T);
    expect(poolQty(product, rows)).toBe(30 * T - 23 * T);
    expect(sellableQty(product, rows, today)).toBe(15 * T + 7 * T);
    expect(sellableQty(productB(10 * T), rows, today)).toBe(15 * T);
    expect(nearestExpiry(rows, today)).toBe(today);
  });

  it("the plan §7.2 batch: avg 1135.9 per tablet; moving the whole batch moves all its cost", () => {
    const b = batch("bx", {
      qty: 330 * T,
      costTotal: 374_850,
      costQty: 330 * T,
    });
    expect(avgCost(b, 0)).toBeCloseTo(1135.909, 3);
    expect(batchCostFor(b, 0, 10 * T)).toBe(11_359);
    expect(batchCostFor(b, 0, 330 * T)).toBe(374_850);
    // Quarantining 30 tablets: both twins keep an average of about 1135.9.
    const out = batchCostFor(b, 0, 30 * T);
    expect(out).toBe(34_077);
    expect((374_850 - out) / 300).toBeCloseTo(1135.9, 1);
    expect(out / 30).toBeCloseTo(1135.9, 1);
    // No costed stock: the product's purchase price.
    expect(avgCost(batch("c"), 1200)).toBe(1200);
  });

  it("a line's unit cost from its allocations", () => {
    const cost = (id: string | null, qty: number) =>
      Math.round(((id === "x" ? 1100 : 1200) * qty) / 1000);
    expect(
      allocationsUnitCost(
        [
          { batchId: "x", qty: 6 * T },
          { batchId: null, qty: 4 * T },
        ],
        1000,
        cost,
      ),
    ).toBe(6600 + 4800);
  });
});

describe("price (N5)", () => {
  it("plan §5.4 K: the lowest printed price among sellable batches", () => {
    const x = batch("x", { mrp: 48_000, expiry: "2027-03-31", qty: 40 * T });
    const y = batch("y", { mrp: 45_500, qty: 300 * T });
    const product = productB(340 * T);
    expect(linePrice(product, [x, y], 10, null, today)).toEqual({
      unitPrice: 15_166,
      priceRef: { batchId: "y", mrp: 45_500, mrpPer: 30 },
    });
    // Pinned: that batch's own price.
    expect(linePrice(product, [x, y], 10, "x", today).unitPrice).toBe(16_000);
    // FEFO still takes the strip from X.
    const [line] = allocateCart(
      [{ productId: "pB", qty: 1000, factor: 10 }],
      ctxFor(product, [x, y]),
    );
    expect(line?.batches).toEqual([
      {
        batchId: "x",
        qty: 10 * T,
        batchNo: "X",
        expiry: "2027-03-31",
        mrp: 48_000,
        mrpPer: 30,
      },
    ]);
    expect(line?.unitPrice).toBe(15_166);
  });

  it("expired or empty batches do not set the price; the pool counts at the product's MRP", () => {
    const cheapExpired = batch("e", {
      mrp: 30_000,
      expiry: "2026-01-31",
      qty: 30 * T,
    });
    const y = batch("y", { mrp: 48_000, qty: 30 * T });
    expect(
      linePrice(productB(60 * T), [cheapExpired, y], 1, null, today).unitPrice,
    ).toBe(1600);
    expect(
      linePrice(productB(70 * T), [cheapExpired, y], 1, null, today),
    ).toEqual({
      unitPrice: 1516,
      priceRef: { batchId: null, mrp: 45_500, mrpPer: 30 },
    });
    // Nothing in stock: the product's default.
    expect(linePrice(productB(0), [], 30, null, today).unitPrice).toBe(45_500);
  });

  it("a batch bought in another box size never prices a box line (1C §4b)", () => {
    // Bought as 5×10 (boxBase 50) while the product's box is now 3×10: it sets no box price.
    const cheapOldBox = batch("s", { qty: 300 * T, boxBase: 50, mrp: 40_000 });
    const same = batch("y", { qty: 30 * T, boxBase: 30 });
    expect(
      linePrice(productB(330 * T), [cheapOldBox, same], 30, null, today)
        .unitPrice,
    ).toBe(45_500);
    // A strip still takes the cheaper printed price from it.
    expect(
      linePrice(productB(330 * T), [cheapOldBox, same], 10, null, today),
    ).toEqual({
      unitPrice: Math.floor((40_000 * 10) / 30),
      priceRef: { batchId: "s", mrp: 40_000, mrpPer: 30 },
    });
    // Pinned (the line is then blocked by allocateCart): priced at most at its own box.
    expect(
      linePrice(productB(330 * T), [cheapOldBox], 30, "s", today).unitPrice,
    ).toBe(40_000);
  });
});

describe("box lines and batches of another box size (1C §4b)", () => {
  const product = productB(0);
  const withStock = (stock: number) => productB(stock);

  it("batchFitsLevel: box lines need the same box (or none recorded); strips and tablets any", () => {
    const old = batch("o", { boxBase: 50 });
    expect(batchFitsLevel(product, old, 30)).toBe(false);
    expect(batchFitsLevel(product, old, 10)).toBe(true);
    expect(batchFitsLevel(product, old, 1)).toBe(true);
    expect(batchFitsLevel(product, batch("n"), 30)).toBe(true);
    expect(batchFitsLevel(product, batch("z", { boxBase: null }), 30)).toBe(
      true,
    );
    expect(batchFitsLevel(product, batch("e", { boxBase: 30 }), 30)).toBe(true);
    // A product without a box level: nothing is a box line.
    expect(batchFitsLevel({ packs: [] }, old, 30)).toBe(true);
  });

  it("a box line skips a batch of another box size and takes the next matching one", () => {
    // The old-box batch expires first, but a box comes from the matching one.
    const old = batch("o", { expiry: "2027-01-31", qty: 50 * T, boxBase: 50 });
    const same = batch("y", { expiry: "2027-11-30", qty: 60 * T });
    const [box, strip] = allocateCart(
      [
        { productId: "pB", qty: 1000, factor: 30 },
        { productId: "pB", qty: 1000, factor: 10 },
      ],
      ctxFor(withStock(110 * T), [old, same]),
    );
    expect(box?.blocked).toBeUndefined();
    expect(box?.batches.map((b) => [b.batchId, b.qty])).toEqual([
      ["y", 30 * T],
    ]);
    // A strip line still goes first expiry first, from the old box.
    expect(strip?.batches.map((b) => [b.batchId, b.qty])).toEqual([
      ["o", 10 * T],
    ]);
  });

  it("only batches of another box size hold the stock: the box line is blocked (boxSize)", () => {
    const old = batch("o", { qty: 50 * T, boxBase: 50 });
    const [box] = allocateCart(
      [{ productId: "pB", qty: 1000, factor: 30 }],
      ctxFor(withStock(50 * T), [old], { roleCanOverdraw: true }),
    );
    expect(box?.blocked).toBe("boxSize");
    expect(box?.batches).toEqual([]);
    // Partly covered by a matching batch, the rest only in the old box: still blocked, never split
    // into the old box or taken from the pool.
    const same = batch("y", { qty: 20 * T });
    const [part] = allocateCart(
      [{ productId: "pB", qty: 1000, factor: 30 }],
      ctxFor(withStock(70 * T), [old, same], { roleCanOverdraw: true }),
    );
    expect(part?.blocked).toBe("boxSize");
    // Sold in strips instead, it goes through.
    const [strips] = allocateCart(
      [{ productId: "pB", qty: 3000, factor: 10 }],
      ctxFor(withStock(50 * T), [old]),
    );
    expect(strips?.blocked).toBeUndefined();
    expect(strips?.batches.map((b) => [b.batchId, b.qty])).toEqual([
      ["o", 30 * T],
    ]);
  });

  it("a box line cannot be pinned to a batch of another box size", () => {
    const old = batch("o", { qty: 50 * T, boxBase: 50 });
    const same = batch("y", { qty: 60 * T });
    const [pinned] = allocateCart(
      [{ productId: "pB", qty: 1000, factor: 30, pinnedBatchId: "o" }],
      ctxFor(withStock(110 * T), [old, same]),
    );
    expect(pinned?.blocked).toBe("boxSize");
    expect(pinned?.batches).toEqual([]);
    // Pinned for a strip line: fine.
    const [strip] = allocateCart(
      [{ productId: "pB", qty: 1000, factor: 10, pinnedBatchId: "o" }],
      ctxFor(withStock(110 * T), [old, same]),
    );
    expect(strip?.blocked).toBeUndefined();
  });

  it("no other stock at all: a box line overdraws the pool as before (not boxSize)", () => {
    const [line] = allocateCart(
      [{ productId: "pB", qty: 1000, factor: 30 }],
      ctxFor(withStock(0), [], { roleCanOverdraw: true }),
    );
    expect(line?.blocked).toBeUndefined();
    expect(line?.batches).toEqual([{ batchId: null, qty: 30 * T }]);
    // An empty old-box batch does not block either.
    const [empty] = allocateCart(
      [{ productId: "pB", qty: 1000, factor: 30 }],
      ctxFor(withStock(0), [batch("o", { qty: 0, boxBase: 50 })], {
        roleCanOverdraw: true,
      }),
    );
    expect(empty?.blocked).toBeUndefined();
  });
});

describe("allocateCart (plan §6.3)", () => {
  // Pool 6 tablets, X (2027-03-31) 20, Y (2027-11-30) 300.
  const x = batch("x", { expiry: "2027-03-31", qty: 20 * T });
  const y = batch("y", { expiry: "2027-11-30", qty: 300 * T });
  const product = productB(326 * T);

  it("the worked example: box from Y, strip from X, 15 tablets from the pool and X", () => {
    const result = allocateCart(
      [
        { productId: "pB", qty: 1000, factor: 30 },
        { productId: "pB", qty: 1000, factor: 10 },
        { productId: "pB", qty: 15_000, factor: 1 },
      ],
      ctxFor(product, [y, x]),
    );
    expect(
      result.map((r) => r?.batches.map((b) => [b.batchId, b.qty])),
    ).toEqual([
      [["y", 30 * T]],
      [["x", 10 * T]],
      [
        [null, 6 * T],
        ["x", 9 * T],
      ],
    ]);
    expect(result[2]?.unitPrice).toBe(1516);
    expect(
      result.every((r) => !r?.blocked && !r?.needsManager && !r?.splitNotice),
    ).toBe(true);
  });

  it("is deterministic and leaves its input alone", () => {
    const lines = [{ productId: "pB", qty: 2000, factor: 10 }];
    const ctx = ctxFor(product, [y, x]);
    expect(allocateCart(lines, ctx)).toEqual(allocateCart(lines, ctx));
    expect(x.qty).toBe(20 * T);
  });

  it("a box that no batch holds whole is split at the strip, with a notice", () => {
    const a = batch("a", { expiry: "2027-01-31", qty: 25 * T });
    const b = batch("b", { expiry: "2027-02-28", qty: 15 * T });
    const [line] = allocateCart(
      [{ productId: "pB", qty: 1000, factor: 30 }],
      ctxFor(productB(40 * T), [a, b]),
    );
    expect(line?.batches.map((p) => [p.batchId, p.qty])).toEqual([
      ["a", 20 * T],
      ["b", 10 * T],
    ]);
    expect(line?.splitNotice).toBe(true);
  });

  it("two lines of the same product never book a batch twice", () => {
    const result = allocateCart(
      [
        { productId: "pB", qty: 1000, factor: 10 },
        { productId: "pB", qty: 2000, factor: 10 },
      ],
      ctxFor(productB(320 * T), [x, y]),
    );
    expect(
      result.map((r) => r?.batches.map((b) => [b.batchId, b.qty])),
    ).toEqual([
      [["x", 10 * T]],
      [
        ["x", 10 * T],
        ["y", 10 * T],
      ],
    ]);
  });

  it("pinned lines go first and take from their batch", () => {
    const result = allocateCart(
      [
        { productId: "pB", qty: 1000, factor: 10 },
        { productId: "pB", qty: 2000, factor: 10, pinnedBatchId: "x" },
      ],
      ctxFor(productB(320 * T), [x, y]),
    );
    expect(result[1]?.batches).toMatchObject([{ batchId: "x", qty: 20 * T }]);
    expect(result[0]?.batches).toMatchObject([{ batchId: "y", qty: 10 * T }]);
    // More than the pinned batch holds: the rest first expiry first, with a notice.
    const [short] = allocateCart(
      [{ productId: "pB", qty: 3000, factor: 10, pinnedBatchId: "x" }],
      ctxFor(productB(320 * T), [x, y]),
    );
    expect(short?.batches.map((b) => [b.batchId, b.qty])).toEqual([
      ["x", 20 * T],
      ["y", 10 * T],
    ]);
    expect(short?.pinnedShort).toBe(true);
  });

  it("a pinned expired, quarantined or merged batch is refused", () => {
    const expired = batch("old", { expiry: "2026-11-30", qty: 50 * T });
    const q = batch("q", { qty: 50 * T, status: "quarantined" });
    const merged = batch("m", { status: "merged", mergedInto: "y" });
    const ctx = ctxFor(productB(400 * T), [expired, q, merged, y]);
    const [a, b, c] = allocateCart(
      [
        { productId: "pB", qty: 1000, pinnedBatchId: "old" },
        { productId: "pB", qty: 1000, pinnedBatchId: "q" },
        { productId: "pB", qty: 1000, pinnedBatchId: "m" },
      ],
      ctx,
    );
    expect(a?.blocked).toBe("pinnedExpired");
    expect(a?.batches).toEqual([]);
    expect(b?.blocked).toBe("pinnedUnavailable");
    // A merged batch's pin follows the merge.
    expect(c?.blocked).toBeUndefined();
    expect(c?.batches).toMatchObject([{ batchId: "y", qty: T }]);
  });

  it("only expired stock left: blocked, never sold from the pool", () => {
    const expired = batch("e", { expiry: "2026-11-30", qty: 50 * T });
    const [line] = allocateCart(
      [{ productId: "pB", qty: 1000, factor: 10 }],
      ctxFor(productB(50 * T), [expired]),
    );
    expect(line?.blocked).toBe("onlyExpired");
    expect(line?.batches).toEqual([]);
    // The store-tz boundary: the last day of its month it still sells.
    const july = batch("j", { expiry: "2027-07-31", qty: 50 * T });
    const ctx = (d: string) => ctxFor(productB(50 * T), [july], { today: d });
    expect(
      allocateCart([{ productId: "pB", qty: 1000 }], ctx("2027-07-31"))[0]
        ?.blocked,
    ).toBeUndefined();
    expect(
      allocateCart([{ productId: "pB", qty: 1000 }], ctx("2027-08-01"))[0]
        ?.blocked,
    ).toBe("onlyExpired");
  });

  it("a shortage goes to the pool: free while uncounted, else a manager must allow it", () => {
    const small = batch("s", { qty: 5 * T });
    const lines = [{ productId: "pB", qty: 1000, factor: 10 }];
    const [cashier] = allocateCart(lines, ctxFor(productB(5 * T), [small]));
    expect(cashier?.batches.map((b) => [b.batchId, b.qty])).toEqual([
      ["s", 5 * T],
      [null, 5 * T],
    ]);
    expect(cashier?.needsManager).toBe(true);
    const [manager] = allocateCart(
      lines,
      ctxFor(productB(5 * T), [small], { roleCanOverdraw: true }),
    );
    expect(manager?.needsManager).toBeUndefined();
    const [uncounted] = allocateCart(
      lines,
      ctxFor(productB(5 * T, { stockStatus: "uncounted" }), [small]),
    );
    expect(uncounted?.needsManager).toBeUndefined();
    // Never takes a batch below zero.
    expect(
      Math.min(
        ...(cashier?.batches ?? [])
          .filter((b) => b.batchId)
          .map((b) => 5 * T - b.qty),
      ),
    ).toBe(0);
  });

  it("a product without trackBatch is left alone", () => {
    const grocery = { ...productB(10 * T), trackBatch: false };
    expect(
      allocateCart(
        [
          { productId: "pB", qty: 1000 },
          { productId: "zz", qty: 1000 },
        ],
        ctxFor(grocery, []),
      ),
    ).toEqual([null, null]);
  });

  it("the allocation of a line always adds up to qty × factor", () => {
    const rows = [
      batch("a", { expiry: "2027-01-31", qty: 7 * T }),
      batch("b", { expiry: "2027-02-28", qty: 13 * T }),
      batch("c", { expiry: "2027-03-31", qty: 29 * T }),
    ];
    for (const [qty, factor] of [
      [1000, 30],
      [2000, 10],
      [17_000, 1],
      [3000, 30],
    ]) {
      const [line] = allocateCart(
        [{ productId: "pB", qty, factor }],
        ctxFor(productB(52 * T), rows, { roleCanOverdraw: true }),
      );
      expect(line?.batches.reduce((n, b) => n + b.qty, 0)).toBe(qty * factor);
    }
  });
});

describe("extendsExpiry (owner-only corrections, device = server)", () => {
  const today = "2027-08-01";
  const expired = { expiry: "2027-07-31" };
  const later = { expiry: "2028-01-31" };
  it("a later expiry, or expired stock made sellable (another batch or the pool), is an extension", () => {
    expect(extendsExpiry({ expiry: "2027-12-31" }, later, today)).toBe(true);
    expect(extendsExpiry(expired, later, today)).toBe(true);
    expect(extendsExpiry(expired, null, today)).toBe(true);
  });
  it("setting expired stock aside, an earlier expiry, or stock out of the pool is not", () => {
    expect(extendsExpiry(expired, { expiry: "2027-07-31" }, today)).toBe(false);
    expect(extendsExpiry(later, { expiry: "2027-12-31" }, today)).toBe(false);
    expect(extendsExpiry(null, later, today)).toBe(false);
    expect(extendsExpiry(later, null, today)).toBe(false);
  });
});
