import * as z from "zod";
import { MAX_FACTOR, stockQty } from "@/lib/packs";
import { isBonusLine, purchaseTotals } from "@/lib/purchase-math";
import { batchIdSchema } from "./batch";
import { idSchema } from "./common";
import { paymentMethodCodeSchema } from "./payment-method";
import { unitCodeSchema } from "./unit";

const money = z
  .number()
  .int({ error: "invalidNumber" })
  .min(0, { error: "invalidNumber" })
  .max(10_000_000_000);
const text = (max: number) => z.string().trim().max(max);

/**
 * One line of a purchase. Quantities are milli units of the line's own unit (a box), `factor` base
 * units in one of it; stock comes in as (qty + freeQty) × factor. A pharmacy line also names the
 * batch it came in (batch no., expiry, MRP); a grocery line has none of that.
 */
export const purchaseLineInput = z
  .object({
    productId: idSchema,
    productName: text(120).min(1),
    productNameBn: text(120).default(""),
    unit: unitCodeSchema,
    /** Base units in one of `unit` (a box of 3 × 10 tablets: 30). */
    factor: z.number().int().min(1).max(MAX_FACTOR).default(1),
    /** Milli-units paid for (0 on a line that is only free goods). */
    qty: z
      .number()
      .int({ error: "invalidNumber" })
      .min(0, { error: "invalidNumber" })
      .max(1_000_000_000_000),
    /** Milli-units that came free (a bonus "10 + 1"): into stock, nothing owed for them. */
    freeQty: z
      .number()
      .int({ error: "invalidNumber" })
      .min(0, { error: "invalidNumber" })
      .max(1_000_000_000_000)
      .default(0),
    /** Poisha paid per 1 unit (TP); more than zero, except on a free-only line where it is 0. */
    unitCost: z
      .number()
      .int({ error: "invalidNumber" })
      .min(0, { error: "invalidNumber" })
      .max(10_000_000_000),
    discount: money.default(0),
    // The batch (pharmacy; see src/lib/batches.ts). A grocery line leaves them all out.
    batchNo: text(40).default(""),
    /** "YYYY-MM-DD"; "9999-12-31" when no expiry is printed; null on a line without a batch. */
    expiry: z.iso.date().nullable().default(null),
    mfgDate: z.iso.date().nullable().default(null),
    /** The printed MRP for `mrpPer` base units. */
    mrp: z.number().int().min(1).max(10_000_000_000).optional(),
    mrpPer: z.number().int().min(1).max(MAX_FACTOR).optional(),
    /** The batch it goes into (the device works it out; the server checks it). Null: the pool. */
    batchId: batchIdSchema.nullable().default(null),
    /** The box size on this invoice, when it differs from the product's box. */
    boxBase: z.number().int().min(2).max(MAX_FACTOR).optional(),
    /**
     * A cross-product bonus ("10 boxes of X, 1 box of Y free"): on the free-only line, the index of
     * the paid line it came with (plan §7.1). Checked against the other lines by the purchase.
     */
    bonusForLine: z.number().int().min(0).max(199).nullable().optional(),
  })
  .refine((l) => l.qty + l.freeQty > 0, {
    path: ["qty"],
    error: "invalidNumber",
  })
  .refine((l) => (l.qty === 0 ? l.unitCost === 0 : l.unitCost > 0), {
    path: ["unitCost"],
    error: "invalidNumber",
  })
  .refine(
    (l) =>
      stockQty({ qty: l.qty + l.freeQty, factor: l.factor }) <=
      1_000_000_000_000,
    { path: ["qty"], error: "invalidNumber" },
  )
  .refine((l) => l.batchId === null || l.expiry !== null, {
    path: ["expiry"],
    error: "required",
  });
export type PurchaseLineInput = z.infer<typeof purchaseLineInput>;

/**
 * Purchase totals (see src/lib/purchase-math.ts): what is owed is the paid lines' value less
 * discounts; free goods add nothing.
 */
export { purchaseTotals };

/**
 * A product's pool (stock not in any batch) turned into a "পুরনো স্টক" (old stock) batch at its old
 * MRP, because this purchase raises the MRP (plan N12). The batch id is
 * batchIdFor(store, product, oldStockKey(purchase id)).
 */
export const poolToBatchSchema = z.object({
  productId: idSchema,
  batchId: batchIdSchema,
  mrp: z.number().int().min(1).max(10_000_000_000),
  mrpPer: z.number().int().min(1).max(MAX_FACTOR),
});

