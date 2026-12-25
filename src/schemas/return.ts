import * as z from "zod";
import { MAX_LINE_ALLOCATIONS } from "@/lib/batches";
import { COMPANY_RETURN_REASONS, settlementIds } from "@/lib/company-returns";
import { MAX_FACTOR } from "@/lib/packs";
import { lineTotal } from "@/lib/qty";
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

/** cash: money changes hands. credit: it is taken off what the customer owes (or what we owe the supplier). */
export const SETTLEMENTS = ["cash", "credit"] as const;
/**
 * A purchase return may also be settled "later" (a company return, plan §9.3): the goods leave now,
 * the money comes with `purchaseReturn.settle` (credit, cash, replacement goods or a write-off).
 */
export const PURCHASE_SETTLEMENTS = ["cash", "credit", "later"] as const;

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
  /** The sale it comes back from. Absent only on an invoice-less return (`noInvoice`). */
  saleId: idSchema.optional(),
  /**
   * Bought elsewhere (plan §9.1, Phase 4; §12 row 49): no sale to return against. Only an owner or
   * manager makes one, at the current batch cost; it is never restocked (`restock: false`, no line
   * restocked) and must say why (`notes`). Audited by the server.
   */
  noInvoice: z.boolean().optional(),
  /**
   * An exchange (plan §8.7): the new sale made together with this return (its `exchangeOf` is this
   * return's id). The money of each is its own; the counter shows the net once.
   */
  exchangeSaleId: idSchema.optional(),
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
/**
 * A return names its sale, or is an invoice-less one (never both): that one is never restocked
 * (neither the return nor any line) and says why.
 */
const invoiceAgrees = (
  r: {
    saleId?: string;
    noInvoice?: boolean;
    restock: boolean;
    notes: string;
    lines: Array<{ restock?: boolean }>;
  },
  ctx: z.RefinementCtx,
) => {
  if (r.noInvoice) {
    if (r.saleId !== undefined)
      ctx.addIssue({
        code: "custom",
        path: ["saleId"],
        message: "invalidNumber",
      });
    if (r.restock || r.lines.some((l) => l.restock === true))
      ctx.addIssue({
        code: "custom",
        path: ["restock"],
        message: "noInvoiceRestock",
      });
    if (!r.notes)
      ctx.addIssue({ code: "custom", path: ["notes"], message: "required" });
  } else if (r.saleId === undefined)
    ctx.addIssue({ code: "custom", path: ["saleId"], message: "required" });
};
export const saleReturnInput = saleReturnBase
  .superRefine(qtyBaseAgrees)
  .superRefine(batchesAddUp)
  .superRefine(invoiceAgrees);
/** The device adds the return number and who the sale was for. */
export const saleReturnPayload = saleReturnBase
  .extend({
    returnNo: z.string().min(1).max(40),
    customerId: idSchema.nullable(),
  })
  .superRefine(qtyBaseAgrees)
  .superRefine(invoiceAgrees);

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
   * purchaseReturnValue), or without a purchase the batch's average cost (src/lib/company-returns.ts
   * batchReturnValue). The server works it out itself, whatever is sent here.
   */
  amount: money.optional(),
  /** Why it goes back to the company (a company return, plan §9.3). Absent on older returns. */
  reason: z.enum(COMPANY_RETURN_REASONS).optional(),
});

