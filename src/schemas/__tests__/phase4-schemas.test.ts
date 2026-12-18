import { describe, expect, it } from "vitest";
import { COMMANDS, entityIdsOf } from "@/commands/definitions";
import { batchUpdateInput, stockCountInput, stockCountPayload } from "../batch";
import {
  purchaseReturnInput,
  purchaseReturnPayload,
  purchaseReturnSettleInput,
  purchaseReturnSettlePayload,
  purchaseReturnSettleVoidPayload,
  saleReturnInput,
  saleReturnPayload,
} from "../return";
import { saleCreateInput, saleCreatePayload } from "../sale";

const issues = (r: {
  success: boolean;
  error?: { issues: Array<{ path: PropertyKey[]; message: string }> };
}) =>
  r.success
    ? []
    : (r.error?.issues ?? []).map((i) => `${i.path.join(".")}:${i.message}`);

const companyLine = {
  itemIndex: 0,
  productId: "p1",
  productName: "Seclo 20",
  unit: "strip",
  qty: 3_000,
  factor: 10,
  qtyBase: 30_000,
  unitCost: 2_000,
  batchId: "b_1",
  reason: "expired",
};

describe("purchaseReturn.create part 2", () => {
  it("takes a company return without a purchase, settled later", () => {
    const r = purchaseReturnInput.parse({
      id: "r1",
      supplierId: "s1",
      lines: [companyLine],
      settlement: "later",
      repName: "Karim",
      slipNo: "SL-12",
      companyId: "co_sq",
      companyName: "Square",
    });
    expect(r).toMatchObject({
      settlement: "later",
      repName: "Karim",
      slipNo: "SL-12",
    });
    expect(r.purchaseId).toBeUndefined();
    expect(r.lines[0].reason).toBe("expired");
  });

  it("needs a supplier and base-unit, batch-named lines without a purchase", () => {
    expect(
      issues(
        purchaseReturnInput.safeParse({
          id: "r1",
          lines: [{ ...companyLine, qtyBase: undefined, batchId: undefined }],
          settlement: "later",
        }),
      ),
    ).toEqual([
      "supplierId:required",
      "lines.0.qtyBase:required",
      "lines.0.batchId:required",
    ]);
    // The pool is a batch too (null).
    expect(
      purchaseReturnInput.safeParse({
        id: "r1",
        supplierId: "s1",
        lines: [{ ...companyLine, batchId: null }],
      }).success,
    ).toBe(true);
  });

  it("takes no cash now when settled later, and refuses an unknown reason", () => {
    expect(
      issues(
        purchaseReturnInput.safeParse({
          id: "r1",
          supplierId: "s1",
          lines: [companyLine],
          settlement: "later",
          cashBack: 100,
        }),
      ),
    ).toEqual(["cashBack:invalidNumber"]);
    expect(
      purchaseReturnInput.safeParse({
        id: "r1",
        supplierId: "s1",
        lines: [{ ...companyLine, reason: "bored" }],
      }).success,
    ).toBe(false);
  });

  it("still reads an older return against a purchase", () => {
    const old = purchaseReturnPayload.parse({
      id: "r1",
      purchaseId: "pu1",
      returnNo: "PR-1",
      supplierId: null,
      lines: [
        {
          itemIndex: 0,
          productId: "p1",
          productName: "Rice",
          unit: "kg",
          qty: 1_000,
          unitCost: 5_000,
        },
      ],
    });
    expect(old.settlement).toBe("credit");
    expect(
      entityIdsOf("purchaseReturn.create", {
        ...old,
        supplierId: "s1",
        lines: [{ ...old.lines[0], batchId: "b_1" }],
      }),
    ).toEqual(["r1", "p1", "s1", "b_1"]);
  });
});

