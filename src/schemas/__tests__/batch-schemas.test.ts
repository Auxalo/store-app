import { describe, expect, it } from "vitest";
import {
  COMMANDS,
  entityIdsOf,
  SYNC_COLLECTIONS,
} from "@/commands/definitions";
import { PHARMACY_PROFILE_SETTING_KEY } from "@/lib/business-type";
import {
  batchMergeInput,
  batchTransferInput,
  batchUpdateInput,
  stockOpeningInput,
} from "../batch";
import { productChangesSchema, stockAdjustInput } from "../product";
import { purchaseCreateInput, purchaseLineInput } from "../purchase";
import {
  purchaseReturnInput,
  returnVoidPayload,
  saleReturnInput,
  saleReturnPayload,
} from "../return";
import { saleCreateInput, saleCreatePayload } from "../sale";
import { settingSetInput } from "../setting";

const T = 1000;
const line = {
  productId: "pB",
  productName: "Product B",
  unit: "strip",
  qty: 1000,
  factor: 10,
  listPrice: 15_166,
  unitPrice: 15_166,
  priceRef: { batchId: "b_x", mrp: 45_500, mrpPer: 30 },
};
const sale = { id: "s1", lines: [line], tendered: 15_166 };
const parts = (n: number, each: number) =>
  Array.from({ length: n }, (_, i) => ({ batchId: `b_${i}`, qty: each }));

describe("sale line allocations", () => {
  it("the device's allocations add up to qty × factor, at most 20", () => {
    const ok = {
      ...sale,
      lines: [
        {
          ...line,
          batches: [
            { batchId: null, qty: 6 * T },
            {
              batchId: "b_x",
              qty: 4 * T,
              batchNo: "X",
              expiry: "2027-03-31",
              mrp: 45_500,
              mrpPer: 30,
            },
          ],
        },
      ],
    };
    expect(saleCreateInput.safeParse(ok).success).toBe(true);
    const wrongSum = {
      ...sale,
      lines: [{ ...line, batches: [{ batchId: "b_x", qty: 9 * T }] }],
    };
    expect(saleCreateInput.safeParse(wrongSum).success).toBe(false);
    const tooMany = {
      ...sale,
      lines: [{ ...line, qty: 21_000, factor: 1, batches: parts(21, T) }],
    };
    expect(saleCreateInput.safeParse(tooMany).success).toBe(false);
  });

  it("the pushed payload stays lenient, so a sale never vanishes from the device", () => {
    const pushed = { ...sale, invoiceNo: "A-1" };
    for (const batches of [
      [{ batchId: "b_x", qty: 9 * T }],
      parts(25, 400),
      [{ batchId: "b_x", qty: 0, expiry: "garbage" }],
    ])
      expect(
        saleCreatePayload.safeParse({
          ...pushed,
          lines: [{ ...line, batches }],
        }).success,
      ).toBe(true);
    // A grocery line has none.
    const plain = saleCreatePayload.parse({
      ...pushed,
      lines: [{ ...line, factor: 1, unit: "pcs", priceRef: undefined }],
    });
    expect(plain.lines[0]).not.toHaveProperty("batches");
  });

  it("sale.create and sale.void name every batch they touch", () => {
    const ids = entityIdsOf("sale.create", {
      id: "s1",
      customerId: null,
      lines: [
        { productId: "pB", batches: [{ batchId: null }, { batchId: "b_x" }] },
        { productId: "pB", batches: [{ batchId: "b_y" }, { batchId: "b_x" }] },
        { productId: "pG" },
      ],
    });
    expect(ids).toEqual(["s1", "pB", "pG", "b_x", "b_y"]);
    expect(
      entityIdsOf("sale.void", {
        saleId: "s1",
        customerId: null,
        lines: [
          { productId: "pB", batchId: "b_x" },
          { productId: "pB", batchId: null },
        ],
      }),
    ).toEqual(["s1", "pB", "b_x"]);
  });
});

