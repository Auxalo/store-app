import * as z from "zod";
import { SHORT_LIST_STATUSES } from "@/lib/short-list";
import { idSchema } from "./common";
import { paymentMethodCodeSchema } from "./payment-method";

/**
 * "ঘাটতি খাতা" (short list, plan §7.6, §13.2; Phase 3, pharmacy). Rows live in the `shortList`
 * collection; the commands are opened to cashiers (permission sale.create). Messages are i18n keys
 * in "validation".
 */

const text = (max: number) => z.string().trim().max(max);
const money = z
  .number()
  .int({ error: "invalidNumber" })
  .min(0, { error: "invalidNumber" })
  .max(10_000_000_000);

export const shortListStatusSchema = z.enum(SHORT_LIST_STATUSES);

/**
 * A row added at the counter ("ঘাটতিতে যোগ"), or from the alternatives sheet's "কোথাও নেই": a shop
 * product, a catalog medicine the shop does not stock, or free text (`name` always says what).
 * An advance needs the customer: it is recorded as their deposit (payment `${id}:adv`).
 */
const shortListAddBase = z.object({
  id: idSchema,
  productId: idSchema.nullable().default(null),
  catalogId: z.string().min(1).max(64).nullable().default(null),
  name: text(120).min(1, { error: "required" }),
  /** How many, as said ("২ পাতা", "1 box"). */
  qtyText: text(40).default(""),
  /** Milli base units wanted, when the counter knows the product and the quantity. */
  qtyBase: z.number().int().min(1).max(1_000_000_000_000).optional(),
  customerId: idSchema.nullable().default(null),
  customerPhone: text(30).default(""),
  /** Poisha paid ahead (অগ্রিম); 0: none. */
  advance: money.default(0),
  /** How the advance was paid. */
  paymentMethod: paymentMethodCodeSchema.default("cash"),
  /** The manufacturer (catalog company id), for today's order. */
  companyId: z.string().min(1).max(64).nullable().default(null),
  note: text(200).default(""),
});

const advanceNeedsCustomer = (
  row: z.infer<typeof shortListAddBase>,
  ctx: z.RefinementCtx,
) => {
  if (row.advance > 0 && !row.customerId)
    ctx.addIssue({
      code: "custom",
      path: ["customerId"],
      message: "customerForDue",
    });
};

export const shortListAddInput =
  shortListAddBase.superRefine(advanceNeedsCustomer);
export const shortListAddPayload =
  shortListAddBase.superRefine(advanceNeedsCustomer);
export type ShortListAddInput = z.infer<typeof shortListAddInput>;

/**
 * A row's status (src/lib/short-list.ts canMoveShortList), its details, or the sale that used its
 * advance (`advanceSaleId`, written by the counter when the item is sold to that customer).
 */
export const shortListChangesSchema = z
  .object({
    status: shortListStatusSchema,
    qtyText: text(40),
    qtyBase: z.number().int().min(1).max(1_000_000_000_000).nullable(),
    customerPhone: text(30),
    companyId: z.string().min(1).max(64).nullable(),
    note: text(200),
    advanceSaleId: idSchema,
  })
  .partial()
  .refine((changes) => Object.keys(changes).length > 0, { error: "required" });

export const shortListUpdateInput = z.object({
  id: idSchema,
  changes: shortListChangesSchema,
});
/** The device adds the version it edited. */
export const shortListUpdatePayload = shortListUpdateInput.extend({
  baseVersion: z.number().int().min(0),
});

/**
 * Closes rows (status "done"): by hand, or by the purchase that brought the items in (`purchaseId`,
 * src/lib/short-list.ts shortListRowsClosedBy). Rows already done are left as they are.
 */
export const shortListCloseInput = z.object({
  ids: z.array(idSchema).min(1).max(200),
  purchaseId: idSchema.nullable().default(null),
});
export const shortListClosePayload = shortListCloseInput;