const purchaseReturnBase = z.object({
  id: idSchema,
  /**
   * The purchase it goes back against. Absent on a company return made from the builder (plan
   * §9.3): its lines then name their batch, `factor` and `qtyBase`, and `supplierId` says who.
   */
  purchaseId: idSchema.optional(),
  /** Who takes it back, for a return without a purchase (with one: the purchase's supplier). */
  supplierId: idSchema.nullable().optional(),
  lines: z.array(purchaseReturnLine).min(1).max(200),
  /** Cash received back from the supplier; the rest comes off what the shop owes them (or stays as credit). */
  cashBack: money.optional(),
  /** "later": no money now (none credited, no cash); it comes with `purchaseReturn.settle`. */
  settlement: z.enum(PURCHASE_SETTLEMENTS).default("credit"),
  notes: text(300).default(""),
  /** The company's representative who collected the goods, and the slip they gave. */
  repName: text(120).optional(),
  slipNo: text(60).optional(),
  /** The manufacturer the return was grouped under (catalog company id), for "money stuck". */
  companyId: z.string().trim().min(1).max(64).nullable().optional(),
  companyName: text(120).optional(),
});
/**
 * Without a purchase, a return names its supplier and every line says its base quantity, its level
 * and its batch (null: the pool). A return settled "later" takes no cash now.
 */
const purchaseReturnAgrees = (
  r: {
    purchaseId?: string;
    supplierId?: string | null;
    settlement: (typeof PURCHASE_SETTLEMENTS)[number];
    cashBack?: number;
    lines: Array<{
      qtyBase?: number;
      factor?: number;
      batchId?: string | null;
    }>;
  },
  ctx: z.RefinementCtx,
) => {
  if (r.purchaseId === undefined) {
    if (!r.supplierId)
      ctx.addIssue({
        code: "custom",
        path: ["supplierId"],
        message: "required",
      });
    r.lines.forEach((l, i) => {
      if (l.qtyBase === undefined || l.factor === undefined)
        ctx.addIssue({
          code: "custom",
          path: ["lines", i, "qtyBase"],
          message: "required",
        });
      if (l.batchId === undefined)
        ctx.addIssue({
          code: "custom",
          path: ["lines", i, "batchId"],
          message: "required",
        });
    });
  }
  if (r.settlement === "later" && (r.cashBack ?? 0) > 0)
    ctx.addIssue({
      code: "custom",
      path: ["cashBack"],
      message: "invalidNumber",
    });
};
export const purchaseReturnInput = purchaseReturnBase
  .superRefine(qtyBaseAgrees)
  .superRefine(purchaseReturnAgrees);
export const purchaseReturnPayload = purchaseReturnBase
  .extend({
    returnNo: z.string().min(1).max(40),
    supplierId: idSchema.nullable(),
  })
  .superRefine(qtyBaseAgrees)
  .superRefine(purchaseReturnAgrees);

// ---------------------------------------------------------------------------------------------
// purchaseReturn.settle / purchaseReturn.settleVoid (company returns settled later, plan §9.3)

/**
 * A replacement line: goods the company gives instead of money, received free (`freeQty`) into a
 * batch. The claim value is spread over the lines by TP (src/lib/company-returns.ts
 * replacementLanded), so each batch comes in at its share and nothing is owed to the supplier.
 */
export const replacementLineInput = z
  .object({
    productId: idSchema,
    productName: text(120).min(1),
    productNameBn: text(120).default(""),
    unit: unitCodeSchema,
    factor: z.number().int().min(1).max(MAX_FACTOR).default(1),
    /** Milli units of `unit` received. */
    freeQty: z.number().int().min(1).max(1_000_000_000_000),
    /** The trade price per 1 of `unit` (poisha): the weight the claim is spread by; 0 if unknown. */
    tp: money.default(0),
    batchNo: text(40).default(""),
    expiry: z.iso.date().nullable().default(null),
    mfgDate: z.iso.date().nullable().default(null),
    mrp: z.number().int().min(1).max(10_000_000_000).optional(),
    mrpPer: z.number().int().min(1).max(MAX_FACTOR).optional(),
    /** The batch it goes into (the device works it out, the server checks it). Null: the pool. */
    batchId: batchIdSchema.nullable().default(null),
    boxBase: z.number().int().min(2).max(MAX_FACTOR).optional(),
    /** The line's share of the claim (the device's; the server spreads it again). */
    landedValue: money.optional(),
  })
  .refine((l) => l.freeQty * l.factor <= 1_000_000_000_000, {
    path: ["freeQty"],
    error: "invalidNumber",
  })
  .refine((l) => l.batchId === null || l.expiry !== null, {
    path: ["expiry"],
    error: "required",
  });

