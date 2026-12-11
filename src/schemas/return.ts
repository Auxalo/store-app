import { z } from "zod";
import { MAX_LINE_ALLOCATIONS } from "@/lib/batches";
import { MAX_FACTOR } from "@/lib/packs";
import { lineTotal } from "@/lib/qty";
import { batchIdSchema } from "./batch";
import { idSchema } from "./common";
import { unitCodeSchema } from "./unit";

const money = z
  .number()
  .int({ error: "invalidNumber" })
  .min(0, { error: "invalidNumber" })
  .max(10_000_000_000);
const text = (max: number) => z.string().trim().max(max);

/** cash: money changes hands. credit: it is taken off what the customer owes (or what we owe the supplier). */
export const SETTLEMENTS = ["cash", "credit"] as const;

export const saleReturnLine = z.object({
  /** Position of the line in the original sale. */
  itemIndex: z.number().int().min(0),
  productId: idSchema,
  productName: text(120).min(1),
  productNameBn: text(120).default(""),
  /** The unit the person returned it in (any level of the product, e.g. tablets from a strip). */
  unit: unitCodeSchema,
  /** Milli-units of `unit`. */
  qty: z.number().int().min(1),
  /** Base units in one of `unit`. Absent on older returns: the sold line's own factor. */
  factor: z.number().int().min(1).max(MAX_FACTOR).optional(),
  /**
   * Milli BASE units coming back (qty × factor): the only quantity that is checked, refunded and
   * put back on the shelf (see src/lib/refund.ts). Absent on older returns: qty × the line's factor.
   */
  qtyBase: z.number().int().min(1).optional(),
  /** Refund per 1 of `unit`: what the customer paid for it (before any discount). */
  unitPrice: money,
  /**
   * What goes back for this whole line, after the line's discount and its share of the bill
   * discount. The server works it out itself from the sale, whatever is sent here.
   */
  amount: money.optional(),
  /**
   * Which of the sold line's batches each part comes back to (milli base units, adding up to the
   * line's base quantity; null: the pool). Absent: the sold line's allocation, latest expiry first.
   */
  batches: z
    .array(
      z.object({
        batchId: z.string().max(200).nullable(),
        qty: z.number().int().min(1),
      }),
    )
    .optional(),
  /** Put this line back into stock; absent: the return's own `restock` (older returns). */
  restock: z.boolean().optional(),
  /** Why it was not put back ("blister_opened", "damaged", "expired", "cold_chain"). */
  discardReason: text(40).optional(),
});

/** Why a returned line is not put back on the shelf (free text; these are the usual ones). */
export const DISCARD_REASONS = [
  "blister_opened",
  "damaged",
  "opened",
  "expired",
  "cold_chain",
] as const;

const saleReturnBase = z.object({
  id: idSchema,
  saleId: idSchema,
  lines: z.array(saleReturnLine).min(1).max(200),
  /**
   * How much of the refund is handed back in cash; the rest comes off what the customer owes (or
   * stays as store credit). Left out by older devices, which said only "cash" or "credit" below.
   */
  cashBack: money.optional(),
  settlement: z.enum(SETTLEMENTS).default("cash"),
  /** Put the goods back into stock (not for damaged goods). */
  restock: z.boolean().default(true),
  notes: text(300).default(""),
});
/**
 * A line's `qtyBase` (when sent) is `qty × factor`. The server checks, refunds and restocks
 * `qtyBase`, while `qty`/`unit`/`factor` are what the return reads, so a line that says "1 tablet"
 * must not move a whole strip. Checked on the input AND on the pushed payload: the server
 * validates pushed operations with the payload schema.
 */
const qtyBaseAgrees = (
  r: { lines: Array<{ qty: number; factor?: number; qtyBase?: number }> },
  ctx: z.RefinementCtx,
) => {
  r.lines.forEach((l, i) => {
    if (l.qtyBase !== undefined && l.qtyBase !== l.qty * (l.factor ?? 1))
      ctx.addIssue({
        code: "custom",
        path: ["lines", i, "qtyBase"],
        message: "invalidNumber",
      });
  });
};
/**
 * On the device, the batches a line names add up to what comes back, and there are at most 20.
 * Not checked on the pushed payload (the server checks each batch against the sale instead).
 */