describe("purchaseReturn.settle", () => {
  const replacement = {
    value: 45_000,
    date: "2026-12-18",
    lines: [
      {
        productId: "p2",
        productName: "Maxpro 20",
        unit: "strip",
        factor: 10,
        freeQty: 10_000,
        tp: 2_000,
        batchNo: "MX1",
        expiry: "2028-06-30",
        batchId: "b_9",
      },
      {
        productId: "p3",
        productName: "Gauze",
        unit: "pcs",
        freeQty: 5_000,
        tp: 6_000,
      },
    ],
  };

  it("takes credit, cash, write-off and replacement goods", () => {
    const s = purchaseReturnSettleInput.parse({
      id: "s1",
      returnId: "r1",
      credited: 1_000,
      cashBack: 2_000,
      writeOff: 500,
      replacement,
      replacementPurchaseId: "s1:pu",
    });
    expect(s).toMatchObject({ method: "cash", notes: "" });
    expect(s.replacement?.lines[1]).toMatchObject({
      factor: 1,
      batchId: null,
      expiry: null,
    });
  });

  it("refuses an empty settlement and a replacement purchase named otherwise", () => {
    expect(
      issues(purchaseReturnSettleInput.safeParse({ id: "s1", returnId: "r1" })),
    ).toEqual(["credited:settlementEmpty"]);
    expect(
      issues(
        purchaseReturnSettleInput.safeParse({
          id: "s1",
          returnId: "r1",
          replacement,
          replacementPurchaseId: "other",
        }),
      ),
    ).toEqual(["replacementPurchaseId:invalidNumber"]);
    expect(
      issues(
        purchaseReturnSettleInput.safeParse({
          id: "s1",
          returnId: "r1",
          cashBack: 10,
          replacementPurchaseId: "s1:pu",
        }),
      ),
    ).toEqual(["replacementPurchaseId:invalidNumber"]);
    // A batch line needs its expiry.
    expect(
      purchaseReturnSettleInput.safeParse({
        id: "s1",
        returnId: "r1",
        replacement: {
          ...replacement,
          lines: [{ ...replacement.lines[0], expiry: null }],
        },
      }).success,
    ).toBe(false);
  });

  it("needs the replacement purchase number on the payload, and names every record", () => {
    expect(
      issues(
        purchaseReturnSettlePayload.safeParse({
          id: "s1",
          returnId: "r1",
          supplierId: "sup",
          replacement,
        }),
      ),
    ).toEqual(["replacementPurchaseNo:required"]);
    const p = purchaseReturnSettlePayload.parse({
      id: "s1",
      returnId: "r1",
      supplierId: "sup",
      credited: 1_000,
      replacement,
      replacementPurchaseNo: "P-A-2612-0003",
    });
    expect(entityIdsOf("purchaseReturn.settle", p)).toEqual([
      "s1",
      "r1",
      "sup",
      "s1:l",
      "s1:pu",
      "s1:pu:m0",
      "s1:pu:m1",
      "p2",
      "p3",
      "b_9",
    ]);
    expect(
      entityIdsOf(
        "purchaseReturn.settle",
        purchaseReturnSettlePayload.parse({
          id: "s2",
          returnId: "r1",
          supplierId: null,
          cashBack: 500,
        }),
      ),
    ).toEqual(["s2", "r1"]);
    expect(COMMANDS["purchaseReturn.settle"]).toMatchObject({
      collection: "returns",
      permission: "purchase.manage",
    });
  });

  it("cancels a settlement", () => {
    const v = purchaseReturnSettleVoidPayload.parse({
      settleId: "s1",
      returnId: "r1",
      supplierId: "sup",
      credited: 1_000,
      cashBack: 2_000,
      lines: [
        { productId: "p2", qty: 100_000, batchId: "b_9", costDelta: 18_000 },
      ],
    });
    expect(v.reason).toBe("");
    expect(entityIdsOf("purchaseReturn.settleVoid", v)).toEqual([
      "s1",
      "r1",
      "sup",
      "s1:vl",
      "s1:pu",
      "p2",
      "b_9",
    ]);
    expect(
      entityIdsOf(
        "purchaseReturn.settleVoid",
        purchaseReturnSettleVoidPayload.parse({ settleId: "s1", credited: 0 }),
      ),
    ).toEqual(["s1"]);
    expect(COMMANDS["purchaseReturn.settleVoid"].permission).toBe(
      "purchase.manage",
    );
  });
});

