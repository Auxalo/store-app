import * as z from "zod";
import { RX_CLASSES } from "@/lib/catalog";
import { MAX_FACTOR } from "@/lib/packs";
import { computeTotals } from "@/lib/sale-math";
import { lineAllocationsInput, lineAllocationsPayload } from "./batch";
import { idSchema } from "./common";
import { paymentMethodCodeSchema } from "./payment-method";
import { rxBlockInput, rxBlockPayload } from "./rx";
import { unitCodeSchema } from "./unit";

const money = z
  .number()
  .int({ error: "invalidNumber" })
  .min(0, { error: "invalidNumber" })
  .max(10_000_000_000);
const text = (max: number) => z.string().trim().max(max);

export const PAYMENT_METHODS = [
  "cash",
  "bkash",
  "nagad",
  "rocket",
  "card",
  "bank",
] as const;
/** The built-in method codes; a shop may add its own, so a method is any code. */
export type PaymentMethod = string;

/**
 * The printed MRP a line was priced from: a batch's (`batchId`, the lowest-priced batch on the
 * shelf or the one the cashier pinned), or the product's own when it has no batches (`batchId`
 * null). The server honours it while it is that batch's or product's MRP, or was until the owner
 * changed it after the sale; a line priced above it is refused.
 */
export const priceRefSchema = z.object({
  batchId: z.string().max(64).nullable(),
  mrp: z.number().int().min(1).max(10_000_000_000),
  mrpPer: z.number().int().min(1).max(MAX_FACTOR),
});

/** One line of a sale as entered at the counter. Product details are copied (a snapshot) so the receipt never changes later. */
const saleLineShape = {
  productId: idSchema,
  productName: text(120).min(1),
  productNameBn: text(120).default(""),
  /** The unit the line is sold in: the product's own unit, or one of its packs ("strip"). */
  unit: unitCodeSchema,
  /** Milli-units of the line's own unit (2 strips = 2000). */
  qty: z.number().int().min(1).max(1_000_000_000_000),
  /**
   * Base units in one of the line's unit (a strip of 10 tablets: 10). Stock moves by qty × factor
   * (see src/lib/packs.ts). 1 for a product sold in its own unit, and for every older line.
   */
  factor: z.number().int().min(1).max(MAX_FACTOR).default(1),
  /** The MRP the line was priced from (pharmacy); absent for a product without one. */
  priceRef: priceRefSchema.optional(),
  /**
   * What one of the line's unit was listed at when added; a different unitPrice is a price
   * override. Prices and cost on a line are per line unit (per strip, for a strip line).
   */
  listPrice: money,
  unitPrice: money,
  /**
   * Cost at the time of sale (for profit reports). A cashier's screen does not know it (purchase
   * prices are hidden from cashiers), so it may be missing: the server uses its own record.
   */
  unitCost: money.default(0),
  /** Poisha off this line. */
  discount: money.default(0),
  /** Tax on this line, hundredths of a percent (2200 = 22%), and its category name; 0 = none. */
  taxRate: z.number().int().min(0).max(10_000).default(0),
  taxName: text(40).default(""),
};
/**
 * The base units a line takes come from these batches (and the pool), first expiry first (see
 * src/lib/batches.ts allocateCart). On the device they must add up to qty × factor, at most 20.
 */
const allocationsAddUp = (
  l: { qty: number; factor: number; batches?: Array<{ qty: number }> },
  ctx: z.RefinementCtx,
) => {
  if (l.qty * l.factor > 1_000_000_000_000)
    ctx.addIssue({ code: "custom", path: ["qty"], message: "invalidNumber" });
  if (
    l.batches &&
    l.batches.reduce((sum, b) => sum + b.qty, 0) !== l.qty * l.factor
  )
    ctx.addIssue({
      code: "custom",
      path: ["batches"],
      message: "allocationSum",
    });
};
/**
 * A pharmacy line's register snapshot (plan §4.7): the medicine's prescription class and generic at
 * the time of sale, written by the device for medicines (absent on every other line). Registers
 * read only these, so later catalog edits never rewrite history.
 */
export const salePhInput = z.object({
  rx: z.enum(RX_CLASSES),
  gen: text(300),
});
/**
 * The snapshot as the server reads it: never a reason to refuse a pushed sale (that would erase a
 * real sale on the device). A malformed one is dropped, odd values are kept as text.
 */
export const salePhPayload = z
  .object({
    rx: z.string().max(40).catch(""),
    gen: z.string().max(1000).catch(""),
  })
  .optional()
  .catch(undefined);

/**
 * A short note printed under the line on the receipt: "Napa-র বদলে" when it was added in place of
 * another medicine (src/lib/alternatives.ts substituteNote). Absent on every other line.
 */
export const saleLineNoteInput = text(60);
/** The note as the server reads it: an odd one is dropped, never a reason to refuse the sale. */
export const saleLineNotePayload = z
  .string()
  .max(200)
  .optional()
  .catch(undefined);

/**
 * The clearance share (bp) the line's discount carries (plan §8.4, Phase 4): every batch the line
 * takes from has a clearance today (src/lib/clearance.ts lineClearanceBp). Policy, not the
 * cashier's discount: the cashier cap does not count it. Absent on every other line.
 */
export const saleLineClearanceInput = z.number().int().min(1).max(10_000);
/** As the server reads it: an odd value is dropped (the server checks it against the batches). */
export const saleLineClearancePayload = z
  .number()
  .int()
  .min(1)
  .max(10_000)
  .optional()
  .catch(undefined);

