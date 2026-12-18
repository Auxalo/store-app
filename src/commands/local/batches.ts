import { can } from "@/auth/permissions";
import {
  batchUpdateFields,
  mrpPerBase as perBase,
  raisesMrp,
} from "@/db/local/batch-effects";
import type { StoreDB } from "@/db/local/db";
import { shopToday } from "@/db/local/queries/batches";
import type { Batch, Product, StockMovement } from "@/db/local/types";
import { mrpRaiseVerdict } from "@/lib/batch-checks";
import { clearanceProblem } from "@/lib/clearance";
import {
  batchIdentity,
  batchIdFor,
  batchKey,
  costAtPrice,
  costFromBatch,
  extendsExpiry,
  oldStockKey,
  quarantineBatchId,
  resolveBatchId,
} from "@/lib/batches";
import { mrpOf, stockQty } from "@/lib/packs";
import { lineTotal } from "@/lib/qty";
import type { NewBatch } from "@/schemas/batch";
import type { StockMovementType } from "@/schemas/product";
import type { CommandInput, CommandPayload } from "../definitions";
import {
  AlreadyExistsError,
  ConflictError,
  NotFoundError,
  PermissionError,
} from "../errors";
import type { LocalContext } from "./registry";

/**
 * Batches on the device: the records stock comes into and goes out of (see src/lib/batches.ts),
 * and the commands that only move stock between them. A batch's `qty`, `costTotal` and `costQty`
 * are kept equal to the sums of the movements that name it, written in the same transaction.
 *
 * Nothing here runs for a product without `trackBatch` (every grocery item): its movements are
 * written exactly as before, without a batch or a cost.
 */

/** What a command says about a batch it brings stock into. */
export interface BatchMeta {
  batchId: string;
  batchNo?: string;
  expiry: string;
  mfgDate?: string | null;
  mrp?: number;
  mrpPer?: number;
  boxBase?: number;
  quarantineOf?: string | null;
  status?: "active" | "quarantined";
  supplierId?: string | null;
  firstPurchaseId?: string | null;
  /** "YYYY-MM-DD" it came in. */
  receivedAt: string;
}

/**
 * The id a batch must have: worked out from the shop, the product and the batch's identity (its
 * batch no., or its expiry month), so every device and the server agree on it. A quarantine twin's
 * id comes from the batch it is set aside from.
 */
export function expectedBatchId(
  storeId: string,
  productId: string,
  meta: Pick<BatchMeta, "batchNo" | "expiry" | "quarantineOf">,
): string {
  if (meta.quarantineOf)
    return quarantineBatchId(storeId, productId, meta.quarantineOf);
  return batchIdFor(
    storeId,
    productId,
    batchIdentity({ batchNo: meta.batchNo ?? "", expiry: meta.expiry }),
  );
}

/** The id of the old-stock batch a purchase turns a product's pool into (plan N12). */
export const oldStockBatchId = (
  storeId: string,
  productId: string,
  purchaseId: string,
) => batchIdFor(storeId, productId, oldStockKey(purchaseId));

/** Refuses a batch id that is not the one the batch's identity gives (CONFLICT:invalidBatch). */
export function checkBatchId(
  storeId: string,
  productId: string,
  meta: Pick<BatchMeta, "batchId" | "batchNo" | "expiry" | "quarantineOf">,
) {
  if (meta.batchId !== expectedBatchId(storeId, productId, meta))
    throw new ConflictError("invalidBatch");
}

/**
 * The batch stock comes into: the existing one (a later invoice of the same batch; a lower MRP on
 * it is taken, a higher one is not, as on the server), or a new one with no stock yet.
 */