describe("purchase lines with batches", () => {
  const p = {
    productId: "pB",
    productName: "Product B",
    unit: "box",
    factor: 30,
    qty: 10_000,
    freeQty: 1000,
    unitCost: 38_250,
    discount: 7650,
    batchNo: "BX-2307A",
    expiry: "2027-07-31",
    mrp: 45_500,
    mrpPer: 30,
    batchId: "b_bx",
  };

  it("keeps the batch fields; a grocery line gets none of them filled", () => {
    expect(purchaseLineInput.parse(p)).toMatchObject({
      freeQty: 1000,
      batchId: "b_bx",
      factor: 30,
    });
    const grocery = purchaseLineInput.parse({
      productId: "g1",
      productName: "Rice",
      unit: "kg",
      qty: 2500,
      unitCost: 6000,
    });
    expect(grocery).toMatchObject({
      factor: 1,
      freeQty: 0,
      batchId: null,
      expiry: null,
      batchNo: "",
    });
    expect(grocery).not.toHaveProperty("mrp");
  });

  it("a free-only line costs 0; a paid line must cost something; nothing at all is refused", () => {
    expect(
      purchaseLineInput.safeParse({ ...p, qty: 0, unitCost: 0, discount: 0 })
        .success,
    ).toBe(true);
    expect(
      purchaseLineInput.safeParse({ ...p, qty: 0, unitCost: 100 }).success,
    ).toBe(false);
    expect(purchaseLineInput.safeParse({ ...p, unitCost: 0 }).success).toBe(
      false,
    );
    expect(
      purchaseLineInput.safeParse({ ...p, qty: 0, freeQty: 0, unitCost: 0 })
        .success,
    ).toBe(false);
    expect(purchaseLineInput.safeParse({ ...p, expiry: null }).success).toBe(
      false,
    );
  });

  it("the supplier is owed only for paid units; entityIds include every batch", () => {
    const purchase = purchaseCreateInput.parse({
      id: "pu1",
      date: "2026-12-11",
      supplierId: "sup1",
      lines: [p],
      poolToBatch: [
        { productId: "pB", batchId: "b_old", mrp: 48_000, mrpPer: 30 },
      ],
    });
    expect(purchase.poolToBatch).toHaveLength(1);
    expect(
      entityIdsOf("purchase.create", {
        ...purchase,
        lines: [...purchase.lines, { ...purchase.lines[0], batchId: null }],
      }),
    ).toEqual(["pu1", "pB", "sup1", "b_old", "b_bx"]);
    expect(
      entityIdsOf("purchase.void", {
        purchaseId: "pu1",
        supplierId: "sup1",
        lines: [{ productId: "pB", batchId: "b_bx" }],
      }),
    ).toEqual(["pu1", "pB", "sup1", "pu1:p", "b_bx"]);
  });
});

describe("returns with batches", () => {
  const ret = {
    id: "r1",
    saleId: "s1",
    lines: [
      {
        itemIndex: 0,
        productId: "pB",
        productName: "Product B",
        unit: "tab",
        qty: 4 * T,
        factor: 1,
        qtyBase: 4 * T,
        unitPrice: 1516,
        batches: [
          { batchId: "b_y", qty: 3 * T },
          { batchId: null, qty: T },
        ],
        restock: false,
        discardReason: "blister_opened",
      },
    ],
  };

  it("the batches add up on the device; the payload stays lenient", () => {
    expect(saleReturnInput.safeParse(ret).success).toBe(true);
    const off = {
      ...ret,
      lines: [{ ...ret.lines[0], batches: [{ batchId: "b_y", qty: T }] }],
    };
    expect(saleReturnInput.safeParse(off).success).toBe(false);
    expect(
      saleReturnPayload.safeParse({ ...off, returnNo: "R-1", customerId: null })
        .success,
    ).toBe(true);
    expect(
      entityIdsOf("saleReturn.create", { ...ret, customerId: "c1" }),
    ).toEqual(["r1", "pB", "c1", "b_y"]);
  });

  it("a purchase return names its batch and base quantity", () => {
    const pr = {
      id: "r2",
      purchaseId: "pu1",
      lines: [
        {
          itemIndex: 0,
          productId: "pB",
          productName: "Product B",
          unit: "box",
          qty: 1000,
          factor: 30,
          qtyBase: 30 * T,
          unitCost: 38_250,
          batchId: "b_bx",
          amount: 34_077,
        },
      ],
    };
    expect(purchaseReturnInput.safeParse(pr).success).toBe(true);
    expect(
      purchaseReturnInput.safeParse({
        ...pr,
        lines: [{ ...pr.lines[0], qtyBase: 10 * T }],
      }).success,
    ).toBe(false);
    expect(
      entityIdsOf("purchaseReturn.create", { ...pr, supplierId: null }),
    ).toEqual(["r2", "pB", "b_bx"]);
  });

  it("return.void puts stock back per batch", () => {
    const v = returnVoidPayload.parse({
      id: "r1",
      stock: [
        { productId: "pB", qty: -3 * T, batchId: "b_y" },
        { productId: "pB", qty: -T, batchId: null },
      ],
    });
    expect(entityIdsOf("return.void", v)).toEqual(["r1", "pB", "b_y"]);
  });
});