describe("stock.count", () => {
  const count = {
    id: "c1",
    asOfSyncSeq: 120,
    lines: [
      { productId: "p1", batchId: "b_1", expected: 50_000, counted: 47_000 },
      { productId: "p1", batchId: null, expected: -2_000, counted: 0 },
      {
        productId: "p2",
        batchId: "b_new",
        expected: 0,
        counted: 6_000,
        newBatch: { batchId: "b_new", batchNo: "NEW1", expiry: "2027-08-31" },
      },
    ],
  };

  it("takes counts, a new batch found on the shelf, and names every record", () => {
    const c = stockCountInput.parse(count);
    expect(c.scope).toBe("");
    expect(
      entityIdsOf(
        "stock.count",
        stockCountPayload.parse({ ...count, costs: [-600, 0, 1_200] }),
      ),
    ).toEqual(["c1", "p1", "p2", "b_1", "b_new"]);
    expect(COMMANDS["stock.count"]).toMatchObject({
      collection: "products",
      permission: "stock.adjust",
    });
  });

  it("refuses a batch counted twice, a negative count, and a new batch with an expected figure", () => {
    expect(
      issues(
        stockCountInput.safeParse({
          ...count,
          lines: [count.lines[0], count.lines[0]],
        }),
      ),
    ).toEqual(["lines.1.batchId:sameBatch"]);
    expect(
      stockCountInput.safeParse({
        ...count,
        lines: [{ ...count.lines[0], counted: -1 }],
      }).success,
    ).toBe(false);
    expect(
      issues(
        stockCountInput.safeParse({
          ...count,
          lines: [{ ...count.lines[2], expected: 5 }],
        }),
      ),
    ).toEqual(["lines.0.newBatch.batchId:invalidBatch"]);
  });
});

describe("batch clearance via batch.update", () => {
  it("sets and clears a clearance", () => {
    expect(
      batchUpdateInput.parse({
        batchId: "b_1",
        productId: "p1",
        changes: { clearance: { bp: 2_000, until: "2026-12-31" } },
      }).changes.clearance,
    ).toEqual({ bp: 2_000, until: "2026-12-31" });
    expect(
      batchUpdateInput.parse({
        batchId: "b_1",
        productId: "p1",
        changes: { clearance: null },
      }).changes.clearance,
    ).toBeNull();
    expect(
      batchUpdateInput.safeParse({
        batchId: "b_1",
        productId: "p1",
        changes: { clearance: { bp: 0, until: "2026-12-31" } },
      }).success,
    ).toBe(false);
  });
});

describe("customer returns: invoice-less and exchange", () => {
  const line = {
    itemIndex: 0,
    productId: "p1",
    productName: "Napa",
    unit: "strip",
    qty: 1_000,
    factor: 10,
    qtyBase: 10_000,
    unitPrice: 2_000,
  };

  it("takes an invoice-less return only unrestocked and with a reason", () => {
    const r = saleReturnInput.parse({
      id: "r1",
      noInvoice: true,
      restock: false,
      notes: "bought elsewhere, sealed",
      lines: [{ ...line, restock: false }],
    });
    expect(r.saleId).toBeUndefined();
    expect(
      issues(
        saleReturnInput.safeParse({ id: "r1", noInvoice: true, lines: [line] }),
      ),
    ).toEqual(["restock:noInvoiceRestock", "notes:required"]);
    expect(
      issues(
        saleReturnInput.safeParse({
          id: "r1",
          noInvoice: true,
          saleId: "s1",
          restock: false,
          notes: "x",
          lines: [line],
        }),
      ),
    ).toEqual(["saleId:invalidNumber"]);
    expect(
      issues(saleReturnInput.safeParse({ id: "r1", lines: [line] })),
    ).toEqual(["saleId:required"]);
    // The pushed payload is checked the same way.
    expect(
      saleReturnPayload.safeParse({
        id: "r1",
        noInvoice: true,
        restock: false,
        notes: "x",
        returnNo: "R-1",
        customerId: null,
        lines: [line],
      }).success,
    ).toBe(true);
  });

  it("links an exchange both ways", () => {
    expect(
      saleReturnInput.parse({
        id: "r1",
        saleId: "s1",
        exchangeSaleId: "s2",
        lines: [line],
      }).exchangeSaleId,
    ).toBe("s2");
    const sale = {
      id: "s2",
      exchangeOf: "r1",
      lines: [
        {
          productId: "p1",
          productName: "Napa",
          unit: "strip",
          qty: 1_000,
          factor: 10,
          listPrice: 2_000,
          unitPrice: 2_000,
          discount: 400,
          clearanceBp: 2_000,
        },
      ],
      tendered: 1_600,
    };
    const parsed = saleCreateInput.parse(sale);
    expect(parsed.exchangeOf).toBe("r1");
    expect(parsed.lines[0].clearanceBp).toBe(2_000);
    // The server drops an odd clearance figure rather than refusing the sale.
    const pushed = saleCreatePayload.parse({
      ...sale,
      invoiceNo: "A-1",
      lines: [{ ...sale.lines[0], clearanceBp: 99_999 }],
    });
    expect(pushed.lines[0].clearanceBp).toBeUndefined();
  });
});
