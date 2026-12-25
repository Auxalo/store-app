import * as z from "zod";
import { MAX_FACTOR, mrpProblem, packProblem } from "@/lib/packs";
import { batchIdSchema, newBatchSchema } from "./batch";
import { idSchema } from "./common";
import { unitCodeSchema } from "./unit";

// Messages are i18n keys in the "validation" namespace.
const money = z
  .number()
  .int({ error: "invalidNumber" })
  .min(0, { error: "invalidNumber" })
  .max(10_000_000_000);
const qty = z
  .number()
  .int({ error: "invalidNumber" })
  .min(0, { error: "invalidNumber" })
  .max(1_000_000_000_000);
const text = (max: number) => z.string().trim().max(max);

/** One pack level above the base unit (see src/lib/packs.ts). */
export const packLevelSchema = z.object({
  unit: unitCodeSchema,
  /** Whole base units in one of this level. */
  base: z.number().int().min(2).max(MAX_FACTOR),
  barcode: text(60).optional(),
});

// Field validators WITHOUT defaults. Edits are built from these: `.partial()` on a schema that has
// `.default()` values would fill every untouched field with its default and wipe real data.
const shape = {
  name: text(120).min(1, { error: "required" }),
  nameBn: text(120),
  sku: text(60),
  barcode: text(60),
  categoryId: idSchema.nullable(),
  unit: unitCodeSchema,
  purchasePrice: money,
  sellingPrice: money,
  lowStockThreshold: qty,
  description: text(500),
  isActive: z.boolean(),
  /** Tax category: "" = the shop's default, "none" = no tax, else a category id (see src/lib/tax.ts). */
  taxId: text(60),
  // Pharmacy fields. All optional: a product without them (every grocery item) works as before.
  /** Bigger levels the product is sold in (strip, box), small to big; [] = none. */
  packs: z.array(packLevelSchema).max(2),
  /** Printed MRP in poisha, for `mrpPer` base units; null = no MRP. Sets `sellingPrice` itself. */
  mrp: z.number().int().min(1).max(10_000_000_000).nullable(),
  mrpPer: z.number().int().min(1).max(MAX_FACTOR).nullable(),
  /** Extra words to find it by: generic name, strength, company. */
  aliases: text(200),
  /** The most discount it may get, in basis points: 0 = never discounted; null = no limit. */
  maxDiscountBp: z.number().int().min(0).max(10_000).nullable(),
  /** Its stock is kept in batches with an expiry (see src/lib/batches.ts). Absent = no batches. */
  trackBatch: z.boolean(),
  /** "uncounted": its stock has not been entered yet (sales may take the pool below zero). */
  stockStatus: z.enum(["uncounted", "tracked"]),
};

/** Pack and MRP rules on a product (or on an edit, which may not know the base unit). */
export const packsValid = (
  p: {
    unit?: string;
    packs?: Array<{ unit: string; base: number }>;
    mrp?: number | null;
    mrpPer?: number | null;
  },
  ctx: z.RefinementCtx,
  path: (field: string) => PropertyKey[] = (field) => [field],
) => {
  const packs = packProblem(p.unit, p.packs);
  if (packs)
    ctx.addIssue({ code: "custom", path: path("packs"), message: packs });
  // An edit that changes only one of them is checked by whoever knows the rest of the product.
  if (p.mrp !== undefined && p.packs !== undefined) {
    const mrp = mrpProblem(p);
    if (mrp)
      ctx.addIssue({ code: "custom", path: path("mrpPer"), message: mrp });
  }
};

/** Prices in poisha, quantities in milli-units (see src/lib/money.ts and qty.ts). */
export const productFieldsSchema = z.object({
  ...shape,
  nameBn: shape.nameBn.default(""),
  sku: shape.sku.default(""),
  barcode: shape.barcode.default(""),
  categoryId: shape.categoryId.default(null),
  unit: shape.unit.default("pcs"),
  purchasePrice: shape.purchasePrice.default(0),
  sellingPrice: shape.sellingPrice.default(0),
  lowStockThreshold: shape.lowStockThreshold.default(0),
  description: shape.description.default(""),
  isActive: shape.isActive.default(true),
  taxId: shape.taxId.default(""),
  // No defaults: a product saved without them keeps none (absent = no packs, no MRP, no limit).
  packs: shape.packs.optional(),
  mrp: shape.mrp.optional(),
  mrpPer: shape.mrpPer.optional(),
  aliases: shape.aliases.optional(),
  maxDiscountBp: shape.maxDiscountBp.optional(),
  trackBatch: shape.trackBatch.optional(),
  stockStatus: shape.stockStatus.optional(),
});
export type ProductFields = z.infer<typeof productFieldsSchema>;

export const PRODUCT_FIELDS = Object.keys(shape) as Array<keyof ProductFields>;
/**
 * Fields where two devices disagreeing needs a person to decide. The printed MRP is a price too
 * (a grocery edit never sends it, so nothing changes for a grocery shop).
 */
export const PRODUCT_CRITICAL_FIELDS = [
  "purchasePrice",
  "sellingPrice",
  "mrp",
  "mrpPer",
] as const;

