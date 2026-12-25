import * as z from "zod";
import { MED_SYSTEMS, pharmacyProductId, RX_CLASSES } from "@/lib/catalog";
import { MAX_FACTOR } from "@/lib/packs";
import { batchIdSchema } from "./batch";
import { idSchema } from "./common";
import {
  packLevelSchema,
  packsValid,
  pricesPositive,
  productChangesSchema,
  productFieldsSchema,
} from "./product";
import { unitCodeSchema } from "./unit";

/**
 * Pharmacy medicines (plan §4.6, §4.7, §5.6, §13.2): a medicine's pharmacy record
 * (`pharmacyProducts/${productId}:ph`), the commands that write it together with the core product
 * in ONE operation (`medicine.create`, `medicine.update`), the cashier's `medicine.quickAdd`, and
 * `product.rebase` (a product's base unit changes). Messages are i18n keys in "validation".
 */

const text = (max: number) => z.string().trim().max(max);
const ymd = z.iso.date();
const keyId = z.string().min(1).max(64);
const mrpSchema = z.number().int().min(1).max(10_000_000_000);
const mrpPerSchema = z.number().int().min(1).max(MAX_FACTOR);
const baseQty = z.number().int().min(1).max(1_000_000_000_000);

export const medRxClassSchema = z.enum(RX_CLASSES);

/**
 * The owner's "যাচাই করেছি, বৈধ" (checked, legal) on a banned medicine: it may then be sold until
 * the catalog moves to a newer version (`v`, the version it was given in; src/lib/catalog.ts
 * bannedOverrideActive). Set through `medicine.update` (the handlers allow it to the owner only,
 * settings.manage, and the audit log records the reason); null clears it.
 */
export const bannedOverrideSchema = z.object({
  v: z.number().int().min(0),
  reason: text(200).min(1, { error: "required" }),
  by: text(64).optional(),
  at: z.string().max(40).optional(),
});

// Field validators WITHOUT defaults (edits are built from these; see src/schemas/product.ts).
const pharmacyShape = {
  /** The catalog item; null: a custom medicine ("তালিকায় নেই"). */
  catalogId: keyId.nullable(),
  genericIds: z.array(keyId).max(60),
  companyId: keyId,
  formId: keyId,
  /** Custom or overridden text (a catalog medicine reads them live from the catalog). */
  generic: text(300),
  strength: text(80),
  form: text(60),
  company: text(120),
  /** Only ever stricter than the catalog's (checked by the handlers, which know the catalog row). */
  rxClass: medRxClassSchema,
  coldChain: z.boolean(),
  system: z.enum(MED_SYSTEMS),
  shelf: text(40),
  courseQty: z.number().int().min(0).max(1_000_000),
  /** Quick-added by a cashier, for a manager to check; a manager's edit clears it. */
  review: z.boolean(),
  /** A custom medicine someone checked: right as it is, off the "not in catalog" review list. */
  customOk: z.boolean(),
  /** Fields the shop changed from the catalog's ("generic", "rxClass", ...). */
  overrides: z.array(text(40)).max(30),
  catalogSeenV: z.number().int().min(0),
  bannedOk: bannedOverrideSchema.nullable(),
};

/** A medicine's pharmacy fields when it is created: only `catalogId` is needed. */
export const pharmacyFieldsSchema = z.object({
  ...pharmacyShape,
  catalogId: pharmacyShape.catalogId.default(null),
  genericIds: pharmacyShape.genericIds.optional(),
  companyId: pharmacyShape.companyId.optional(),
  formId: pharmacyShape.formId.optional(),
  generic: pharmacyShape.generic.optional(),
  strength: pharmacyShape.strength.optional(),
  form: pharmacyShape.form.optional(),
  company: pharmacyShape.company.optional(),
  rxClass: pharmacyShape.rxClass.optional(),
  coldChain: pharmacyShape.coldChain.optional(),
  system: pharmacyShape.system.optional(),
  shelf: pharmacyShape.shelf.optional(),
  courseQty: pharmacyShape.courseQty.optional(),
  review: pharmacyShape.review.optional(),
  customOk: pharmacyShape.customOk.optional(),
  overrides: pharmacyShape.overrides.default([]),
  catalogSeenV: pharmacyShape.catalogSeenV.optional(),
  bannedOk: pharmacyShape.bannedOk.optional(),
});
export type PharmacyFields = z.infer<typeof pharmacyFieldsSchema>;