const batchesAddUp = (
  r: {
    lines: Array<{
      qty: number;
      factor?: number;
      qtyBase?: number;
      batches?: Array<{ qty: number }>;
    }>;
  },
  ctx: z.RefinementCtx,
) => {
  r.lines.forEach((l, i) => {
    if (!l.batches) return;
    const base =
      l.qtyBase ?? (l.factor !== undefined ? l.qty * l.factor : null);
    const sum = l.batches.reduce((n, b) => n + b.qty, 0);
    if (
      l.batches.length > MAX_LINE_ALLOCATIONS ||
      (base !== null && sum !== base)
    )
      ctx.addIssue({
        code: "custom",
        path: ["lines", i, "batches"],
        message: "allocationSum",
      });
  });
};
export const saleReturnInput = saleReturnBase
  .superRefine(qtyBaseAgrees)
  .superRefine(batchesAddUp);
/** The device adds the return number and who the sale was for. */
export const saleReturnPayload = saleReturnBase
  .extend({
    returnNo: z.string().min(1).max(40),
    customerId: idSchema.nullable(),
  })
  .superRefine(qtyBaseAgrees);

export const purchaseReturnLine = z.object({
  itemIndex: z.number().int().min(0),
  productId: idSchema,
  productName: text(120).min(1),
  productNameBn: text(120).default(""),
  unit: unitCodeSchema,
  qty: z.number().int().min(1),
  /** Refund per 1 unit: what we paid for it. */
  unitCost: money,
  /** Base units in one of `unit`. Absent on older returns: the purchased line's own factor. */
  factor: z.number().int().min(1).max(MAX_FACTOR).optional(),
  /** Milli BASE units going back (qty × factor). Absent on older returns. */
  qtyBase: z.number().int().min(1).optional(),
  /** The batch it leaves (the purchased line's batch); null or absent: the pool. */
  batchId: batchIdSchema.nullable().optional(),
  /**
   * What it is worth: the purchased line's landed cost for `qtyBase` (see src/lib/purchase-math.ts
   * purchaseReturnValue). The server works it out itself from the purchase, whatever is sent here.
   */
  amount: money.optional(),
});

const purchaseReturnBase = z.object({
  id: idSchema,
  purchaseId: idSchema,
  lines: z.array(purchaseReturnLine).min(1).max(200),
  /** Cash received back from the supplier; the rest comes off what the shop owes them (or stays as credit). */
  cashBack: money.optional(),
  settlement: z.enum(SETTLEMENTS).default("credit"),
  notes: text(300).default(""),
});
export const purchaseReturnInput =
  purchaseReturnBase.superRefine(qtyBaseAgrees);
export const purchaseReturnPayload = purchaseReturnBase
  .extend({
    returnNo: z.string().min(1).max(40),
    supplierId: idSchema.nullable(),
  })
  .superRefine(qtyBaseAgrees);

export const returnTotal = (
  lines: Array<{
    qty: number;
    unitPrice?: number;
    unitCost?: number;
    amount?: number;
  }>,
) =>
  lines.reduce(
    (sum, l) =>
      sum + (l.amount ?? lineTotal(l.unitPrice ?? l.unitCost ?? 0, l.qty)),
    0,
  );

/**
 * Cancels a return made by mistake: the goods go back to where they were, and whatever the return
 * took off a balance (or kept as credit) is put back. Its cash back counts back on the day it is
 * cancelled. The return stays on record, marked cancelled.
 */
export const returnVoidInput = z.object({
  id: idSchema,
  reason: text(200).default(""),
});
/** The device adds what the return had moved, so a cancellation not yet synced shows on screen. */
export const returnVoidPayload = returnVoidInput.extend({
  kind: z.enum(["sale", "purchase"]).optional(),
  partyId: idSchema.nullable().optional(),
  credited: money.optional(),
  /**
   * Stock change the return made per product (per batch, when it moved batches), undone here
   * (signed milli base units), with the cost it had moved (a purchase return), which goes back too.
   */
  stock: z
    .array(
      z.object({
        productId: idSchema,
        qty: z.number().int(),
        batchId: z.string().max(200).nullable().optional(),
        costDelta: z.number().int().optional(),
      }),
    )
    .default([]),
});
