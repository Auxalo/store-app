import { describe, expect, it } from "vitest";
import {
  batchReturnValue,
  COMPANY_RETURN_WINDOW_DAYS,
  companyReturnCandidates,
  companyReturnState,
  isSettlementDoc,
  moneyStuck,
  moneyStuckAge,
  type ReturnBatchFacts,
  type ReturnProductFacts,
  replacementLanded,
  returnNeedsManager,
  settlementIds,
  settlementProblem,
  settlementTotal,
  stripBaseOf,
  suggestedReturnQty,
} from "../company-returns";

const TODAY = "2026-12-18";

const product = (
  id: string,
  extra: Partial<ReturnProductFacts> = {},
): ReturnProductFacts => ({
  id,
  name: id.toUpperCase(),
  unit: "tab",
  packs: [
    { unit: "strip", base: 10 },
    { unit: "box", base: 100 },
  ],
  purchasePrice: 150, // ৳1.50 a tablet
  companyId: "co_sq",
  companyName: "Square",
  ...extra,
});

const batch = (
  id: string,
  productId: string,
  expiry: string,
  qty: number,
  extra: Partial<ReturnBatchFacts> = {},
): ReturnBatchFacts => ({
  id,
  productId,
  batchNo: id.toUpperCase(),
  expiry,
  qty,
  costTotal: Math.round((qty / 1000) * 200), // ৳2 a tablet
  costQty: qty,
  status: "active",
  supplierId: null,
  ...extra,
});

describe("settlement ids", () => {
  it("names every record a settlement writes after it", () => {
    expect(settlementIds.ledger("s1")).toBe("s1:l");
    expect(settlementIds.purchase("s1")).toBe("s1:pu");
    expect(settlementIds.movement("s1", 2)).toBe("s1:pu:m2");
    expect(settlementIds.voidLedger("s1")).toBe("s1:vl");
  });

  it("tells a settlement record from a return", () => {
    expect(isSettlementDoc({ kind: "settlement" })).toBe(true);
    expect(isSettlementDoc({ kind: "purchase", type: "settlement" })).toBe(
      true,
    );
    expect(isSettlementDoc({ kind: "purchase" })).toBe(false);
    expect(isSettlementDoc(null)).toBe(false);
  });
});

describe("whole strips (§12 rows 58, 59)", () => {
  it("uses the strip level, or 1 base unit without one", () => {
    expect(stripBaseOf(product("a"))).toBe(10);
    expect(stripBaseOf({ packs: [{ unit: "box", base: 5 }] })).toBe(1);
    expect(stripBaseOf({})).toBe(1);
  });

  it("suggests floor(max(0, qty) / strip) strips", () => {
    expect(suggestedReturnQty(37_000, 10)).toEqual({
      strips: 3,
      qtyBase: 30_000,
    });
    expect(suggestedReturnQty(9_000, 10)).toEqual({ strips: 0, qtyBase: 0 });
    // A negative (oversold) batch suggests nothing.
    expect(suggestedReturnQty(-20_000, 10)).toEqual({ strips: 0, qtyBase: 0 });
    // No strip level: whole base units.
    expect(suggestedReturnQty(2_500, 1)).toEqual({ strips: 2, qtyBase: 2_000 });
  });

  it("needs a manager for more than the batch holds", () => {
    expect(returnNeedsManager(30_000, 37_000)).toBe(false);
    expect(returnNeedsManager(37_000, 37_000)).toBe(false);
    expect(returnNeedsManager(40_000, 37_000)).toBe(true);
    expect(returnNeedsManager(10_000, -5_000)).toBe(true);
  });

  it("values a line at the batch's average cost", () => {
    const b = { costTotal: 2_000, costQty: 10_000 };
    expect(batchReturnValue(b, 150, 5_000)).toBe(1_000);
    expect(batchReturnValue(b, 150, 10_000)).toBe(2_000);
    // No costed stock: the product's purchase price.
    expect(batchReturnValue({ costTotal: 0, costQty: 0 }, 150, 4_000)).toBe(
      600,
    );
  });
});

