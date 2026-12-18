import { describe, expect, it } from "vitest";
import {
  COMMANDS,
  entityIdsOf,
  SYNC_COLLECTIONS,
} from "@/commands/definitions";
import { batchUpdateInput, batchUpdatePayload } from "../batch";
import { purchaseCreateInput } from "../purchase";
import {
  shortListAddInput,
  shortListCloseInput,
  shortListUpdateInput,
} from "../short-list";
import {
  supplierCreateInput,
  supplierFieldsSchema,
  supplierUpdateInput,
} from "../supplier";

const x = {
  productId: "pX",
  productName: "X",
  unit: "box",
  factor: 10,
  qty: 10_000,
  unitCost: 10_000,
};
const y = {
  productId: "pY",
  productName: "Y",
  unit: "box",
  factor: 10,
  qty: 0,
  freeQty: 1000,
  unitCost: 0,
};
const purchase = {
  id: "pu1",
  date: "2026-12-18",
  supplierId: "sup1",
  lines: [x],
};

describe("purchase: extraCost, dueDate, cross-product bonus", () => {
  it("a grocery purchase parses exactly as before (no new keys)", () => {
    const parsed = purchaseCreateInput.parse(purchase);
    expect("extraCost" in parsed).toBe(false);
    expect("dueDate" in parsed).toBe(false);
    expect("moveBonusValue" in parsed).toBe(false);
    expect("bonusForLine" in parsed.lines[0]).toBe(false);
  });

  it("extraCost counts toward what is owed (needs a supplier)", () => {
    const paidLines = { ...purchase, supplierId: null, paid: 100_000 };
    expect(purchaseCreateInput.safeParse(paidLines).success).toBe(true);
    const r = purchaseCreateInput.safeParse({ ...paidLines, extraCost: 500 });
    expect(r.success).toBe(false);
    expect(r.error?.issues[0].message).toBe("supplierForDue");
    expect(
      purchaseCreateInput.parse({ ...purchase, extraCost: 500 }).extraCost,
    ).toBe(500);
  });

  it("the due date is not before the purchase date", () => {
    expect(
      purchaseCreateInput.safeParse({ ...purchase, dueDate: "2026-12-25" })
        .success,
    ).toBe(true);
    expect(
      purchaseCreateInput.safeParse({ ...purchase, dueDate: null }).success,
    ).toBe(true);
    const r = purchaseCreateInput.safeParse({
      ...purchase,
      dueDate: "2026-12-17",
    });
    expect(r.error?.issues[0].message).toBe("dueBeforeDate");
  });

  it("a bonus line is free-only and names another paid line", () => {
    const ok = purchaseCreateInput.parse({
      ...purchase,
      lines: [x, { ...y, bonusForLine: 0 }],
      moveBonusValue: true,
    });
    expect(ok.lines[1].bonusForLine).toBe(0);
    expect(ok.moveBonusValue).toBe(true);
    for (const bad of [
      [x, { ...y, bonusForLine: 1 }],
      [x, { ...y, bonusForLine: 4 }],
      [{ ...x, bonusForLine: 1 }, y],
    ]) {
      const r = purchaseCreateInput.safeParse({ ...purchase, lines: bad });
      expect(r.success).toBe(false);
      expect(r.error?.issues[0].message).toBe("invalidBonusLine");
    }
  });
});