describe("batch commands", () => {
  it("stock.opening: a batch needs an expiry; ids lead with the operation", () => {
    const opening = {
      id: "op1",
      lines: [
        {
          productId: "pB",
          factor: 30,
          qty: 2000,
          batchId: "b_1",
          batchNo: "X1",
          expiry: "2027-07-31",
          mrp: 45_500,
          mrpPer: 30,
        },
        { productId: "pG", qty: 5000 },
      ],
    };
    expect(stockOpeningInput.safeParse(opening).success).toBe(true);
    expect(
      stockOpeningInput.safeParse({
        ...opening,
        lines: [{ productId: "pB", qty: 1000, batchId: "b_1" }],
      }).success,
    ).toBe(false);
    expect(
      entityIdsOf("stock.opening", stockOpeningInput.parse(opening)),
    ).toEqual(["op1", "pB", "pG", "b_1"]);
  });

  it("stock.adjust: a newer adjustment names its movement after itself", () => {
    const base = {
      productId: "pB",
      movementId: "a1:m0",
      id: "a1",
      type: "damage",
      qtyDelta: -10 * T,
      batchId: "b_x",
      reason: "damaged",
    };
    expect(stockAdjustInput.safeParse(base).success).toBe(true);
    expect(
      stockAdjustInput.safeParse({ ...base, movementId: "m9" }).success,
    ).toBe(false);
    // An older one (no id) is still fine.
    expect(
      stockAdjustInput.safeParse({
        productId: "pB",
        movementId: "m9",
        type: "adjustment",
        qtyDelta: T,
      }).success,
    ).toBe(true);
    // A new batch is the batch it changes, and only for stock coming in.
    const newBatch = { batchId: "b_n", expiry: "2027-07-31" };
    expect(
      stockAdjustInput.safeParse({
        ...base,
        type: "correction",
        qtyDelta: T,
        batchId: "b_n",
        newBatch,
      }).success,
    ).toBe(true);
    expect(
      stockAdjustInput.safeParse({ ...base, qtyDelta: T, newBatch }).success,
    ).toBe(false);
    expect(entityIdsOf("stock.adjust", base)).toEqual(["a1", "pB", "b_x"]);
    expect(entityIdsOf("stock.adjust", { productId: "pB" })).toEqual(["pB"]);
  });

  it("batch.update cannot touch the batch no. or the expiry", () => {
    expect(
      batchUpdateInput.safeParse({
        batchId: "b_x",
        productId: "pB",
        changes: { mrp: 44_000 },
      }).success,
    ).toBe(true);
    expect(
      batchUpdateInput.safeParse({
        batchId: "b_x",
        productId: "pB",
        changes: {},
      }).success,
    ).toBe(false);
    const parsed = batchUpdateInput.parse({
      batchId: "b_x",
      productId: "pB",
      changes: { status: "quarantined", expiry: "2030-01-01", batchNo: "Y" },
    });
    expect(parsed.changes).toEqual({ status: "quarantined" });
    expect(entityIdsOf("batch.update", parsed)).toEqual(["b_x"]);
  });

  it("batch.transfer and batch.merge move between two different batches", () => {
    const t = {
      id: "t1",
      productId: "pB",
      fromBatchId: "b_x",
      toBatchId: null,
      qty: 10 * T,
    };
    expect(batchTransferInput.safeParse(t).success).toBe(true);
    expect(
      batchTransferInput.safeParse({ ...t, toBatchId: "b_x" }).success,
    ).toBe(false);
    expect(
      batchTransferInput.safeParse({
        ...t,
        toBatchId: "b_q",
        newBatch: {
          batchId: "b_other",
          expiry: "2027-07-31",
          status: "quarantined",
          quarantineOf: "b_x",
        },
      }).success,
    ).toBe(false);
    expect(entityIdsOf("batch.transfer", t)).toEqual(["t1", "pB", "b_x"]);
    const m = {
      id: "m1",
      productId: "pB",
      fromBatchId: "b_x",
      toBatchId: "b_y",
    };
    expect(batchMergeInput.safeParse(m).success).toBe(true);
    expect(batchMergeInput.safeParse({ ...m, toBatchId: "b_x" }).success).toBe(
      false,
    );
    expect(entityIdsOf("batch.merge", m)).toEqual(["m1", "pB", "b_x", "b_y"]);
  });

  it("are defined, and batches sync", () => {
    for (const type of [
      "stock.opening",
      "batch.update",
      "batch.transfer",
      "batch.merge",
    ])
      expect(COMMANDS).toHaveProperty(type);
    expect(COMMANDS["batch.transfer"].collection).toBe("batches");
    expect(SYNC_COLLECTIONS).toContain("batches");
  });
});

describe("product and settings", () => {
  it("a product edit can turn batches on", () => {
    expect(
      productChangesSchema.parse({
        trackBatch: true,
        stockStatus: "uncounted",
      }),
    ).toEqual({
      trackBatch: true,
      stockStatus: "uncounted",
    });
    expect(
      productChangesSchema.safeParse({ stockStatus: "maybe" }).success,
    ).toBe(false);
  });

  it("pharmacy.profile is validated", () => {
    const set = (value: unknown) =>
      settingSetInput.safeParse({ key: PHARMACY_PROFILE_SETTING_KEY, value });
    expect(set({ drugLicenceNo: "DL-1", pharmacists: [] }).success).toBe(true);
    expect(
      set({
        accreditation: "model_pharmacy",
        pharmacists: [
          {
            name: "Karim",
            regNo: "A-9",
            grade: "A",
            from: "2026-07-01",
            to: null,
          },
        ],
      }).success,
    ).toBe(true);
    expect(set({ accreditation: "gold" }).success).toBe(false);
    expect(
      set({ pharmacists: [{ name: "Karim", grade: "D", from: "2026-07-01" }] })
        .success,
    ).toBe(false);
  });
});
