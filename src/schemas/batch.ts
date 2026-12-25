import * as z from "zod";
import { BATCH_STATUSES, MAX_LINE_ALLOCATIONS } from "@/lib/batches";
import { CLEARANCE_MAX_BP } from "@/lib/clearance";
import { MAX_FACTOR } from "@/lib/packs";
import { idSchema } from "./common";
import { unitCodeSchema } from "./unit";

/**
 * Batches (lots) and the commands that move stock between them (see src/lib/batches.ts). Every
 * quantity is in milli BASE units unless it says otherwise; money in poisha. Messages are i18n keys
 * in the "validation" namespace.
 */

const text = (max: number) => z.string().trim().max(max);
const ymd = z.iso.date();
const mrpSchema = z.number().int().min(1).max(10_000_000_000);
const mrpPerSchema = z.number().int().min(1).max(MAX_FACTOR);
const baseQty = z.number().int().min(1).max(1_000_000_000_000);
/** A batch id: "b_" + 20 base32 characters (src/lib/batches.ts), checked loosely. */
export const batchIdSchema = z.string().min(1).max(64);

export const batchStatusSchema = z.enum(BATCH_STATUSES);

/** Reasons a person writes stock off (`stock.adjust` reason); free text, these are the usual ones. */
export const WRITE_OFF_REASONS = [
  "expired",
  "damaged",
  "lost",
  "theft",
  "own_use",
  "sample_given",
] as const;

// ---------------------------------------------------------------------------------------------
// Sale line allocations

const allocationShape = {
  /** The batch, or null for the pool (stock not in any batch). */
  batchId: batchIdSchema.nullable(),
  /** Milli base units from it. */
  qty: baseQty,
  // What the batch says about itself, so a server that does not know it yet can make a stub.
  batchNo: text(40).optional(),
  expiry: z.string().max(10).optional(),
  mrp: mrpSchema.optional(),
  mrpPer: mrpPerSchema.optional(),
};

/** One allocation of a sale line, as the device makes it. */
export const batchAllocationInput = z.object(allocationShape);

/**
 * One allocation as the server reads it from a pushed sale: lenient (any qty that is a whole
 * number), because a payload that fails to parse is refused and the sale would vanish from the
 * device. The server puts whatever does not add up into the pool and flags the sale.
 */
export const batchAllocationPayload = z.object({
  batchId: z.string().max(200).nullable(),
  qty: z.number().int().min(0).max(1_000_000_000_000),
  batchNo: z.string().max(200).optional(),
  expiry: z.string().max(40).optional(),
  mrp: z.number().int().min(0).optional(),
  mrpPer: z.number().int().min(0).optional(),
});

/** The device's allocations of a line: at most 20, adding up to the line's base quantity. */
export const lineAllocationsInput = z
  .array(batchAllocationInput)
  .min(1)
  .max(MAX_LINE_ALLOCATIONS);
/** Any number of allocations, any sum (see batchAllocationPayload). */
export const lineAllocationsPayload = z.array(batchAllocationPayload);

// ---------------------------------------------------------------------------------------------
// A new batch named by a command

/**
 * A batch a command creates (or adds to) when stock comes in: opening stock, a correction, a
 * transfer into a new batch. `batchId` is the id the device worked out (src/lib/batches.ts
 * batchIdFor); the server works it out again and refuses one that does not match.
 */
export const newBatchSchema = z.object({
  batchId: batchIdSchema,
  batchNo: text(40).default(""),
  /** "YYYY-MM-DD"; "9999-12-31" when no expiry is printed. */
  expiry: ymd,
  mfgDate: ymd.nullable().default(null),
  mrp: mrpSchema.optional(),
  mrpPer: mrpPerSchema.optional(),
  /** The box size this batch came in, when it differs from the product's box. */
  boxBase: z.number().int().min(2).max(MAX_FACTOR).optional(),
  /** The batch this one is the quarantine twin of (part of it set aside). */
  quarantineOf: batchIdSchema.nullable().optional(),
  /** A twin starts quarantined; anything else active. */
  status: z.enum(["active", "quarantined"]).optional(),
});
export type NewBatch = z.infer<typeof newBatchSchema>;

// ---------------------------------------------------------------------------------------------
// stock.opening: what is on the shelf when the shop starts (no supplier, no payment)

