import type { CommandPayload } from "@/commands/definitions";
import {
  batchIdentity,
  costAtPrice,
  costFromBatch,
  quarantineKey,
  resolveBatchId,
} from "@/lib/batches";
import {
  derivedSellingPrice,
  mrpOf,
  mrpProblem,
  type PackLevel,
  packProblem,
} from "@/lib/packs";
import { derivedSearchFields } from "@/lib/search-fields";
import {
  mergeUnits,
  unitDecimals,
  unitRecordsFromSettings,
  unitSettingKey,
} from "@/lib/units";
import { PRODUCT_CRITICAL_FIELDS } from "@/schemas/product";
import type { WireChange } from "@/schemas/sync";
import { writeAudit } from "../audit";
import { allocSeq } from "../sync/txn";
import {
  BatchWriter,
  loadBatchesWithTargets,
  movementDoc,
  productMrp,
  purchasePriceOf,
  type StoredBatch,
  storeDay,
} from "./batches";
import { type MasterConfig, type StoredDoc, toWire } from "./master-data";
import type { ApplyResult, ServerCtx } from "./types";

/** How many decimals each of these units allows in this shop (its saved units, else the built-in ones). */
async function unitDecimalsOf(ctx: ServerCtx, codes: string[]) {
  const rows = await ctx.db
    .collection<{
      _id: string;
      key: string;
      value: unknown;
      createdAt: string;
      deletedAt?: string | null;
    }>("settings")
    .find(
      {
        _id: {
          $in: [...new Set(codes)].map(
            (code) => `${ctx.storeId}:${unitSettingKey(code)}`,
          ),
        },
      },
      { session: ctx.session },
    )
    .toArray();
  const units = mergeUnits(unitRecordsFromSettings(rows));
  return (code: string) => unitDecimals(code, units);
}

/**
 * What is wrong with a product's packs and MRP as it will be saved (the device checks the same
 * before it queues anything), or null. Every level, the base unit included, is counted in whole
 * numbers, and the MRP is printed for at most the biggest level.
 */
export async function packsAndMrpProblem(
  ctx: ServerCtx,
  p: Record<string, unknown>,
): Promise<string | null> {
  const unit = String(p.unit ?? "");
  const packs = Array.isArray(p.packs) ? (p.packs as PackLevel[]) : [];
  if (packs.length > 0) {
    const decimals = await unitDecimalsOf(ctx, [
      unit,
      ...packs.map((l) => l.unit),
    ]);
    if (packProblem(unit, packs, decimals)) return "INVALID_PAYLOAD";
  }
  if (
    mrpProblem({
      mrp: p.mrp as number | null | undefined,
      mrpPer: p.mrpPer as number | null | undefined,
      packs,
    })
  )
    return "INVALID_PAYLOAD";
  return null;
}

/** Stock has moved: some movement names it, or its stock is not zero. */
async function hasStockHistory(ctx: ServerCtx, product: StoredDoc) {
  if (Number(product.stock ?? 0) !== 0) return true;
  return (
    (await ctx.db
      .collection("stockMovements")
      .countDocuments(
        { storeId: ctx.storeId, productId: product._id } as never,
        { session: ctx.session, limit: 1 },
      )) > 0
  );
}

const PACK_FIELDS = ["unit", "packs", "mrp", "mrpPer"] as const;

/** A stored record's MRP fields, as the pack math reads them. */
export const mrpFields = (d: Record<string, unknown>) => ({
  mrp: d.mrp as number | null | undefined,
  mrpPer: d.mrpPer as number | null | undefined,
});

export const productConfig: MasterConfig = {
  collection: "products",
  criticalFields: PRODUCT_CRITICAL_FIELDS,
  derive: (doc) => derivedSearchFields("products", doc),
  refine: async (ctx, before, effective) => {
    const after = { ...before, ...effective };
    // A product sold in packs counts stock, movements and every sale line's factor in its base
    // unit: once anything has moved, changing it would silently turn 30 tablets into 30 strips. A
    // product without packs (every grocery item) may still change its unit, as it always could,
    // exactly like the device (src/commands/local/registry.ts).
    const hasPacks = (d: Record<string, unknown>) =>
      Array.isArray(d.packs) && d.packs.length > 0;
    if (
      "unit" in effective &&
      effective.unit !== before.unit &&
      (hasPacks(before) || hasPacks(after)) &&
      (await hasStockHistory(ctx, before))
    )
      return { error: "UNIT_LOCKED" };
    // Only an edit of the packs or the MRP is checked, so an older record can still be edited.
    if (PACK_FIELDS.some((f) => f in effective)) {
      const problem = await packsAndMrpProblem(ctx, after);
      if (problem) return { error: problem };
    }
    // With an MRP the selling price (per base unit) is worked out from it, whatever was sent, so
    // lists and reports that read the selling price keep working.
    const derived = derivedSellingPrice(mrpFields(after));
    if (
      derived !== null &&
      ("sellingPrice" in effective || derived !== before.sellingPrice)
    )
      effective.sellingPrice = derived;
    // When and from what the MRP changed: a sale rung up offline at the old MRP before the change
    // is still honoured (see saleListPrice in src/lib/packs.ts).
    const was = mrpOf(mrpFields(before));
    const now = mrpOf(mrpFields(after));
    if (was && (!now || now.mrp !== was.mrp || now.mrpPer !== was.mrpPer))
      return {
        also: {
          previousMrp: was.mrp,
          previousMrpPer: was.mrpPer,
          mrpChangedAt: new Date().toISOString(),
        },
      };
    return {};
  },
};