const purchaseBase = z.object({
  id: idSchema,
  supplierId: idSchema.nullable().default(null),
  supplierName: text(120).default(""),
  /** The supplier's own invoice number, if any. */
  invoiceRef: text(60).default(""),
  /** The day the goods arrived (yyyy-mm-dd, in the store's time zone). */
  date: z.iso.date(),
  lines: z.array(purchaseLineInput).min(1).max(200),
  discount: money.default(0),
  paid: money.default(0),
  /**
   * Paid beyond the purchase total and kept on the supplier's account (it comes off what we owe, or
   * becomes an advance with them) instead of being handed back. Saved as an ordinary payment.
   */
  toAccount: money.default(0),
  paymentMethod: paymentMethodCodeSchema.default("cash"),
  notes: text(300).default(""),
  /** Set each product's purchase price to what it cost this time. */
  updateCosts: z.boolean().default(true),
  /** Pools turned into old-stock batches before this purchase comes in (pharmacy). */
  poolToBatch: z.array(poolToBatchSchema).max(200).optional(),
  // Phase 3 (plan §7.1). All optional, so a purchase without them (every older one, every grocery
  // one) reads and totals exactly as before: absent = 0 / no due date / off.
  /**
   * Poisha on the invoice beyond the lines (VAT, transport): owed to the supplier and spread over
   * the lines' landed cost by value (src/lib/purchase-math.ts landedCosts).
   */
  extraCost: money.optional(),
  /** The day the supplier expects to be paid (credit days), "YYYY-MM-DD"; not before `date`. */
  dueDate: z.iso.date().nullable().optional(),
  /** Cross-product bonus: share each paid line's cost with its free lines (`bonusForLine`). */
  moveBonusValue: z.boolean().optional(),
});

const checkPurchase = (
  p: z.infer<typeof purchaseBase>,
  ctx: z.RefinementCtx,
) => {
  const { due } = purchaseTotals(p.lines, p.discount, p.paid, p.extraCost ?? 0);
  if ((due > 0 || p.toAccount > 0) && !p.supplierId)
    ctx.addIssue({
      code: "custom",
      path: ["supplierId"],
      message: "supplierForDue",
    });
  if (p.dueDate && p.dueDate < p.date)
    ctx.addIssue({
      code: "custom",
      path: ["dueDate"],
      message: "dueBeforeDate",
    });
  // A bonus line is free-only and names another line of this purchase that is paid for (and is
  // not itself a bonus).
  p.lines.forEach((l, i) => {
    if (l.bonusForLine === null || l.bonusForLine === undefined) return;
    if (!isBonusLine(p.lines, i))
      ctx.addIssue({
        code: "custom",
        path: ["lines", i, "bonusForLine"],
        message: "invalidBonusLine",
      });
  });
};

export const purchaseCreateInput = purchaseBase.superRefine(checkPurchase);
export const purchaseCreatePayload = purchaseBase
  .extend({ purchaseNo: z.string().min(1).max(40) })
  .superRefine(checkPurchase);

/**
 * Cancels a purchase entered by mistake: its goods leave stock, what it put on the supplier's
 * account comes off, and the money paid on it (and any extra kept on the supplier's account) is
 * cancelled too. It stays on record, marked cancelled. A purchase with returns cannot be cancelled
 * until those returns are cancelled.
 */
export const purchaseVoidInput = z.object({
  purchaseId: idSchema,
  reason: z.string().trim().max(200).default(""),
});
/** The device adds what the purchase had moved, so a cancellation not yet synced shows on screen. */
export const purchaseVoidPayload = purchaseVoidInput.extend({
  supplierId: idSchema.nullable().optional(),
  due: z.number().int().min(0).optional(),
  /** The extra kept on the supplier's account, cancelled with the purchase (0 when none). */
  paymentAmount: z.number().int().min(0).optional(),
  /**
   * What leaves stock, in milli BASE units (paid + free), per stored line: with its batch and the
   * cost it had brought in (`costDelta`, the landed share), which leave with it.
   */
  lines: z
    .array(
      z.object({
        productId: idSchema,
        qty: z.number().int().min(1),
        batchId: z.string().max(200).nullable().optional(),
        costDelta: z.number().int().optional(),
      }),
    )
    .default([]),
});