export const productChangesSchema = z
  .object(shape)
  .partial()
  .refine((changes) => Object.keys(changes).length > 0, { error: "required" });
export type ProductChanges = z.infer<typeof productChangesSchema>;

/**
 * What the server accepts. It stays lenient (zero prices allowed) so that operations queued by older
 * app versions, and products created before prices became required, still sync.
 */
export const productCreatePayload = productFieldsSchema.extend({
  id: idSchema,
  /** Stock on hand when the product is created (becomes an "opening" movement). */
  openingStock: qty.default(0),
  openingMovementId: idSchema,
});

/** Both prices are required on a new product, and neither may be zero. */
const PRICE_FIELDS = ["purchasePrice", "sellingPrice"] as const;
export const pricesPositive = (
  values: Partial<Record<(typeof PRICE_FIELDS)[number], number>>,
  ctx: z.RefinementCtx,
  path: (field: string) => PropertyKey[] = (field) => [field],
) => {
  for (const field of PRICE_FIELDS) {
    const value = values[field];
    if (value !== undefined && value <= 0)
      ctx.addIssue({ code: "custom", path: path(field), message: "positive" });
  }
};

/** What a person may create: name, purchase price and selling price are required and non-zero. */
export const productCreateInput = productCreatePayload.superRefine((p, ctx) => {
  pricesPositive(
    {
      purchasePrice: p.purchasePrice,
      sellingPrice: p.sellingPrice,
    },
    ctx,
  );
  packsValid(p, ctx);
});

export const productUpdatePayload = z.object({
  id: idSchema,
  changes: productChangesSchema,
  baseVersion: z.number().int().min(0),
});

/** An edit cannot set a price to zero (it may leave an old zero price untouched). */
export const productUpdateInput = z
  .object({
    id: idSchema,
    changes: productChangesSchema,
  })
  .superRefine((p, ctx) => {
    pricesPositive(p.changes, ctx, (field) => ["changes", field]);
    packsValid(p.changes, ctx, (field) => ["changes", field]);
  });

export const productDeleteInput = z.object({ id: idSchema });
export const productDeletePayload = productDeleteInput.extend({
  baseVersion: z.number().int().min(0),
});

export const STOCK_MOVEMENT_TYPES = [
  "opening",
  "purchase",
  "sale",
  "sale_return",
  "purchase_return",
  "damage",
  "adjustment",
  "correction",
  /** Stock (and its cost) moved between two batches of a product, or a batch and the pool. */
  "transfer",
  /**
   * A product's base unit changed (`product.rebase`): all of its stock out of the old product, and
   * the same stock × factor into the new one.
   */
  "rebase_out",
  "rebase_in",
] as const;
export type StockMovementType = (typeof STOCK_MOVEMENT_TYPES)[number];

/** The movement types a person can create by hand from the stock screen. */
export const MANUAL_MOVEMENT_TYPES = [
  "adjustment",
  "damage",
  "correction",
] as const;

const stockAdjustBase = z.object({
  productId: idSchema,
  /**
   * The operation's own id (newer devices): its movement is `${id}:m0`, and `movementId` must say
   * so. Older devices sent only `movementId`.
   */
  id: idSchema.optional(),
  movementId: idSchema,
  type: z.enum(MANUAL_MOVEMENT_TYPES),
  /** Signed change in milli-units. Never zero. */
  qtyDelta: z
    .number()
    .int()
    .refine((n) => n !== 0, { error: "invalidNumber" }),
  note: text(200).default(""),
  /** The batch it changes; null or absent: the pool (every product without batches). */
  batchId: batchIdSchema.nullable().optional(),
  /** Why: a write-off reason code ("expired", "damaged", ...; see WRITE_OFF_REASONS). */
  reason: text(40).optional(),
  /** The batch, when stock comes into a batch this adjustment creates (its id is `batchId`). */
  newBatch: newBatchSchema.optional(),
});

/** A newer adjustment names its movement after itself; a new batch is the batch it changes. */
const adjustIdsAgree = (
  a: {
    id?: string;
    movementId: string;
    batchId?: string | null;
    newBatch?: { batchId: string };
    qtyDelta: number;
  },
  ctx: z.RefinementCtx,
) => {
  if (a.id !== undefined && a.movementId !== `${a.id}:m0`)
    ctx.addIssue({
      code: "custom",
      path: ["movementId"],
      message: "invalidNumber",
    });
  if (a.newBatch && (a.newBatch.batchId !== a.batchId || a.qtyDelta < 0))
    ctx.addIssue({
      code: "custom",
      path: ["newBatch", "batchId"],
      message: "invalidBatch",
    });
};

export const stockAdjustInput = stockAdjustBase.superRefine(adjustIdsAgree);
/**
 * The device adds the cost change it made to the batch (its own estimate, so an adjustment not yet
 * synced shows on the batch); the server works out its own.
 */
export const stockAdjustPayload = stockAdjustBase
  .extend({ costDelta: z.number().int().optional() })
  .superRefine(adjustIdsAgree);
