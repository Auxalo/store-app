import { z } from "zod";
import { MAX_FACTOR } from "@/lib/packs";
import { computeTotals } from "@/lib/sale-math";
import { idSchema } from "./common";
import { paymentMethodCodeSchema } from "./payment-method";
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
 * The printed MRP a line was priced from: the product's MRP when it was rung up (1A: never a batch,
 * so `batchId` is null). The server honours it while it is the product's MRP, or was until the
 * owner changed it after the sale; a line priced above it is refused.
 */
export const priceRefSchema = z.object({
  batchId: z.string().max(64).nullable(),
  mrp: z.number().int().min(1).max(10_000_000_000),
  mrpPer: z.number().int().min(1).max(MAX_FACTOR),
});

/** One line of a sale as entered at the counter. Product details are copied (a snapshot) so the receipt never changes later. */
export const saleLineInput = z.object({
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
});
export type SaleLineInput = z.infer<typeof saleLineInput>;

const saleBase = z.object({
  id: idSchema,
  customerId: idSchema.nullable().default(null),
  /** Copied from the customer so the receipt keeps the name even if it is edited later. */
  customerName: text(120).default(""),
  lines: z.array(saleLineInput).min(1).max(200),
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
});

/** Whatever is not paid becomes the customer's due, so there must be a customer to owe it. */
const needsCustomerForDue = (
  sale: z.infer<typeof saleBase>,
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

export const saleCreateInput = saleBase.superRefine(needsCustomerForDue);
/** The device adds the invoice number inside the same transaction that numbers it. */
export const saleCreatePayload = saleBase
  .extend({
    invoiceNo: z.string().min(1).max(40),
    /** The buyer's phone at the time of sale (copied from the customer by whoever applies the sale). */
    customerPhone: text(30).default(""),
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
   * in milli BASE units (a strip line of 10 tablets puts back 10 000).
   */
  lines: z.array(
    z.object({ productId: idSchema, qty: z.number().int().min(1) }),
  ),
});