/** One row of opening stock. Movement `${id}:m${i}` (type "opening"). */
export const stockOpeningLine = z
  .object({
    productId: idSchema,
    productName: text(120).default(""),
    /** The unit it was counted in (a level of the product); its size is `factor`. */
    unit: unitCodeSchema.optional(),
    factor: z.number().int().min(1).max(MAX_FACTOR).default(1),
    /** Milli line units counted. */
    qty: baseQty,
    /** The batch it goes into; null puts it in the pool (a product that does not track batches). */
    batchId: batchIdSchema.nullable().default(null),
    batchNo: text(40).default(""),
    /** Required with a batch ("9999-12-31" when none is printed). */
    expiry: ymd.nullable().default(null),
    mfgDate: ymd.nullable().default(null),
    mrp: mrpSchema.optional(),
    mrpPer: mrpPerSchema.optional(),
    boxBase: z.number().int().min(2).max(MAX_FACTOR).optional(),
    /** What one of the line's unit cost; optional (0: margins show as unknown). */
    unitCost: z.number().int().min(0).max(10_000_000_000).optional(),
  })
  .refine((l) => l.batchId === null || l.expiry !== null, {
    path: ["expiry"],
    error: "required",
  })
  .refine((l) => l.qty * l.factor <= 1_000_000_000_000, {
    path: ["qty"],
    error: "invalidNumber",
  });

export const stockOpeningInput = z.object({
  id: idSchema,
  lines: z.array(stockOpeningLine).min(1).max(500),
  note: text(200).default(""),
});
export const stockOpeningPayload = stockOpeningInput;

// ---------------------------------------------------------------------------------------------
// batch.update: status, note, MRP, mfg date (never the batch no. or the expiry)

/**
 * A clearance discount on a near-expiry batch (plan §8.4, Phase 4): `bp` off until `until`
 * (inclusive, store time zone). Cashiers apply it without a PIN; it is policy, not the cashier's
 * discount. The handlers check it against the batch and today (src/lib/clearance.ts
 * clearanceProblem). Null clears it.
 */
export const batchClearanceSchema = z.object({
  bp: z.number().int().min(1).max(CLEARANCE_MAX_BP),
  until: ymd,
});

export const batchChangesSchema = z
  .object({
    mrp: mrpSchema,
    mrpPer: mrpPerSchema,
    status: z.enum(["active", "quarantined", "recalled"]),
    note: text(200),
    mfgDate: ymd.nullable(),
    clearance: batchClearanceSchema.nullable(),
  })
  .partial()
  .refine((changes) => Object.keys(changes).length > 0, { error: "required" });

const batchUpdateBase = z.object({
  batchId: batchIdSchema,
  productId: idSchema,
  changes: batchChangesSchema,
  /** Why (required by the screen for an MRP raise). */
  reason: text(200).default(""),
  /**
   * A manager's MRP fix (plan §9.6, Phase 3): raising the MRP within 24 h of the purchase that
   * created the batch, with a reason (src/lib/batch-checks.ts mrpRaiseVerdict; the handlers check
   * the time against the creating purchase). Absent on everything else.
   */
  mrpFix: z.boolean().optional(),
});

/** An MRP fix names a new MRP and says why. */
const mrpFixComplete = (
  u: z.infer<typeof batchUpdateBase>,
  ctx: z.RefinementCtx,
) => {
  if (!u.mrpFix) return;
  if (u.changes.mrp === undefined && u.changes.mrpPer === undefined)
    ctx.addIssue({
      code: "custom",
      path: ["changes", "mrp"],
      message: "required",
    });
  if (!u.reason)
    ctx.addIssue({ code: "custom", path: ["reason"], message: "required" });
};

export const batchUpdateInput = batchUpdateBase.superRefine(mrpFixComplete);
/** The device adds the version it edited, like a product edit. */
export const batchUpdatePayload = batchUpdateBase
  .extend({ baseVersion: z.number().int().min(0) })
  .superRefine(mrpFixComplete);

// ---------------------------------------------------------------------------------------------
// batch.transfer / batch.merge: stock (and its cost) from one batch to another

const notSameBatch = (
  t: { fromBatchId: string | null; toBatchId: string | null },
  ctx: z.RefinementCtx,
) => {
  if (t.fromBatchId === t.toBatchId)
    ctx.addIssue({
      code: "custom",
      path: ["toBatchId"],
      message: "sameBatch",
    });
};
const newBatchIsTarget = (
  t: { toBatchId: string | null; newBatch?: NewBatch },
  ctx: z.RefinementCtx,
) => {
  if (t.newBatch && t.newBatch.batchId !== t.toBatchId)
    ctx.addIssue({
      code: "custom",
      path: ["newBatch", "batchId"],
      message: "invalidBatch",
    });
};