export async function ensureBatch(
  db: StoreDB,
  ctx: LocalContext,
  productId: string,
  meta: BatchMeta,
  now: string,
): Promise<Batch> {
  const existing = await db.batches.get(meta.batchId);
  if (existing) {
    if (existing.productId !== productId)
      throw new ConflictError("invalidBatch");
    const was = mrpOf(existing);
    const next = mrpOf(meta);
    if (was && next && perBase(next) < perBase(was)) {
      const changes = {
        mrp: next.mrp,
        mrpPer: next.mrpPer,
        previousMrp: was.mrp,
        previousMrpPer: was.mrpPer,
        mrpChangedAt: now,
        version: existing.version + 1,
        updatedAt: now,
      };
      await db.batches.update(existing.id, changes);
      return { ...existing, ...changes };
    }
    return existing;
  }
  const anchor = mrpOf(meta);
  const batch: Batch = {
    id: meta.batchId,
    storeId: ctx.storeId,
    productId,
    batchNo: meta.batchNo ?? "",
    batchKey: batchKey(meta.batchNo ?? ""),
    expiry: meta.expiry,
    ...(meta.mfgDate ? { mfgDate: meta.mfgDate } : {}),
    ...(anchor
      ? { mrp: anchor.mrp, mrpPer: anchor.mrpPer, mrpMax: anchor.mrp }
      : {}),
    ...(meta.boxBase ? { boxBase: meta.boxBase } : {}),
    qty: 0,
    costTotal: 0,
    costQty: 0,
    ...(meta.supplierId ? { supplierId: meta.supplierId } : {}),
    ...(meta.firstPurchaseId ? { firstPurchaseId: meta.firstPurchaseId } : {}),
    receivedAt: meta.receivedAt,
    status: meta.status ?? "active",
    ...(meta.quarantineOf ? { quarantineOf: meta.quarantineOf } : {}),
    createdAt: now,
    updatedAt: now,
    createdBy: ctx.actorUserId,
    deviceId: ctx.deviceId,
    version: 1,
  };
  await db.batches.add(batch);
  return batch;
}

/** A batch's figures moved by a movement (qty; cost and costed qty when it carries a cost). */
export async function moveBatch(
  db: StoreDB,
  batchId: string,
  qtyDelta: number,
  costDelta: number | undefined,
  now: string,
) {
  const batch = await db.batches.get(batchId);
  if (!batch) return;
  await db.batches.update(batchId, {
    qty: batch.qty + qtyDelta,
    ...(costDelta !== undefined
      ? {
          costTotal: batch.costTotal + costDelta,
          costQty: batch.costQty + qtyDelta,
        }
      : {}),
    version: batch.version + 1,
    updatedAt: now,
  });
}

export interface MovementSpec {
  id: string;
  productId: string;
  type: StockMovementType;
  qtyDelta: number;
  note: string;
  refType?: string | null;
  refId?: string | null;
  /** The batch it moves (absent or null: the pool; such a movement is written as it always was). */
  batchId?: string | null;
  costDelta?: number;
  reason?: string;
}

/**
 * A stock movement, and its batch's figures with it. A movement without a batch (every grocery
 * one) is written exactly as before. The product's own stock is moved by the caller (once per
 * product).
 */
export function movementRecord(
  ctx: LocalContext,
  m: MovementSpec,
  now: string,
): StockMovement {
  return {
    id: m.id,
    storeId: ctx.storeId,
    productId: m.productId,
    type: m.type,
    qtyDelta: m.qtyDelta,
    note: m.note,
    ...(m.refType !== undefined ? { refType: m.refType } : {}),
    ...(m.refId !== undefined ? { refId: m.refId } : {}),
    ...(m.batchId ? { batchId: m.batchId } : {}),
    ...(m.batchId && m.costDelta !== undefined
      ? { costDelta: m.costDelta }
      : {}),
    ...(m.reason ? { reason: m.reason } : {}),
    createdAt: now,
    createdBy: ctx.actorUserId,
    deviceId: ctx.deviceId,
  };
}

/** Writes movements and moves the batches they name. */
export async function addMovements(
  db: StoreDB,
  ctx: LocalContext,
  specs: MovementSpec[],
  now: string,
) {
  if (specs.length === 0) return;
  await db.stockMovements.bulkAdd(
    specs.map((m) => movementRecord(ctx, m, now)),
  );
  for (const m of specs)
    if (m.batchId) await moveBatch(db, m.batchId, m.qtyDelta, m.costDelta, now);
}

/** Moves a product's stock (once per product per command), if it still exists on this device. */
export async function moveProductStock(
  db: StoreDB,
  productId: string,
  delta: number,
  now: string,
  extra: Partial<Product> = {},
) {
  const product = await db.products.get(productId);
  if (!product || product.deletedAt) return false;
  await db.products.update(productId, {
    stock: product.stock + delta,
    ...extra,
    version: product.version + 1,
    updatedAt: now,
  });
  return true;
}

const negate = (cost: number | undefined) =>
  cost === undefined ? undefined : -cost;

/**
 * The cost `qty` milli base units carry into (+) or out of (−) a batch (plan §6.1): in, at the
 * product's purchase price (costAtPrice); out, at the batch's average (costFromBatch). Undefined
 * when there is no cost to move. The server uses the same two helpers.
 */