export const saleLineInput = z
  .object({
    ...saleLineShape,
    batches: lineAllocationsInput.optional(),
    ph: salePhInput.optional(),
    lineNote: saleLineNoteInput.optional(),
    clearanceBp: saleLineClearanceInput.optional(),
  })
  .superRefine(allocationsAddUp);
/**
 * A line as the server reads it from a pushed sale: its allocations stay lenient (any number, any
 * sum). A payload that fails to parse is refused, which would erase a real sale on the device; the
 * server puts what does not add up into the pool and flags the sale instead.
 */
export const saleLinePayload = z.object({
  ...saleLineShape,
  batches: lineAllocationsPayload.optional(),
  ph: salePhPayload,
  lineNote: saleLineNotePayload,
  clearanceBp: saleLineClearancePayload,
});
export type SaleLineInput = z.infer<typeof saleLineInput>;

const saleBaseOf = <L extends z.ZodType, R extends z.ZodType>(line: L, rx: R) =>
  z.object({
    id: idSchema,
    customerId: idSchema.nullable().default(null),
    /** Copied from the customer so the receipt keeps the name even if it is edited later. */
    customerName: text(120).default(""),
    lines: z.array(line).min(1).max(200),
    /** Cart-level discount in poisha. */
    discount: money.default(0),
    /** Money handed over. The sale keeps it, so the receipt can show what was received and the change. */
    tendered: money.default(0),
    /** Paid from the customer's store credit (what they had paid ahead). Needs a customer. */
    creditUsed: money.default(0),
    /**
     * Money handed over beyond the bill that is kept on the customer's account instead of given back
     * as change: it comes off what they owe, or becomes their advance. Saved as an ordinary payment.
     */
    toAccount: money.default(0),
    /**
     * Cash rounding added to (+) or taken off (−) the total, so it ends on 0 or 5 cents (euro) or on a
     * whole taka (a pharmacy, which may round down by up to 99 poisha so it never charges above MRP).
     * Set by the counter from the shop's rounding (see src/lib/business-type.ts); 0 for shops that do
     * not round.
     */
    rounding: z.number().int().min(-99).max(50).default(0),
    /** Prices include the tax (true) or it is added on top (false). Only matters when a line has tax. */
    taxInclusive: z.boolean().default(true),
    paymentMethod: paymentMethodCodeSchema.default("cash"),
    notes: text(300).default(""),
    /**
     * An exchange (plan §8.7, Phase 4): the customer return made together with this sale (its
     * `exchangeSaleId` is this sale's id). Each keeps its own money; the counter shows the net once.
     */
    exchangeOf: idSchema.optional(),
    /**
     * The prescription captured at the counter (pharmacy, plan §8.5): written as
     * `rxRecords/${id}:rx` in the same operation (src/lib/rx.ts rxRecordOf). Absent on every
     * sale without one (every grocery sale).
     */
    rx,
  });
const saleInputBase = saleBaseOf(saleLineInput, rxBlockInput.optional());
const salePayloadBase = saleBaseOf(saleLinePayload, rxBlockPayload);

/** Whatever is not paid becomes the customer's due, so there must be a customer to owe it. */
const needsCustomerForDue = (
  sale: z.infer<typeof saleInputBase> | z.infer<typeof salePayloadBase>,
  ctx: z.RefinementCtx,
) => {
  const { due, creditUsed } = computeTotals(
    sale.lines,
    sale.discount,
    sale.tendered,
    sale.creditUsed,
    sale.rounding,
    sale.taxInclusive,
  );
  if ((due > 0 || creditUsed > 0 || sale.toAccount > 0) && !sale.customerId)
    ctx.addIssue({
      code: "custom",
      path: ["customerId"],
      message: "customerForDue",
    });
};

export const saleCreateInput = saleInputBase.superRefine(needsCustomerForDue);
/** The device adds the invoice number inside the same transaction that numbers it. */
export const saleCreatePayload = salePayloadBase
  .extend({
    invoiceNo: z.string().min(1).max(40),
    /** The buyer's phone at the time of sale (copied from the customer by whoever applies the sale). */
    customerPhone: text(30).default(""),
    /**
     * The customer's own share (bp) the device applied (pharmacy, plan §8.4: the cap allows it "at
     * op time"); 0 for none. The server takes it only when the customer was edited after the sale
     * (src/lib/discount-cap.ts customerBpAtSale). Absent: an older app, or no customer.
     */
    customerBp: z.number().int().min(0).max(10_000).optional().catch(undefined),
  })
  .superRefine(needsCustomerForDue);

export const saleVoidInput = z.object({
  saleId: idSchema,
  reason: text(200).default(""),
  /** Also cancel the extra this sale kept on the customer's account (a payment of its own). */
  voidPayment: z.boolean().default(false),
});
/** The device fills in what the sale touched so unsynced voids can be replayed on screen. */
export const saleVoidPayload = saleVoidInput.extend({
  customerId: idSchema.nullable(),
  due: money,
  /** The amount of the kept-on-account payment cancelled together with the sale (0 when none). */
  paymentAmount: money.optional(),
  /**
   * What goes back into stock: the goods not already returned (none, if all of it had come back),
   * in milli BASE units (a strip line of 10 tablets puts back 10 000). A line sold from batches
   * gives one entry per allocation, with the batch it goes back to (null: the pool).
   */
  lines: z.array(
    z.object({
      productId: idSchema,
      qty: z.number().int().min(1),
      batchId: z.string().max(200).nullable().optional(),
    }),
  ),
});