/** An edit of a medicine's pharmacy fields: only what changed. */
export const pharmacyChangesSchema = z
  .object(pharmacyShape)
  .partial()
  .refine((changes) => Object.keys(changes).length > 0, { error: "required" });
export type PharmacyChanges = z.infer<typeof pharmacyChangesSchema>;

/** A `pharmacyProducts` record's own fields (as stored and synced; id `${productId}:ph`). */
export const pharmacyProductRowSchema = pharmacyFieldsSchema
  .extend({ id: z.string().min(1).max(80), productId: idSchema })
  .refine((r) => r.id === pharmacyProductId(r.productId), {
    path: ["id"],
    error: "invalidNumber",
  });

/**
 * Stock on the shelf when a medicine is added ("এখন তাকে আছে": qty + expiry): one opening batch.
 * Movement `${productId}:m0` (type "opening"), into batch `batchId` (src/lib/batches.ts
 * batchIdFor of the shop, the product and the batch's identity; the server works it out again).
 */
export const medicineOpeningSchema = z
  .object({
    /** The level it was counted in; its size is `factor`. */
    unit: unitCodeSchema.optional(),
    factor: z.number().int().min(1).max(MAX_FACTOR).default(1),
    /** Milli line units counted. */
    qty: baseQty,
    batchId: batchIdSchema,
    batchNo: text(40).default(""),
    /** "9999-12-31" when no expiry is printed. */
    expiry: ymd,
    mfgDate: ymd.nullable().default(null),
    mrp: mrpSchema.optional(),
    mrpPer: mrpPerSchema.optional(),
    boxBase: z.number().int().min(2).max(MAX_FACTOR).optional(),
    /** What one of the counted unit cost; optional. */
    unitCost: z.number().int().min(0).max(10_000_000_000).optional(),
  })
  .refine((o) => o.qty * o.factor <= 1_000_000_000_000, {
    path: ["qty"],
    error: "invalidNumber",
  });
export type MedicineOpening = z.infer<typeof medicineOpeningSchema>;

/** The opening movement of a medicine created with stock on the shelf. */
export const medicineOpeningMovementId = (productId: string) =>
  `${productId}:m0`;

// ---------------------------------------------------------------------------------------------
// medicine.create (permission product.create): the core product + its `:ph` record, one operation

/**
 * The core product of a medicine. The handlers set `trackBatch: true` whatever is sent. A medicine
 * has a price: its printed MRP, or (without one) a selling price above zero. Its purchase price may
 * be unknown yet (0) — the first purchase sets it.
 */
export const medicineProductSchema = productFieldsSchema.extend({
  id: idSchema,
});

const medicineProductValid = (
  p: z.infer<typeof medicineProductSchema>,
  ctx: z.RefinementCtx,
  path: (field: string) => PropertyKey[],
) => {
  packsValid(p, ctx, path);
  if (p.mrp == null && !(p.sellingPrice > 0))
    ctx.addIssue({
      code: "custom",
      path: path("sellingPrice"),
      message: "positive",
    });
};

const medicineCreateBase = z.object({
  product: medicineProductSchema,
  pharmacy: pharmacyFieldsSchema,
  /** Optional stock on the shelf now. */
  opening: medicineOpeningSchema.optional(),
});

export const medicineCreateInput = medicineCreateBase.superRefine((m, ctx) =>
  medicineProductValid(m.product, ctx, (field) => ["product", field]),
);
/** As entered (the server checks the catalog link and the batch id itself). */
export const medicineCreatePayload = medicineCreateInput;

// ---------------------------------------------------------------------------------------------
// medicine.update (permission product.edit): product changes and/or pharmacy changes, one operation