export interface StoredMovement {
  _id: string;
  storeId: string;
  productId: string;
  type: string;
  qtyDelta: number;
  note: string;
  refType: string | null;
  refId: string | null;
  /** The batch it moved (absent: the pool; every grocery movement). */
  batchId?: string | null;
  /** Poisha of cost it moved into (+) or out of (−) its batch. Sales carry none. */
  costDelta?: number;
  /** Why (a write-off reason code). */
  reason?: string;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  deviceId: string;
  version: number;
  syncSeq: number;
}

export const productChange = (doc: StoredDoc): WireChange => ({
  collection: "products",
  doc: toWire(doc),
});
const movementChange = (m: StoredMovement): WireChange => ({
  collection: "stockMovements",
  doc: toWire(m as unknown as StoredDoc),
});

function newMovement(
  ctx: ServerCtx,
  m: {
    id: string;
    productId: string;
    type: string;
    qtyDelta: number;
    note: string;
    syncSeq: number;
  },
): StoredMovement {
  return {
    _id: m.id,
    storeId: ctx.storeId,
    productId: m.productId,
    type: m.type,
    qtyDelta: m.qtyDelta,
    note: m.note,
    refType: null,
    refId: null,
    createdAt: ctx.opCreatedAt,
    updatedAt: ctx.opCreatedAt,
    createdBy: ctx.actorUserId,
    deviceId: ctx.deviceId,
    version: 1,
    syncSeq: m.syncSeq,
  };
}

export async function productCreate(
  ctx: ServerCtx,
  payload: CommandPayload<"product.create">,
): Promise<ApplyResult> {
  const { id, openingStock, openingMovementId, ...sent } = payload;
  const fields: Record<string, unknown> = { ...sent };
  const products = ctx.db.collection<StoredDoc>("products");
  const movements = ctx.db.collection<StoredMovement>("stockMovements");

  const existing = await products.findOne(
    { _id: id },
    { session: ctx.session },
  );
  if (existing) {
    if (existing.storeId !== ctx.storeId)
      return { status: "rejected", error: "ID_COLLISION" };
    return { status: "applied", docs: [productChange(existing)] };
  }
  const problem = await packsAndMrpProblem(ctx, fields);
  if (problem) return { status: "rejected", error: problem };
  // With an MRP the selling price is worked out from it (see productConfig.refine).
  const derived = derivedSellingPrice(mrpFields(fields));
  if (derived !== null) fields.sellingPrice = derived;

  const withMovement = openingStock !== 0;
  const first = await allocSeq(
    ctx.db,
    ctx.session,
    ctx.storeId,
    withMovement ? 2 : 1,
  );
  const doc: StoredDoc = {
    ...fields,
    _id: id,
    storeId: ctx.storeId,
    stock: openingStock,
    version: 1,
    fieldVersions: Object.fromEntries(
      [...Object.keys(fields), "stock"].map((f) => [f, 1]),
    ),
    createdAt: ctx.opCreatedAt,
    updatedAt: ctx.opCreatedAt,
    createdBy: ctx.actorUserId,
    deviceId: ctx.deviceId,
    deletedAt: null,
    syncSeq: first,
  };
  Object.assign(doc, derivedSearchFields("products", doc));
  await products.insertOne(doc, { session: ctx.session });

  const docs = [productChange(doc)];
  if (withMovement) {
    const movement = newMovement(ctx, {
      id: openingMovementId,
      productId: id,
      type: "opening",
      qtyDelta: openingStock,
      note: "",
      syncSeq: first + 1,
    });
    await movements.insertOne(movement, { session: ctx.session });
    docs.push(movementChange(movement));
  }
  return { status: "applied", docs };
}

/**
 * Adds a movement to the ledger and moves the product's stock by the same delta, atomically.
 * Stock is only ever changed with $inc, never overwritten, so two devices adjusting the same
 * product offline add up instead of one erasing the other.
 *
 * On a batch (pharmacy): the batch moves too, with its cost: stock coming in is worth the product's
 * purchase price, stock going out (a write-off) leaves at the batch's average cost, so the average
 * of what stays does not move. A new batch named by the adjustment is created (its id worked out
 * again here). A grocery adjustment is stored exactly as before.
 */
