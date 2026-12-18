import { describe, expect, it } from "vitest";
import {
  type BatchClearance,
  CLEARANCE_MAX_DAYS,
  clearanceBpOf,
  clearanceDiscount,
  clearanceProblem,
  lineClearanceBp,
} from "../clearance";
import {
  exchangeNet,
  exchangeTender,
  noInvoiceUnitPrice,
} from "../counter-returns";
import { capCheck } from "../discount-cap";
import { resolveSplit, returnedOf, returnSplit } from "../refund";
import {
  COUNT_PULL_MAX_AGE_MS,
  COUNT_STALE_PUSH_MS,
  countBlock,
  countDeltas,
  countedBase,
  countMovementId,
  expectedAsOf,
  recountedKeys,
  staleDevices,
} from "../stock-count";

const TODAY = "2026-12-18";

describe("stock count (§12 row 63)", () => {
  const now = Date.parse("2026-12-18T10:00:00.000Z");

  it("needs online, an empty outbox and a pull under 2 minutes old", () => {
    const ok = {
      online: true,
      pendingOps: 0,
      lastPullAt: now - 60_000,
      nowMs: now,
    };
    expect(countBlock(ok)).toBeNull();
    expect(countBlock({ ...ok, online: false })).toBe("offline");
    expect(countBlock({ ...ok, pendingOps: 2 })).toBe("outbox");
    expect(
      countBlock({ ...ok, lastPullAt: now - COUNT_PULL_MAX_AGE_MS - 1 }),
    ).toBe("stalePull");
    expect(countBlock({ ...ok, lastPullAt: 0 })).toBe("stalePull");
  });

  it("lists other devices whose last push is older than 30 minutes", () => {
    const devices = [
      { deviceId: "me", lastPushAt: now - 2 * COUNT_STALE_PUSH_MS },
      { deviceId: "d1", lastPushAt: now - 60_000 },
      {
        deviceId: "d2",
        lastPushAt: new Date(now - COUNT_STALE_PUSH_MS - 1).toISOString(),
      },
      { deviceId: "d3", lastPushAt: null },
    ];
    expect(staleDevices(devices, now, "me").map((d) => d.deviceId)).toEqual([
      "d3",
      "d2",
    ]);
  });

  it("writes only counted − expected, so a sale pushed meanwhile keeps its effect", () => {
    // The device counted batch b1 at seq 100: records said 50 tabs, the shelf had 47.
    // Another device's sale of 5 tabs (made before, pushed after) reached the server at seq 104.
    const lines = [
      { productId: "p1", batchId: "b1", expected: 50_000, counted: 47_000 },
      { productId: "p1", batchId: "b2", expected: 10_000, counted: 10_000 },
      { productId: "p1", batchId: "bnew", expected: 0, counted: 6_000 },
      { productId: "p2", batchId: null, expected: 4_000, counted: 0 },
    ];
    const deltas = countDeltas(lines);
    expect(deltas.map((d) => [d.index, d.batchId, d.delta])).toEqual([
      [0, "b1", -3_000],
      [2, "bnew", 6_000],
      [3, null, -4_000],
    ]);
    // On the server: now 45 (after the sale); 45 − 3 = 42 = both effects kept.
    const current = 45_000;
    const expected = expectedAsOf(
      current,
      [
        { qtyDelta: -5_000, syncSeq: 104 },
        { qtyDelta: 20_000, syncSeq: 90 },
        { qtyDelta: -1_000, syncSeq: null },
      ],
      100,
    );
    expect(expected).toBe(50_000);
    expect(current + deltas[0].delta).toBe(42_000);
    expect(countMovementId("c1", 2)).toBe("c1:m2");
  });

  it("prefers the server's expected figure and flags a mismatch", () => {
    const [d] = countDeltas(
      [{ productId: "p1", batchId: "b1", expected: 50_000, counted: 47_000 }],
      () => 49_000,
    );
    expect(d).toMatchObject({
      expected: 49_000,
      delta: -2_000,
      expectedMismatch: true,
    });
    expect(
      countDeltas(
        [{ productId: "p1", batchId: "b1", expected: 50_000, counted: 50_000 }],
        () => undefined,
      ),
    ).toEqual([]);
  });

  it("flags a batch counted again within 24 hours", () => {
    const earlier = [
      { productId: "p1", batchId: "b1", createdAt: "2026-12-18T01:00:00.000Z" },
      { productId: "p1", batchId: "b2", createdAt: "2026-12-16T01:00:00.000Z" },
      { productId: "p2", batchId: null, createdAt: "2026-12-18T02:00:00.000Z" },
      {
        productId: "p1",
        batchId: "b3",
        createdAt: "2026-12-18T02:00:00.000Z",
        refId: "c1",
      },
    ];
    expect(
      recountedKeys(
        [
          { productId: "p1", batchId: "b1" },
          { productId: "p1", batchId: "b2" },
          { productId: "p1", batchId: "b3" },
          { productId: "p2", batchId: null },
        ],
        earlier,
        now,
        "c1",
      ),
    ).toEqual(["b1", "pool:p2"]);
  });

  it("adds a count typed in several levels", () => {
    expect(countedBase([{ qty: 8_000, factor: 10 }, { qty: 3_000 }])).toBe(
      83_000,
    );
  });
});

