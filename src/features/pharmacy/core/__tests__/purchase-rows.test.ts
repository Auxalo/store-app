import { describe, expect, it } from "vitest";
import { type BatchRow, batchIdentity, batchIdFor } from "@/lib/batches";
import { landedCosts, purchaseTotals } from "@/lib/purchase-math";
import {
  boxSizePatch,
  checkRow,
  type GridRow,
  newRow,
  openingLineOf,
  openingPackOf,
  percentToBp,
  poolConversionsFor,
  purchaseLineOf,
  type RowProduct,
} from "../purchase-rows";

const productB: RowProduct = {
  id: "p_b",
  name: "Product B",
  unit: "tab",
  packs: [
    { unit: "strip", base: 10 },
    { unit: "box", base: 30 },
  ],
  purchasePrice: 0,
  mrp: 45_500,
  mrpPer: 30,
  trackBatch: true,
  stock: 0,
};
const today = "2025-06-01";

const batch = (over: Partial<BatchRow>): BatchRow => ({
  id: "b1",
  productId: "p_b",
  batchNo: "BX-2307A",
  expiry: "2027-07-31",
  mrp: 45_500,
  mrpPer: 30,
  qty: 30_000,
  costTotal: 0,
  costQty: 0,
  receivedAt: "2025-01-01",
  status: "active",
  ...over,
});

/** The §7.2 invoice: 10 + 1 boxes at TP ৳382.50, 2% off, batch BX-2307A, expiry 07/27. */
const invoiceRow = (): GridRow => ({
  ...newRow("r1", productB, "purchase"),
  qty: 10_000,
  freeQty: 1_000,
  unitCost: 38_250,
  discountPct: "2",
  expiryText: "07/27",
  batchNo: "BX-2307A",
});

describe("the pharmacy purchase grid", () => {
  it("starts a row in the box, at the product's MRP", () => {
    const row = newRow("r", productB, "purchase");
    expect(row.factor).toBe(30);
    expect(row.mrp).toBe(45_500);
    expect(row.mrpPer).toBe(30);
    // Opening stock is counted in strips.
    expect(newRow("r", productB, "opening").factor).toBe(10);
  });

  it("turns the §7.2 invoice into a line: ৳3,748.50 owed, 330 tablets in one batch", () => {
    const row = invoiceRow();
    const check = checkRow(row, "purchase", today, []);
    expect(check.blocking).toBe(false);
    expect(check.discount).toBe(7_650);
    expect(check.expiry).toBe("2027-07-31");
    const line = purchaseLineOf("store1", row, check);
    expect(line).toMatchObject({
      factor: 30,
      qty: 10_000,
      freeQty: 1_000,
      unitCost: 38_250,
      discount: 7_650,
      batchNo: "BX-2307A",
      expiry: "2027-07-31",
      mrp: 45_500,
      mrpPer: 30,
      batchId: batchIdFor(
        "store1",
        "p_b",
        batchIdentity({ batchNo: "BX-2307A", expiry: "2027-07-31" }),
      ),
    });
    expect(landedCosts([line], 0)).toEqual([374_850]);
    expect(purchaseTotals([line], 0, 0).due).toBe(374_850);
  });

  it("needs an expiry, refuses an expired one and flags a short one", () => {
    expect(
      checkRow({ ...invoiceRow(), expiryText: "" }, "purchase", today, [])
        .expiryIssue,
    ).toBe("required");
    expect(
      checkRow({ ...invoiceRow(), expiryText: "13/27" }, "purchase", today, [])
        .expiryIssue,
    ).toBe("month");
    const expired = checkRow(
      { ...invoiceRow(), expiryText: "05/25" },
      "purchase",
      today,
      [],
    );
    expect(expired.expiryIssue).toBe("expired");
    expect(expired.blocking).toBe(true);
    const short = checkRow(
      { ...invoiceRow(), expiryText: "09/25" },
      "purchase",
      today,
      [],
    );
    expect(short.shortExpiry).toBe(true);
    expect(short.blocking).toBe(false);
    // "মেয়াদ লেখা নেই"
    expect(
      checkRow(
        { ...invoiceRow(), expiryText: "", noExpiry: true },
        "purchase",
        today,
        [],
      ).expiry,
    ).toBe("9999-12-31");
  });

  it("asks before taking an expiry other than the one the batch has", () => {
    const known = [batch({ expiry: "2027-06-30" })];
    const row = invoiceRow();
    expect(checkRow(row, "purchase", today, known).mismatch?.id).toBe("b1");
    expect(
      checkRow({ ...row, expiryConfirmed: true }, "purchase", today, known)
        .blocking,
    ).toBe(false);
    // The same batch no. written differently is the same batch.
    expect(
      checkRow({ ...row, batchNo: "bx 2307a" }, "purchase", today, known)
        .mismatch?.id,
    ).toBe("b1");
  });

  it("asks to confirm an MRP far from the last batch's (45 for 455)", () => {
    const known = [batch({})];
    const typo = { ...invoiceRow(), mrp: 4_500 };
    expect(checkRow(typo, "purchase", today, known).mrpFar).toBe(true);
    expect(
      checkRow({ ...typo, mrpConfirmed: true }, "purchase", today, known)
        .blocking,
    ).toBe(false);
    // The same MRP printed per strip is not far.
    expect(
      checkRow(
        { ...invoiceRow(), mrp: 15_200, mrpPer: 10 },
        "purchase",
        today,
        known,
      ).mrpFar,
    ).toBe(false);
  });

  it("needs a TP on a paid row, but not on free goods or opening stock", () => {
    const row = { ...invoiceRow(), unitCost: null };
    expect(checkRow(row, "purchase", today, []).costMissing).toBe(true);
    expect(
      checkRow({ ...row, qty: 0 }, "purchase", today, []).costMissing,
    ).toBe(false);
    const opening = {
      ...newRow("o", productB, "opening"),
      expiryText: "07/27",
    };
    const check = checkRow(opening, "opening", today, []);
    expect(check.blocking).toBe(false);
    expect(openingLineOf("store1", opening, check)).toMatchObject({
      factor: 10,
      qty: 1_000,
      expiry: "2027-07-31",
      batchNo: "",
    });
  });

  it("leaves a product without batches in the pool", () => {
    const soap: RowProduct = {
      id: "p_s",
      name: "Soap",
      unit: "pcs",
      purchasePrice: 4_000,
      stock: 0,
    };
    const row = newRow("s", soap, "purchase");
    const check = checkRow(row, "purchase", today, []);
    expect(check.blocking).toBe(false);
    expect(purchaseLineOf("store1", row, check)).toMatchObject({
      factor: 1,
      unitCost: 4_000,
      batchId: null,
      expiry: null,
    });
  });

  it("reads a discount percent in Bangla digits and refuses nonsense", () => {
    expect(percentToBp("২.৫")).toBe(250);
    expect(percentToBp("")).toBe(0);
    expect(percentToBp("abc")).toBeNull();
    expect(percentToBp("101")).toBeNull();
  });

  it("turns the pool into an old-stock batch only when the MRP goes up", () => {
    const held = { ...productB, stock: 50_000 };
    const raise = { ...invoiceRow(), product: held, mrp: 48_000 };
    const ofBatches = () => [batch({ qty: 30_000 })];
    expect(poolConversionsFor([raise], ofBatches, (id) => `old:${id}`)).toEqual(
      [{ productId: "p_b", batchId: "old:p_b", mrp: 45_500, mrpPer: 30 }],
    );
    // Same MRP, or no pool: nothing.
    expect(
      poolConversionsFor(
        [{ ...raise, mrp: 45_500 }],
        ofBatches,
        (id) => `old:${id}`,
      ),
    ).toEqual([]);
    expect(
      poolConversionsFor(
        [{ ...raise, product: { ...held, stock: 30_000 } }],
        ofBatches,
        (id) => `old:${id}`,
      ),
    ).toEqual([]);
  });
});