describe("companyReturnCandidates (§12 row 57)", () => {
  const products = [
    product("napa", { companyId: "co_beximco", companyName: "Beximco" }),
    product("seclo"),
    product("ace", { companyId: "co_unknown", companyName: "Unknown Ltd" }),
    product("noco", { companyId: null, companyName: null }),
  ];
  const suppliers = [
    { id: "s_depot", name: "Square depot", companyIds: ["co_sq"] },
    { id: "s_bex", name: "Beximco rep", companyIds: ["co_beximco"] },
    { id: "s_whole", name: "Wholesaler" },
  ];

  it("lists expired and ≤ 90-day batches only, grouped by company → supplier", () => {
    const groups = companyReturnCandidates({
      batches: [
        batch("b1", "seclo", "2026-11-30", 37_000, { supplierId: "s_whole" }),
        batch("b2", "seclo", "2027-02-10", 20_000),
        batch("b3", "seclo", "2027-12-31", 50_000), // far: left out
        batch("b4", "napa", "2027-01-31", 15_000),
        batch("b5", "ace", "2026-12-01", 12_000, { supplierId: "s_whole" }),
        batch("b6", "noco", "2026-12-01", 12_000),
        batch("b7", "seclo", "2026-10-01", 0), // empty: left out
        batch("b8", "seclo", "2026-10-01", 5_000, { status: "merged" }),
      ],
      products,
      suppliers,
      today: TODAY,
    });
    expect(
      groups.map((g) => [g.companyName, g.supplierName, g.via, g.lines.length]),
    ).toEqual([
      ["Beximco", "Beximco rep", "company", 1],
      ["Square", "Square depot", "company", 2],
      // Unmapped company: falls back to the batch's supplier.
      ["Unknown Ltd", "Wholesaler", "batch", 1],
      // Neither: "কোম্পানি ঠিক করুন".
      ["", "", "none", 1],
    ]);
    const square = groups[1];
    expect(square.lines.map((l) => [l.batchId, l.state, l.reason])).toEqual([
      ["b1", "expired", "expired"],
      ["b2", "near_expiry", "near_expiry"],
    ]);
    expect(square.lines[0]).toMatchObject({
      suggestedStrips: 3,
      suggestedQtyBase: 30_000,
      stripBase: 10,
      value: batchReturnValue(
        { costTotal: 7_400, costQty: 37_000 },
        150,
        30_000,
      ),
    });
    expect(square.value).toBe(
      square.lines.reduce((sum, l) => sum + l.value, 0),
    );
  });

  it("prefers the batch's own supplier when several bring the company", () => {
    const groups = companyReturnCandidates({
      batches: [
        batch("b1", "seclo", "2026-12-20", 10_000, { supplierId: "s_2" }),
        batch("b2", "seclo", "2026-12-20", 10_000, { supplierId: null }),
      ],
      products,
      suppliers: [
        { id: "s_2", name: "Zeta", companyIds: ["co_sq"] },
        { id: "s_1", name: "Alpha", companyIds: ["co_sq"] },
      ],
      today: TODAY,
    });
    expect(groups.map((g) => [g.supplierId, g.lines[0].batchId])).toEqual([
      ["s_1", "b2"],
      ["s_2", "b1"],
    ]);
  });

  it("keeps a negative batch with no suggestion, and marks set-aside stock", () => {
    const [group] = companyReturnCandidates({
      batches: [
        batch("b1", "seclo", "2026-12-01", -4_000),
        batch("bq", "seclo", "2026-12-01", 8_000, {
          status: "quarantined",
          quarantineOf: "b1",
        }),
      ],
      products,
      suppliers,
      today: TODAY,
    });
    const byId = new Map(group.lines.map((l) => [l.batchId, l]));
    expect(byId.get("b1")).toMatchObject({
      suggestedQtyBase: 0,
      value: 0,
      setAside: false,
    });
    expect(byId.get("bq")).toMatchObject({
      suggestedStrips: 0,
      setAside: true,
    });
  });

  it("uses the fixed 90-day window", () => {
    expect(COMPANY_RETURN_WINDOW_DAYS).toBe(90);
    const at = (expiry: string) =>
      companyReturnCandidates({
        batches: [batch("b", "seclo", expiry, 10_000)],
        products,
        suppliers,
        today: TODAY,
      }).length;
    expect(at("2027-03-18")).toBe(1); // 90 days
    expect(at("2027-03-19")).toBe(0); // 91 days
    expect(at("9999-12-31")).toBe(0); // no expiry
  });
});

describe("settlement status (§12 rows 53–56)", () => {
  it("is open until credited + cash + replacement + write-off reaches the value", () => {
    const ret = { total: 10_000 };
    expect(companyReturnState(ret, [])).toMatchObject({
      status: "open",
      remaining: 10_000,
      activeSettlements: 0,
    });
    // Credit later (row 53).
    expect(
      companyReturnState(ret, [{ credited: 6_000 }, { cashBack: 4_000 }]),
    ).toMatchObject({ status: "settled", remaining: 0, loss: 0, gain: 0 });
    // Replacement goods (row 54).
    expect(
      companyReturnState(ret, [{ replacementValue: 10_000 }]),
    ).toMatchObject({ status: "settled", recovered: 10_000 });
  });

  it("shows a credit at TP as a loss once written off (row 55)", () => {
    const state = companyReturnState({ total: 10_000 }, [{ credited: 9_000 }]);
    expect(state).toMatchObject({ status: "open", remaining: 1_000, loss: 0 });
    expect(
      companyReturnState({ total: 10_000 }, [
        { credited: 9_000 },
        { writeOff: 1_000 },
      ]),
    ).toMatchObject({ status: "settled", loss: 1_000, writtenOff: 1_000 });
  });

  it("writes off a refusal (row 56) and ignores cancelled settlements", () => {
    expect(
      companyReturnState({ total: 5_000 }, [{ writeOff: 5_000 }]),
    ).toMatchObject({ status: "settled", loss: 5_000, recovered: 0 });
    expect(
      companyReturnState({ total: 5_000 }, [
        { credited: 5_000, status: "voided" },
      ]),
    ).toMatchObject({ status: "open", remaining: 5_000, activeSettlements: 0 });
    expect(
      companyReturnState({ total: 5_000, status: "voided" }, []).status,
    ).toBe("voided");
  });

  it("counts a company that credits more as a gain", () => {
    expect(
      companyReturnState({ total: 5_000 }, [{ credited: 5_500 }]),
    ).toMatchObject({ status: "settled", gain: 500, loss: 0 });
  });

  it("checks a settlement before it is saved", () => {
    expect(
      settlementTotal({
        credited: 1,
        cashBack: 2,
        writeOff: 3,
        replacementValue: 4,
      }),
    ).toBe(10);
    expect(settlementProblem({}, true)).toBe("empty");
    expect(settlementProblem({ credited: 100 }, false)).toBe("supplierForDue");
    expect(settlementProblem({ cashBack: 100 }, false)).toBeNull();
  });
});