const batchTransferBase = z.object({
  id: idSchema,
  productId: idSchema,
  /** null: from the pool. */
  fromBatchId: batchIdSchema.nullable(),
  /** null: into the pool. */
  toBatchId: batchIdSchema.nullable(),
  /** The target, when it is created by this transfer (a correction, a quarantine twin). */
  newBatch: newBatchSchema.optional(),
  /** Milli base units moved. Movements `${id}:out` and `${id}:in`. */
  qty: baseQty,
  reason: text(40).default(""),
  note: text(200).default(""),
});
export const batchTransferInput = batchTransferBase
  .superRefine(notSameBatch)
  .superRefine(newBatchIsTarget);
/**
 * The device adds the cost it moved, so a transfer not yet synced shows on both batches; the
 * server moves its own (at the source batch's average).
 */
export const batchTransferPayload = batchTransferBase
  .extend({ cost: z.number().int().min(0).optional() })
  .superRefine(notSameBatch)
  .superRefine(newBatchIsTarget);

const batchMergeBase = z.object({
  id: idSchema,
  productId: idSchema,
  fromBatchId: batchIdSchema,
  toBatchId: batchIdSchema,
  newBatch: newBatchSchema.optional(),
  reason: text(40).default(""),
  note: text(200).default(""),
});
export const batchMergeInput = batchMergeBase
  .superRefine(notSameBatch)
  .superRefine(newBatchIsTarget);
/**
 * The device adds what it moved (the whole batch as it saw it), so a merge not yet synced shows on
 * screen; the server moves everything the source holds when it applies it.
 */
export const batchMergePayload = batchMergeBase
  .extend({
    qty: z.number().int().optional(),
    cost: z.number().int().optional(),
  })
  .superRefine(notSameBatch)
  .superRefine(newBatchIsTarget);

// ---------------------------------------------------------------------------------------------
// stock.count: the full batch-wise count (plan §9.5, Phase 4)

/**
 * One counted batch (or a product's pool, `batchId` null). `expected` is what the records said at
 * `asOfSyncSeq`, `counted` what is on the shelf (0: missing), both milli base units. The count
 * writes only the difference (src/lib/stock-count.ts countDeltas), movement `${id}:m${i}`. A batch
 * found on the shelf that the records do not know comes with `newBatch` (its id is `batchId`) and
 * expected 0.
 */
export const stockCountLine = z
  .object({
    productId: idSchema,
    productName: text(120).default(""),
    batchId: batchIdSchema.nullable(),
    newBatch: newBatchSchema.optional(),
    /** May be below zero (a batch oversold offline). */
    expected: z.number().int().min(-1_000_000_000_000).max(1_000_000_000_000),
    counted: z.number().int().min(0).max(1_000_000_000_000),
    /**
     * The sequence `expected` is as of, when this line's figure was read later than the sheet (it is
     * read again when the shelf is counted). Absent: the count's own `asOfSyncSeq`.
     */
    asOfSyncSeq: z.number().int().min(0).optional(),
  })
  .refine(
    (l) =>
      !l.newBatch || (l.newBatch.batchId === l.batchId && l.expected === 0),
    { path: ["newBatch", "batchId"], error: "invalidBatch" },
  );

/** Each batch (and each product's pool) is counted once per count. */
const countLinesUnique = (
  c: { lines: Array<{ productId: string; batchId: string | null }> },
  ctx: z.RefinementCtx,
) => {
  const seen = new Set<string>();
  c.lines.forEach((l, i) => {
    const key = l.batchId ?? `pool:${l.productId}`;
    if (seen.has(key))
      ctx.addIssue({
        code: "custom",
        path: ["lines", i, "batchId"],
        message: "sameBatch",
      });
    seen.add(key);
  });
};

const stockCountBase = z.object({
  id: idSchema,
  /** The server sequence the device's figures are as of (its cursor right after a fresh pull). */
  asOfSyncSeq: z.number().int().min(0),
  lines: z.array(stockCountLine).min(1).max(1000),
  /** What was counted ("shelf A", a company, "all"), for the record. */
  scope: text(120).default(""),
  note: text(200).default(""),
});
export const stockCountInput = stockCountBase.superRefine(countLinesUnique);
/**
 * The device adds the cost each line's difference moved on its own records (an estimate, so a count
 * not yet synced shows on the batches); the server works out its own.
 */
export const stockCountPayload = stockCountBase
  .extend({
    costs: z.array(z.number().int()).max(1000).optional(),
    /**
     * Counted batches merged since their figure was read, with the batch that holds their stock now
     * (where the device wrote the difference). The lines keep the batch that was counted.
     */
    mergedInto: z.record(idSchema, idSchema).optional(),
  })
  .superRefine(countLinesUnique);