describe("review fixes: batch no., invoice box, pasted packs", () => {
  it("stores the batch no. in upper case, as printed", () => {
    const row = { ...invoiceRow(), batchNo: " bx2307a " };
    const check = checkRow(row, "purchase", today, []);
    expect(purchaseLineOf("store1", row, check).batchNo).toBe("BX2307A");
    expect(openingLineOf("store1", row, check).batchNo).toBe("BX2307A");
  });

  it("an MRP per box on an invoice with a 510-tablet box is per that box", () => {
    const product: RowProduct = {
      ...productB,
      packs: [
        { unit: "strip", base: 10 },
        { unit: "box", base: 500 },
      ],
      mrp: 50_000,
      mrpPer: 500,
    };
    const row = newRow("r", product, "purchase");
    expect(row).toMatchObject({ factor: 500, mrpPer: 500 });
    const patch = boxSizePatch(row, 510, 500);
    expect(patch).toMatchObject({ factor: 510, boxBase: 510, mrpPer: 510 });
    // Back to the product's own box: per its box again.
    const back = boxSizePatch({ ...row, ...patch }, 500, 500);
    expect(back).toMatchObject({ boxBase: undefined, mrpPer: 500 });
    // An MRP per strip stays per strip.
    expect(
      boxSizePatch({ ...row, mrpPer: 10 }, 510, 500).mrpPer,
    ).toBeUndefined();
  });

  it("a pasted row for a medicine the shop has is per its own strip; other sizes are refused", () => {
    expect(openingPackOf(productB, { strip: 0, box: 0 })).toEqual({
      mrpPer: 10,
    });
    expect(openingPackOf(productB, { strip: 10, box: 30 })).toEqual({
      mrpPer: 10,
    });
    expect(openingPackOf(productB, { strip: 14, box: 0 })).toEqual({
      problem: "strip",
    });
    expect(openingPackOf(productB, { strip: 0, box: 50 })).toEqual({
      problem: "box",
    });
    // A new medicine takes the row's sizes.
    expect(openingPackOf(undefined, { strip: 0, box: 0 })).toEqual({
      mrpPer: 1,
    });
    expect(openingPackOf(undefined, { strip: 10, box: 30 })).toEqual({
      mrpPer: 10,
    });
  });
});