export function costMove(
  batch: Pick<Batch, "costTotal" | "costQty">,
  purchasePrice: number,
  qty: number,
): number | undefined {
  if (qty >= 0) return costAtPrice(purchasePrice, qty);
  return negate(costFromBatch(batch, purchasePrice, -qty));
}

const liveProduct = async (db: StoreDB, productId: string) => {
  const product = await db.products.get(productId);
  if (!product || product.deletedAt) throw new NotFoundError("product");
  return product;
};

/** A batch of this product that can still hold stock (a merged one's stock is in its target). */
async function liveBatch(db: StoreDB, productId: string, batchId: string) {
  const all = new Map(
    (await db.batches.where("productId").equals(productId).toArray()).map(
      (b) => [b.id, b],
    ),
  );
  const batch = all.get(resolveBatchId(batchId, all));
  if (!batch) throw new NotFoundError("batch");
  return batch;
}

const metaOf = (b: NewBatch, receivedAt: string): BatchMeta => ({
  batchId: b.batchId,
  batchNo: b.batchNo,
  expiry: b.expiry,
  mfgDate: b.mfgDate,
  mrp: b.mrp,
  mrpPer: b.mrpPer,
  boxBase: b.boxBase,
  quarantineOf: b.quarantineOf ?? null,
  status: b.status,
  receivedAt,
});

/**
 * A manager may not give stock a later expiry than it has (only the owner corrects an expiry), nor
 * move stock out of an expired batch into a sellable place: both would put expired medicine back
 * on sale (plan §6.4).
 */
function checkExpiryRule(
  ctx: LocalContext,
  from: { expiry: string } | null,
  to: { expiry: string } | null,
  today: string,
) {
  if (extendsExpiry(from, to, today) && !can(ctx.role, "settings.manage"))
    throw new PermissionError("settings.manage");
}

// ---------------------------------------------------------------------------------------------
// stock.adjust

export async function stockAdjust(
  db: StoreDB,
  ctx: LocalContext,
  input: CommandInput<"stock.adjust">,
  now: string,
): Promise<CommandPayload<"stock.adjust">> {
  const product = await liveProduct(db, input.productId);
  // Newer adjustments name their movement after themselves (`${id}:m0`), so undo finds it.
  const id = input.id ?? input.movementId;
  const movementId = input.id ? input.movementId : `${id}:m0`;
  if (await db.stockMovements.get(movementId))
    throw new AlreadyExistsError("movement");

  let batchId: string | null = null;
  let costDelta: number | undefined;
  if (input.batchId) {
    let batch: Batch;
    if (input.newBatch) {
      checkBatchId(ctx.storeId, product.id, input.newBatch);
      batch = await ensureBatch(
        db,
        ctx,
        product.id,
        metaOf(input.newBatch, await shopToday(db)),
        now,
      );
    } else batch = await liveBatch(db, product.id, input.batchId);
    batchId = batch.id;
    costDelta = costMove(batch, product.purchasePrice, input.qtyDelta);
  }

  await addMovements(
    db,
    ctx,
    [
      {
        id: movementId,
        productId: product.id,
        type: input.type,
        qtyDelta: input.qtyDelta,
        note: input.note,
        batchId,
        costDelta,
        reason: input.reason,
      },
    ],
    now,
  );
  await moveProductStock(db, product.id, input.qtyDelta, now);
  return {
    ...input,
    id,
    movementId,
    ...(batchId ? { batchId } : {}),
    ...(batchId && costDelta !== undefined ? { costDelta } : {}),
  };
}

// ---------------------------------------------------------------------------------------------
// stock.opening