export async function stockAdjust(
  ctx: ServerCtx,
  payload: CommandPayload<"stock.adjust">,
): Promise<ApplyResult> {
  const products = ctx.db.collection<StoredDoc>("products");
  const movements = ctx.db.collection<StoredMovement>("stockMovements");

  const product = await products.findOne(
    { _id: payload.productId, storeId: ctx.storeId },
    { session: ctx.session },
  );
  if (!product) return { status: "rejected", error: "NOT_FOUND" };
  if (product.deletedAt)
    return {
      status: "rejected",
      error: "DELETED",
      docs: [productChange(product)],
    };

  const already = await movements.findOne(
    { _id: payload.movementId },
    { session: ctx.session },
  );
  // An id that belongs to another shop is a clash, never an answer: nothing of theirs is returned.
  if (already && already.storeId !== ctx.storeId)
    return { status: "rejected", error: "ID_COLLISION" };
  if (already)
    return {
      status: "applied",
      docs: [productChange(product), movementChange(already)],
    };

  // The batch it changes (and its cost), when it names one.
  let writer: BatchWriter | null = null;
  let batchId: string | null = null;
  let costDelta: number | undefined;
  if (payload.batchId) {
    const nb = payload.newBatch;
    // A batch merged since (a stale device): the stock is in the batch it was merged into now.
    writer = new BatchWriter(
      ctx,
      await loadBatchesWithTargets(ctx, [payload.batchId]),
    );
    const existing = writer.get(resolveBatchId(payload.batchId, writer.known));
    if (existing) {
      if (existing.productId !== payload.productId)
        return { status: "rejected", error: "INVALID_BATCH" };
      batchId = existing._id;
    } else if (nb) {
      const anchor =
        mrpOf({ mrp: nb.mrp, mrpPer: nb.mrpPer }) ?? productMrp(product);
      const result = writer.upsert({
        productId: payload.productId,
        key: nb.quarantineOf
          ? quarantineKey(nb.quarantineOf)
          : batchIdentity({ batchNo: nb.batchNo, expiry: nb.expiry }),
        batchNo: nb.batchNo,
        expiry: nb.expiry,
        mfgDate: nb.mfgDate,
        mrp: anchor?.mrp,
        mrpPer: anchor?.mrpPer,
        boxBase: nb.boxBase,
        receivedAt: await storeDay(ctx),
        status: nb.quarantineOf ? "quarantined" : (nb.status ?? "active"),
        quarantineOf: nb.quarantineOf ?? null,
      });
      if (result.id !== payload.batchId)
        return { status: "rejected", error: "INVALID_BATCH" };
      batchId = result.id;
    } else return { status: "rejected", error: "INVALID_BATCH" };
    const fallback = purchasePriceOf(product);
    const batch = writer.get(batchId) as StoredBatch;
    // (In at the purchase price, out at the batch's average: the device's rule too.)
    const moved =
      payload.qtyDelta > 0
        ? costAtPrice(fallback, payload.qtyDelta)
        : costFromBatch(batch, fallback, -payload.qtyDelta);
    costDelta =
      moved === undefined ? undefined : payload.qtyDelta > 0 ? moved : -moved;
    writer.move(batchId, payload.qtyDelta, costDelta);
  }

  const tracked =
    payload.qtyDelta > 0 && product.stockStatus === "uncounted"
      ? { stockStatus: "tracked" }
      : null;
  let seq = await allocSeq(
    ctx.db,
    ctx.session,
    ctx.storeId,
    2 + (writer?.size ?? 0),
    writer?.flags,
  );
  const next = () => seq++;
  const movement = movementDoc(ctx, {
    id: payload.movementId,
    productId: payload.productId,
    type: payload.type,
    qtyDelta: payload.qtyDelta,
    note: payload.note,
    batchId,
    costDelta,
    reason: payload.reason,
    syncSeq: next(),
  });
  await movements.insertOne(movement, { session: ctx.session });
  const batchDocs = writer ? await writer.write(next) : [];

  const updated = await products.findOneAndUpdate(
    { _id: payload.productId, storeId: ctx.storeId },
    {
      $inc: { stock: payload.qtyDelta, version: 1 },
      $set: {
        syncSeq: next(),
        "fieldVersions.stock": product.version + 1,
        ...(tracked
          ? { ...tracked, "fieldVersions.stockStatus": product.version + 1 }
          : {}),
        updatedAt:
          ctx.opCreatedAt > product.updatedAt
            ? ctx.opCreatedAt
            : product.updatedAt,
      },
    },
    { returnDocument: "after", session: ctx.session },
  );

  await writeAudit(ctx, {
    action: "stock.adjust",
    entity: "product",
    entityId: payload.productId,
    oldValue: { stock: product.stock },
    newValue: {
      stock: product.stock + payload.qtyDelta,
      type: payload.type,
      note: payload.note,
      ...(batchId ? { batchId, costDelta } : {}),
      ...(payload.reason ? { reason: payload.reason } : {}),
    },
  });
  return {
    status: "applied",
    docs: [
      productChange(updated ?? product),
      movementChange(movement),
      ...batchDocs,
    ],
  };
}