describe("clearance discount (§12 row 101)", () => {
  const near = {
    expiry: "2027-01-31",
    clearance: { bp: 2_000, until: "2026-12-31" },
  };

  it("applies while today ≤ until and the batch has not expired", () => {
    expect(clearanceBpOf(near, TODAY)).toBe(2_000);
    expect(clearanceBpOf(near, "2026-12-31")).toBe(2_000);
    expect(clearanceBpOf(near, "2027-01-01")).toBe(0);
    expect(
      clearanceBpOf({ expiry: "2026-12-17", clearance: near.clearance }, TODAY),
    ).toBe(0);
    expect(clearanceBpOf({ expiry: "2027-01-31" }, TODAY)).toBe(0);
    expect(
      clearanceBpOf(
        { expiry: "2027-01-31", clearance: { bp: 0, until: "2026-12-31" } },
        TODAY,
      ),
    ).toBe(0);
  });

  it("gives a line the lowest share of its batches, none with any pool", () => {
    const batches = new Map<
      string,
      { expiry: string; clearance?: BatchClearance | null }
    >([
      ["b1", near],
      [
        "b2",
        { expiry: "2027-02-28", clearance: { bp: 1_500, until: "2027-01-15" } },
      ],
      ["b3", { expiry: "2027-02-28" }],
    ]);
    expect(
      lineClearanceBp([{ batchId: "b1", qty: 10_000 }], batches, TODAY),
    ).toBe(2_000);
    expect(
      lineClearanceBp(
        [
          { batchId: "b1", qty: 5_000 },
          { batchId: "b2", qty: 5_000 },
        ],
        batches,
        TODAY,
      ),
    ).toBe(1_500);
    expect(
      lineClearanceBp(
        [
          { batchId: "b1", qty: 5_000 },
          { batchId: null, qty: 5_000 },
        ],
        batches,
        TODAY,
      ),
    ).toBe(0);
    expect(
      lineClearanceBp([{ batchId: "b3", qty: 1_000 }], batches, TODAY),
    ).toBe(0);
    expect(lineClearanceBp([], batches, TODAY)).toBe(0);
  });

  it("is set only on near-expiry batches, ending by the expiry", () => {
    const b = { expiry: "2027-01-31" };
    expect(clearanceProblem(null, b, TODAY)).toBeNull();
    expect(
      clearanceProblem({ bp: 2_000, until: "2026-12-31" }, b, TODAY),
    ).toBeNull();
    expect(clearanceProblem({ bp: 0, until: "2026-12-31" }, b, TODAY)).toBe(
      "invalidNumber",
    );
    expect(
      clearanceProblem(
        { bp: 2_000, until: "2026-12-31" },
        { expiry: "2026-12-01" },
        TODAY,
      ),
    ).toBe("expired");
    expect(
      clearanceProblem(
        { bp: 2_000, until: "2026-12-31" },
        { expiry: "2027-06-30" },
        TODAY,
      ),
    ).toBe("notNearExpiry");
    expect(clearanceProblem({ bp: 2_000, until: "2026-12-17" }, b, TODAY)).toBe(
      "untilPast",
    );
    expect(clearanceProblem({ bp: 2_000, until: "2027-02-01" }, b, TODAY)).toBe(
      "untilAfterExpiry",
    );
    expect(CLEARANCE_MAX_DAYS).toBe(90);
  });

  it("is exempt from the cashier cap", () => {
    // ৳100 line, 20% clearance (৳20 off), cashier cap 10%.
    const line = {
      qty: 1_000,
      listPrice: 10_000,
      unitPrice: 10_000,
      discount: 2_000,
    };
    expect(capCheck([line], 0, 1_000).ok).toBe(false);
    expect(capCheck([{ ...line, exemptBp: 2_000 }], 0, 1_000)).toMatchObject({
      ok: true,
      limit: 1_000 + 1_000 + 1,
    });
    // Beyond the clearance it is the cashier's again.
    expect(
      capCheck([{ ...line, discount: 3_200, exemptBp: 2_000 }], 0, 1_000).ok,
    ).toBe(false);
    // A clearance below the cashier's own cap changes nothing.
    expect(capCheck([{ ...line, exemptBp: 500 }], 0, 1_000).limit).toBe(
      capCheck([line], 0, 1_000).limit,
    );
    expect(clearanceDiscount({ listPrice: 1_200, qty: 2_000 }, 2_000)).toBe(
      480,
    );
  });
});