const medicineUpdateBase = z.object({
  /** The product. */
  id: idSchema,
  changes: productChangesSchema.optional(),
  /** Creates the `:ph` record when the product has none yet (linking a product to the catalog). */
  pharmacy: pharmacyChangesSchema.optional(),
});

const somethingChanges = (
  m: { changes?: unknown; pharmacy?: unknown },
  ctx: z.RefinementCtx,
) => {
  if (m.changes === undefined && m.pharmacy === undefined)
    ctx.addIssue({ code: "custom", path: ["changes"], message: "required" });
};

export const medicineUpdateInput = medicineUpdateBase.superRefine((m, ctx) => {
  somethingChanges(m, ctx);
  if (m.changes) {
    pricesPositive(m.changes, ctx, (field) => ["changes", field]);
    packsValid(m.changes, ctx, (field) => ["changes", field]);
  }
});
/**
 * The device adds the versions it edited: the product's (`baseVersion`, as for a product edit) and
 * the pharmacy record's (`phBaseVersion`; 0 = it had none, the update creates it).
 */
export const medicineUpdatePayload = medicineUpdateBase
  .extend({
    baseVersion: z.number().int().min(0),
    phBaseVersion: z.number().int().min(0).default(0),
  })
  .superRefine(somethingChanges);

// ---------------------------------------------------------------------------------------------
// medicine.quickAdd (permission sale.create): a cashier adds a catalog medicine from the counter

/**
 * The catalog item, its pack and the MRP read off the box, and optionally what is on the shelf.
 * No cost, no category. The product is created `trackBatch: true`, `stockStatus: "uncounted"`, and
 * its `:ph` record `review: true` (a manager checks it). The server limits it to 50 a day per
 * person. Name and aliases come from the catalog row on the device ("{brand} {strength} {form}").
 */
export const medicineQuickAddInput = z
  .object({
    /** The new product. */
    id: idSchema,
    catalogId: keyId,
    name: text(120).min(1, { error: "required" }),
    nameBn: text(120).default(""),
    /** The base unit (from the catalog form). */
    unit: unitCodeSchema,
    packs: z.array(packLevelSchema).max(2).default([]),
    mrp: mrpSchema,
    mrpPer: mrpPerSchema,
    aliases: text(200).default(""),
    genericIds: z.array(keyId).max(60).optional(),
    companyId: keyId.optional(),
    formId: keyId.optional(),
    rxClass: medRxClassSchema.optional(),
    coldChain: z.boolean().optional(),
    opening: medicineOpeningSchema.optional(),
  })
  .superRefine((m, ctx) => packsValid(m, ctx));
export const medicineQuickAddPayload = medicineQuickAddInput;

// ---------------------------------------------------------------------------------------------
// product.rebase (permission product.edit): a product's base unit changes (plan §5.6)

const rebaseBase = z.object({
  /** The operation: movements `${id}:out` (old product) and `${id}:in` (new product). */
  id: idSchema,
  /** The old product: its stock moves out, it gets `replacedBy` and is hidden. */
  fromId: idSchema,
  /** The new product, in the new base unit (purchase price: the old one ÷ factor). */
  newProduct: medicineProductSchema,
  /** New base units in one old base unit (a strip of 10 tablets → tablets: 10). */
  factor: z.number().int().min(1).max(MAX_FACTOR),
  /** The new product's pharmacy record, when the rebase links it to the catalog. */
  pharmacy: pharmacyFieldsSchema.optional(),
});

const rebaseValid = (r: z.infer<typeof rebaseBase>, ctx: z.RefinementCtx) => {
  if (r.fromId === r.newProduct.id)
    ctx.addIssue({
      code: "custom",
      path: ["newProduct", "id"],
      message: "invalidNumber",
    });
  packsValid(r.newProduct, ctx, (field) => ["newProduct", field]);
};

export const productRebaseInput = rebaseBase.superRefine(rebaseValid);
/**
 * The device adds the old stock it moved (milli OLD base units) so an unsynced rebase shows on
 * both products; the server moves the stock the old product has when it applies it.
 */
export const productRebasePayload = rebaseBase
  .extend({ qty: z.number().int().optional() })
  .superRefine(rebaseValid);