describe("supplier TP mode and companies", () => {
  it("optional: a grocery supplier is unchanged", () => {
    const s = supplierFieldsSchema.parse({ name: "Rahim" });
    expect("tpMode" in s).toBe(false);
    expect("companyIds" in s).toBe(false);
  });
  it("remembers the mode, the rates and the companies", () => {
    const s = supplierCreateInput.parse({
      id: "sup1",
      name: "Rahim",
      tpMode: "tpVat",
      vatBp: 240,
      commissionBp: 1200,
      companyIds: ["sq", "bx"],
    });
    expect(s).toMatchObject({
      tpMode: "tpVat",
      vatBp: 240,
      commissionBp: 1200,
    });
    expect(
      supplierUpdateInput.safeParse({
        id: "sup1",
        changes: { tpMode: "mrpLess" },
      }).success,
    ).toBe(true);
    expect(
      supplierUpdateInput.safeParse({ id: "sup1", changes: { tpMode: "x" } })
        .success,
    ).toBe(false);
    expect(
      supplierUpdateInput.safeParse({
        id: "sup1",
        changes: { commissionBp: 10_000 },
      }).success,
    ).toBe(false);
  });
});

describe("batch.update: a manager's MRP fix", () => {
  const base = { batchId: "b_x", productId: "pB" };
  it("names a new MRP and a reason", () => {
    expect(
      batchUpdateInput.safeParse({
        ...base,
        changes: { mrp: 45_500 },
        reason: "typo",
        mrpFix: true,
      }).success,
    ).toBe(true);
    expect(
      batchUpdateInput.safeParse({
        ...base,
        changes: { mrp: 45_500 },
        mrpFix: true,
      }).success,
    ).toBe(false);
    expect(
      batchUpdateInput.safeParse({
        ...base,
        changes: { note: "x" },
        reason: "typo",
        mrpFix: true,
      }).success,
    ).toBe(false);
    expect(
      batchUpdatePayload.safeParse({
        ...base,
        changes: { mrp: 45_500 },
        reason: "typo",
        mrpFix: true,
        baseVersion: 3,
      }).success,
    ).toBe(true);
    expect(
      "mrpFix" in batchUpdateInput.parse({ ...base, changes: { note: "x" } }),
    ).toBe(false);
  });
});

describe("short list commands", () => {
  it("is a synced collection, opened to cashiers", () => {
    expect(SYNC_COLLECTIONS).toContain("shortList");
    for (const t of [
      "shortList.add",
      "shortList.update",
      "shortList.close",
    ] as const) {
      expect(COMMANDS[t].permission).toBe("sale.create");
      expect(COMMANDS[t].collection).toBe("shortList");
    }
  });

  it("add: product, catalog item or free text; an advance needs a customer", () => {
    const row = shortListAddInput.parse({
      id: "r1",
      name: "Maxpro 20",
      qtyText: "২ পাতা",
    });
    expect(row).toMatchObject({
      productId: null,
      catalogId: null,
      advance: 0,
      customerId: null,
    });
    expect(entityIdsOf("shortList.add", row)).toEqual(["r1"]);
    const r = shortListAddInput.safeParse({
      id: "r1",
      name: "X",
      advance: 5000,
    });
    expect(r.error?.issues[0].message).toBe("customerForDue");
    const paid = shortListAddInput.parse({
      id: "r1",
      name: "Seclo 20",
      productId: "p1",
      qtyBase: 30_000,
      customerId: "c1",
      advance: 5000,
    });
    expect(entityIdsOf("shortList.add", paid)).toEqual(["r1", "r1:adv", "c1"]);
    expect(shortListAddInput.safeParse({ id: "r1", name: " " }).success).toBe(
      false,
    );
  });

  it("update and close", () => {
    expect(
      shortListUpdateInput.safeParse({
        id: "r1",
        changes: { status: "ordered" },
      }).success,
    ).toBe(true);
    expect(
      shortListUpdateInput.safeParse({ id: "r1", changes: { status: "lost" } })
        .success,
    ).toBe(false);
    expect(
      shortListUpdateInput.safeParse({ id: "r1", changes: {} }).success,
    ).toBe(false);
    const close = shortListCloseInput.parse({
      ids: ["r1", "r2", "r1"],
      purchaseId: "pu1",
    });
    expect(entityIdsOf("shortList.close", close)).toEqual(["r1", "r2"]);
    expect(shortListCloseInput.safeParse({ ids: [] }).success).toBe(false);
  });
});