describe("replacementLanded (§12 row 54)", () => {
  it("spreads the claim by TP × qty, exactly", () => {
    // 10 strips at ৳20 and 5 strips at ৳60: weights 200 : 300.
    const shares = replacementLanded(
      [
        { freeQty: 10_000, factor: 10, tp: 2_000 },
        { freeQty: 5_000, factor: 10, tp: 6_000 },
      ],
      45_001,
    );
    expect(shares).toEqual([18_000, 27_001]);
    expect(shares[0] + shares[1]).toBe(45_001);
  });

  it("spreads by base quantity when no TP is known", () => {
    expect(
      replacementLanded(
        [
          { freeQty: 1_000, factor: 10, tp: 0 },
          { freeQty: 3_000, factor: 10, tp: 0 },
        ],
        1_000,
      ),
    ).toEqual([250, 750]);
  });
});

describe("moneyStuck", () => {
  const ret = (
    id: string,
    createdAt: string,
    total: number,
    extra: Record<string, unknown> = {},
  ) => ({
    id,
    returnNo: id.toUpperCase(),
    createdAt,
    settlement: "later",
    total,
    companyId: "co_sq",
    companyName: "Square",
    partyId: "s1",
    partyName: "Depot",
    ...extra,
  });

  it("buckets ages", () => {
    expect(moneyStuckAge(0)).toBe("0-30");
    expect(moneyStuckAge(30)).toBe("0-30");
    expect(moneyStuckAge(31)).toBe("31-60");
    expect(moneyStuckAge(90)).toBe("61-90");
    expect(moneyStuckAge(180)).toBe("91-180");
    expect(moneyStuckAge(181)).toBe("180+");
  });

  it("sums what is still open by company and age (store time zone)", () => {
    const out = moneyStuck({
      returns: [
        // 2026-12-17T20:00Z is the 18th in Dhaka: 0 days.
        ret("r1", "2026-12-17T20:00:00.000Z", 10_000),
        ret("r2", "2026-10-01T06:00:00.000Z", 5_000, {
          companyId: "co_bex",
          companyName: "Beximco",
        }),
        ret("r3", "2026-01-01T06:00:00.000Z", 4_000),
        ret("r4", "2026-12-01T06:00:00.000Z", 3_000), // fully settled
        ret("r5", "2026-12-01T06:00:00.000Z", 3_000, { status: "voided" }),
        ret("r6", "2026-12-01T06:00:00.000Z", 3_000, { settlement: "credit" }),
      ],
      settlements: [
        { returnId: "r1", credited: 4_000 },
        { returnId: "r4", cashBack: 3_000 },
        { returnId: "r3", credited: 4_000, status: "voided" },
      ],
      today: TODAY,
      timeZone: "Asia/Dhaka",
    });
    expect(out.total).toBe(6_000 + 5_000 + 4_000);
    expect(out.rows.map((r) => [r.id, r.ageDays, r.age, r.remaining])).toEqual([
      ["r3", 351, "180+", 4_000],
      ["r2", 78, "61-90", 5_000],
      ["r1", 0, "0-30", 6_000],
    ]);
    expect(out.byCompany).toEqual([
      {
        companyId: "co_sq",
        companyName: "Square",
        amount: 10_000,
        count: 2,
        oldestDays: 351,
      },
      {
        companyId: "co_bex",
        companyName: "Beximco",
        amount: 5_000,
        count: 1,
        oldestDays: 78,
      },
    ]);
    expect(out.byAge).toEqual([
      { age: "0-30", amount: 6_000, count: 1 },
      { age: "31-60", amount: 0, count: 0 },
      { age: "61-90", amount: 5_000, count: 1 },
      { age: "91-180", amount: 0, count: 0 },
      { age: "180+", amount: 4_000, count: 1 },
    ]);
  });
});