export async function stockOpening(
  db: StoreDB,
  ctx: LocalContext,
  input: CommandInput<"stock.opening">,
  now: string,
): Promise<CommandPayload<"stock.opening">> {
  if (await db.stockMovements.get(`${input.id}:m0`))
    throw new AlreadyExistsError("opening");
  const today = await shopToday(db);
  const products = new Map<string, Product>();
  for (const productId of new Set(input.lines.map((l) => l.productId)))
    products.set(productId, await liveProduct(db, productId));

  const lines = [];
  const specs: MovementSpec[] = [];
  for (const [index, line] of input.lines.entries()) {
    const product = products.get(line.productId) as Product;
    // A product that keeps batches gets its batch worked out from the batch no. and expiry.
    const expiry = line.expiry;
    let batchId = line.batchId;
    if (batchId === null && product.trackBatch && expiry !== null)
      batchId = expectedBatchId(ctx.storeId, product.id, {
        batchNo: line.batchNo,
        expiry,
      });
    const base = stockQty(line);
    let costDelta: number | undefined;
    if (batchId !== null && expiry !== null) {
      checkBatchId(ctx.storeId, product.id, {
        batchId,
        batchNo: line.batchNo,
        expiry,
      });
      await ensureBatch(
        db,
        ctx,
        product.id,
        {
          batchId,
          batchNo: line.batchNo,
          expiry,
          mfgDate: line.mfgDate,
          mrp: line.mrp,
          mrpPer: line.mrpPer,
          boxBase: line.boxBase,
          receivedAt: today,
        },
        now,
      );
      // Its cost when it was given; otherwise the product's purchase price; unknown when neither.
      costDelta =
        line.unitCost !== undefined && line.unitCost > 0
          ? lineTotal(line.unitCost, line.qty)
          : costAtPrice(product.purchasePrice, base);
    }
    specs.push({
      id: `${input.id}:m${index}`,
      productId: product.id,
      type: "opening",
      qtyDelta: base,
      note: input.note,
      refType: "opening",
      refId: input.id,
      batchId,
      costDelta,
    });
    lines.push({ ...line, batchId });
  }
  await addMovements(db, ctx, specs, now);

  const deltas = new Map<string, number>();
  for (const m of specs)
    deltas.set(m.productId, (deltas.get(m.productId) ?? 0) + m.qtyDelta);
  for (const [productId, delta] of deltas) {
    const product = products.get(productId) as Product;
    // Its stock has been counted now.
    await moveProductStock(
      db,
      productId,
      delta,
      now,
      product.stockStatus === "uncounted" ? { stockStatus: "tracked" } : {},
    );
  }
  return { ...input, lines };
}

// ---------------------------------------------------------------------------------------------
// batch.update

export async function batchUpdate(
  db: StoreDB,
  ctx: LocalContext,
  input: CommandInput<"batch.update">,
  now: string,
): Promise<CommandPayload<"batch.update">> {
  const batch = await db.batches.get(input.batchId);
  if (!batch || batch.productId !== input.productId)
    throw new NotFoundError("batch");
  if (batch.status === "merged") throw new ConflictError("BATCH_MERGED");
  // Raising a printed price is the owner's (a manager may only lower it), except a manager's fix
  // (`mrpFix`, with a reason) within 24 h of the purchase that created the batch: a typo fixed while
  // the owner is away (plan §9.6).
  if (raisesMrp(batch, input.changes)) {
    const purchase = batch.firstPurchaseId
      ? await db.purchases.get(batch.firstPurchaseId)
      : undefined;
    const verdict = mrpRaiseVerdict({
      isOwner: can(ctx.role, "settings.manage"),
      isManager: input.mrpFix === true && can(ctx.role, "stock.adjust"),
      purchaseCreatedAt:
        purchase && purchase.status !== "voided" ? purchase.createdAt : null,
      now,
      reason: input.reason,
    });
    if (verdict !== "ok") throw new PermissionError("settings.manage");
  }
  // A clearance discount (plan §8.4, Phase 4): only on near-expiry stock, from today to no later
  // than its expiry (clearing it is always allowed).
  if (input.changes.clearance !== undefined) {
    const problem = clearanceProblem(
      input.changes.clearance,
      batch,
      await shopToday(db),
    );
    if (problem) throw new ConflictError("CLEARANCE");
  }
  const next = batchUpdateFields(batch, input.changes, now);
  await db.batches.update(batch.id, {
    ...next,
    version: batch.version + 1,
    updatedAt: now,
  });
  return { ...input, baseVersion: batch.version };
}

// ---------------------------------------------------------------------------------------------
// batch.transfer / batch.merge

/** Where a transfer or merge puts stock: an existing batch, a new one, or the pool (null). */
async function targetOf(
  db: StoreDB,
  ctx: LocalContext,
  product: Product,
  toBatchId: string | null,
  newBatch: NewBatch | undefined,
  today: string,
  now: string,
): Promise<Batch | null> {
  if (toBatchId === null) return null;
  if (newBatch) {
    checkBatchId(ctx.storeId, product.id, newBatch);
    if (newBatch.quarantineOf) {
      // A twin keeps what its batch says of itself (batch no., expiry, MRP, box size).
      const of = await liveBatch(db, product.id, newBatch.quarantineOf);
      return ensureBatch(
        db,
        ctx,
        product.id,
        {
          batchId: newBatch.batchId,
          batchNo: of.batchNo,
          expiry: of.expiry,
          mfgDate: of.mfgDate ?? null,
          mrp: of.mrp ?? undefined,
          mrpPer: of.mrpPer ?? undefined,
          boxBase: of.boxBase ?? undefined,
          quarantineOf: of.id,
          status: newBatch.status ?? "quarantined",
          supplierId: of.supplierId ?? null,
          receivedAt: of.receivedAt,
        },
        now,
      );
    }
    return ensureBatch(db, ctx, product.id, metaOf(newBatch, today), now);
  }
  return liveBatch(db, product.id, toBatchId);
}