export const replacementInput = z.object({
  /** The part of the claim the goods settle (spread over the lines). */
  value: money.min(1),
  /** The day the goods came (yyyy-mm-dd, store time zone). */
  date: z.iso.date(),
  lines: z.array(replacementLineInput).min(1).max(200),
});

const purchaseReturnSettleBase = z.object({
  /** The settlement's own id: a `returns` record (`kind: "settlement"`). */
  id: idSchema,
  /** The company return (settlement "later") it settles. */
  returnId: idSchema,
  /** Taken off what the shop owes the supplier: ledger entry `${id}:l`. */
  credited: money.default(0),
  /** Cash (or `method`) received from the company: money IN for the drawer. */
  cashBack: money.default(0),
  method: paymentMethodCodeSchema.default("cash"),
  /** Given up: the company refused, or paid less than the value (a loss). */
  writeOff: money.default(0),
  /** Goods instead of money: purchase `${id}:pu`, movements `${id}:pu:m${i}`. */
  replacement: replacementInput.optional(),
  /** The replacement purchase's id: always `${id}:pu` (src/lib/company-returns.ts settlementIds). */
  replacementPurchaseId: idSchema.optional(),
  notes: text(300).default(""),
});
/** A settlement puts something against the return; a replacement purchase is named after it. */
const settleAgrees = (
  s: z.infer<typeof purchaseReturnSettleBase>,
  ctx: z.RefinementCtx,
) => {
  if (s.credited + s.cashBack + s.writeOff + (s.replacement?.value ?? 0) <= 0)
    ctx.addIssue({
      code: "custom",
      path: ["credited"],
      message: "settlementEmpty",
    });
  const expected = s.replacement ? settlementIds.purchase(s.id) : undefined;
  if (
    s.replacementPurchaseId !== undefined &&
    s.replacementPurchaseId !== expected
  )
    ctx.addIssue({
      code: "custom",
      path: ["replacementPurchaseId"],
      message: "invalidNumber",
    });
};
export const purchaseReturnSettleInput =
  purchaseReturnSettleBase.superRefine(settleAgrees);
/**
 * The device adds the return's supplier (whose account `credited` comes off), and for a replacement
 * the purchase number it gave the replacement purchase.
 */
export const purchaseReturnSettlePayload = purchaseReturnSettleBase
  .extend({
    supplierId: idSchema.nullable(),
    replacementPurchaseNo: z.string().min(1).max(40).optional(),
  })
  .superRefine(settleAgrees)
  .superRefine((s, ctx) => {
    if (s.replacement && !s.replacementPurchaseNo)
      ctx.addIssue({
        code: "custom",
        path: ["replacementPurchaseNo"],
        message: "required",
      });
  });

/**
 * Cancels a settlement keyed in wrong: its credit is reversed (ledger `${settleId}:vl`), its cash
 * counts back out on the day it is cancelled, and its replacement purchase is cancelled under the
 * purchase-void rules. The settlement stays on record, marked cancelled; the return is open again.
 */
export const purchaseReturnSettleVoidInput = z.object({
  settleId: idSchema,
  reason: text(200).default(""),
});
/** The device adds what the settlement had moved, so a cancellation not yet synced shows on screen. */
export const purchaseReturnSettleVoidPayload =
  purchaseReturnSettleVoidInput.extend({
    returnId: idSchema.optional(),
    supplierId: idSchema.nullable().optional(),
    credited: money.optional(),
    cashBack: money.optional(),
    /**
     * What the replacement purchase brought in and now leaves (milli base units per line, with its
     * batch and the cost it had brought: its share of the claim).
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