describe("exchange and invoice-less returns (§12 rows 49, 50)", () => {
  it("shows the net once", () => {
    expect(exchangeNet(12_000, 20_000)).toEqual({
      net: 8_000,
      customerPays: 8_000,
      shopPays: 0,
    });
    expect(exchangeNet(20_000, 12_000)).toEqual({
      net: -8_000,
      customerPays: 0,
      shopPays: 8_000,
    });
    expect(exchangeTender(12_000, 20_000, 8_000)).toEqual({
      tendered: 20_000,
      change: 0,
    });
    expect(exchangeTender(20_000, 12_000, 0)).toEqual({
      tendered: 20_000,
      change: 8_000,
    });
  });

  it("refunds an invoice-less return at the current batch cost", () => {
    // ৳2 a tablet on average; a strip of 10.
    expect(
      noInvoiceUnitPrice({ costTotal: 2_000, costQty: 10_000 }, 150, 10),
    ).toBe(2_000);
    expect(noInvoiceUnitPrice({ costTotal: 0, costQty: 0 }, 150, 10)).toBe(
      1_500,
    );
    expect(noInvoiceUnitPrice(null, 150)).toBe(150);
  });
});

describe("a return settled later moves no money when made", () => {
  it("splits to nothing", () => {
    expect(returnSplit({ total: 5_000, settlement: "later" })).toEqual({
      cashBack: 0,
      credited: 0,
    });
    expect(
      returnSplit({
        total: 5_000,
        settlement: "later",
        cashBack: 0,
        credited: 0,
      }),
    ).toEqual({ cashBack: 0, credited: 0 });
    expect(resolveSplit(5_000, { settlement: "later" }, true)).toEqual({
      cashBack: 0,
      credited: 0,
    });
    expect(
      returnedOf([{ lines: [], settlement: "later", total: 5_000 }]).credited,
    ).toBe(0);
    // Unchanged for everything else.
    expect(returnSplit({ total: 5_000, settlement: "credit" })).toEqual({
      cashBack: 0,
      credited: 5_000,
    });
    expect(resolveSplit(5_000, { cashBack: 1_000 }, true)).toEqual({
      cashBack: 1_000,
      credited: 4_000,
    });
  });
});