/** The pair of movements of a transfer: out of one place, into the other, with the cost. */
function transferMoves(
  id: string,
  product: Product,
  from: Batch | null,
  to: Batch | null,
  qty: number,
  cost: number | undefined,
  input: { reason: string; note: string },
): MovementSpec[] {
  const common = {
    productId: product.id,
    type: "transfer" as const,
    note: input.note,
    refType: "transfer",
    refId: id,
    reason: input.reason || undefined,
  };
  return [
    {
      ...common,
      id: `${id}:out`,
      qtyDelta: -qty,
      batchId: from?.id ?? null,
      costDelta: cost !== undefined ? -cost : undefined,
    },
    {
      ...common,
      id: `${id}:in`,
      qtyDelta: qty,
      batchId: to?.id ?? null,
      costDelta: cost,
    },
  ];
}

export async function batchTransfer(
  db: StoreDB,
  ctx: LocalContext,
  input: CommandInput<"batch.transfer">,
  now: string,
): Promise<CommandPayload<"batch.transfer">> {
  if (await db.stockMovements.get(`${input.id}:out`))
    throw new AlreadyExistsError("transfer");
  const product = await liveProduct(db, input.productId);
  const today = await shopToday(db);
  const from =
    input.fromBatchId === null
      ? null
      : await liveBatch(db, product.id, input.fromBatchId);
  const to = await targetOf(
    db,
    ctx,
    product,
    input.toBatchId,
    input.newBatch,
    today,
    now,
  );
  if (from && to && from.id === to.id) throw new ConflictError("sameBatch");
  checkExpiryRule(ctx, from, to, today);

  // The cost goes with the stock, at the source's average (the pool: at the purchase price).
  const cost = from
    ? costMove(from, product.purchasePrice, -input.qty)
    : negate(costAtPrice(product.purchasePrice, input.qty));
  const moved = cost === undefined ? undefined : -cost;
  await addMovements(
    db,
    ctx,
    transferMoves(input.id, product, from, to, input.qty, moved, input),
    now,
  );
  // (The product's own stock does not change: it only moved between its batches.)
  return {
    ...input,
    fromBatchId: from?.id ?? null,
    toBatchId: to?.id ?? null,
    ...(moved !== undefined ? { cost: moved } : {}),
  };
}

export async function batchMerge(
  db: StoreDB,
  ctx: LocalContext,
  input: CommandInput<"batch.merge">,
  now: string,
): Promise<CommandPayload<"batch.merge">> {
  if (await db.stockMovements.get(`${input.id}:out`))
    throw new AlreadyExistsError("merge");
  const product = await liveProduct(db, input.productId);
  const today = await shopToday(db);
  const from = await db.batches.get(input.fromBatchId);
  if (!from || from.productId !== product.id) throw new NotFoundError("batch");
  if (from.status === "merged") throw new ConflictError("BATCH_MERGED");
  const to = (await targetOf(
    db,
    ctx,
    product,
    input.toBatchId,
    input.newBatch,
    today,
    now,
  )) as Batch;
  if (to.id === from.id) throw new ConflictError("sameBatch");
  checkExpiryRule(ctx, from, to, today);

  // All of it, with all of its cost (its average stays with what was sold before).
  const qty = from.qty;
  const cost =
    qty !== 0 ? costFromBatch(from, product.purchasePrice, qty) : undefined;
  if (qty !== 0)
    await addMovements(
      db,
      ctx,
      transferMoves(input.id, product, from, to, qty, cost, input),
      now,
    );
  const after = await db.batches.get(from.id);
  await db.batches.update(from.id, {
    status: "merged",
    mergedInto: to.id,
    version: (after?.version ?? from.version) + 1,
    updatedAt: now,
  });
  return {
    ...input,
    toBatchId: to.id,
    qty,
    ...(cost !== undefined ? { cost } : {}),
  };
}
