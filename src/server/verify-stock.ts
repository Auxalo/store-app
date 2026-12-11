import type { Db } from "mongodb";
import { writeAudit } from "./audit";
import { allocSeq } from "./sync/txn";

/**
 * Checks a shop's stock caches against its movements (plan §6.1, N8):
 *   product.stock  = Σ qtyDelta of the product's movements
 *   batch.qty      = Σ qtyDelta of the batch's movements
 *   batch.costTotal = Σ costDelta of the batch's movements
 *   batch.costQty  = Σ qtyDelta of the batch's movements that carry a costDelta
 * With `fix`, each product or batch that is off gets a correction movement (type "correction",
 * reason "verify-stock") that brings its movements to what the record says. The cache is taken
 * as the truth: it is what the shop has been selling from, and what a person last counted.
 */

export interface StockMismatch {
  kind: "product" | "batch";
  id: string;
  productId: string;
  field: "stock" | "qty" | "costTotal" | "costQty";
  /** What the record says. */
  cached: number;
  /** What its movements add up to. */
  fromMovements: number;
}

export interface VerifyResult {
  storeId: string;
  products: number;
  batches: number;
  mismatches: StockMismatch[];
  /** Correction movements written (with `fix`). */
  fixed: number;
}

interface Sums {
  qty: number;
  cost: number;
  costQty: number;
}

export async function verifyStock(
  db: Db,
  storeId: string,
  options: { fix?: boolean } = {},
): Promise<VerifyResult> {
  const [products, batches, byProduct, byBatch] = await Promise.all([
    db
      .collection<{ _id: string; stock?: number }>("products")
      .find({ storeId }, { projection: { stock: 1 } })
      .toArray(),
    db
      .collection<{
        _id: string;
        productId: string;
        qty?: number;
        costTotal?: number;
        costQty?: number;
      }>("batches")
      .find(
        { storeId },
        { projection: { productId: 1, qty: 1, costTotal: 1, costQty: 1 } },
      )
      .toArray(),
    db
      .collection("stockMovements")
      .aggregate<{ _id: string; qty: number }>([
        { $match: { storeId } },
        { $group: { _id: "$productId", qty: { $sum: "$qtyDelta" } } },
      ])
      .toArray(),
    db
      .collection("stockMovements")
      .aggregate<{ _id: string } & Sums>([
        { $match: { storeId, batchId: { $type: "string" } } },
        {
          $group: {
            _id: "$batchId",
            qty: { $sum: "$qtyDelta" },
            cost: { $sum: { $ifNull: ["$costDelta", 0] } },
            costQty: {
              $sum: {
                $cond: [
                  { $eq: [{ $type: "$costDelta" }, "missing"] },
                  0,
                  "$qtyDelta",
                ],
              },
            },
          },
        },
      ])
      .toArray(),
  ]);
  const productSums = new Map(byProduct.map((r) => [r._id, r.qty]));
  const batchSums = new Map(byBatch.map((r) => [r._id, r]));
  const mismatches: StockMismatch[] = [];
  for (const p of products) {
    const cached = Number(p.stock ?? 0);
    const fromMovements = productSums.get(p._id) ?? 0;
    if (cached !== fromMovements)
      mismatches.push({
        kind: "product",
        id: p._id,
        productId: p._id,
        field: "stock",
        cached,
        fromMovements,
      });
  }
  for (const b of batches) {
    const sums = batchSums.get(b._id) ?? { qty: 0, cost: 0, costQty: 0 };
    const check = (
      field: "qty" | "costTotal" | "costQty",
      cached: number,
      fromMovements: number,
    ) => {
      if (cached !== fromMovements)
        mismatches.push({
          kind: "batch",
          id: b._id,
          productId: b.productId,
          field,
          cached,
          fromMovements,
        });
    };
    check("qty", Number(b.qty ?? 0), sums.qty);
    check("costTotal", Number(b.costTotal ?? 0), sums.cost);
    check("costQty", Number(b.costQty ?? 0), sums.costQty);
  }

  let fixed = 0;
  if (options.fix && mismatches.length > 0)
    fixed = await writeCorrections(db, storeId, mismatches);
  return {
    storeId,
    products: products.length,
    batches: batches.length,
    mismatches,
    fixed,
  };
}

/**
 * One correction movement per product or batch that is off, in one transaction with the store's
 * change numbers. A batch's movement moves its product's stock too, so a product's own correction
 * leaves out what its batches' corrections already move.
 */
async function writeCorrections(
  db: Db,
  storeId: string,
  mismatches: StockMismatch[],
): Promise<number> {
  const now = new Date().toISOString();
  const rows: Array<Record<string, unknown>> = [];
  const batchQtyByProduct = new Map<string, number>();
  const batches = new Map<string, StockMismatch[]>();
  for (const m of mismatches)
    if (m.kind === "batch")
      batches.set(m.id, [...(batches.get(m.id) ?? []), m]);
  for (const [batchId, list] of batches) {
    const of = (field: StockMismatch["field"]) =>
      list.find((m) => m.field === field);
    const qty = of("qty");
    const cost = of("costTotal");
    const costQty = of("costQty");
    const qtyDelta = qty ? qty.cached - qty.fromMovements : 0;
    const costDelta = cost ? cost.cached - cost.fromMovements : 0;
    // A costed correction counts its quantity in costQty; one without cost does not.
    const costQtyGap = costQty ? costQty.cached - costQty.fromMovements : 0;
    const costed = cost !== undefined || costQtyGap !== 0;
    // costQty can only follow qtyDelta here: when they disagree, the costQty gap is moved by the
    // costed half of a pair of movements and the rest by an uncosted one.
    const parts: Array<{ qty: number; cost?: number }> = costed
      ? [
          { qty: costQtyGap, cost: costDelta },
          ...(qtyDelta - costQtyGap !== 0
            ? [{ qty: qtyDelta - costQtyGap }]
            : []),
        ]
      : [{ qty: qtyDelta }];
    const productId = list[0].productId;
    batchQtyByProduct.set(
      productId,
      (batchQtyByProduct.get(productId) ?? 0) + qtyDelta,
    );
    parts.forEach((part, k) => {
      rows.push({
        _id: `verify:${batchId}:${now}:${k}`,
        productId,
        type: "correction",
        qtyDelta: part.qty,
        batchId,
        ...(part.cost !== undefined ? { costDelta: part.cost } : {}),
        reason: "verify-stock",
        note: "verify-stock",
        refType: "verify_stock",
        refId: null,
      });
    });
  }
  // A batch's movement moves its product's stock too: each product's own (batch-less) correction
  // is what it is off by, less what its batches' corrections already move.
  const productGap = new Map<string, number>();
  for (const m of mismatches)
    if (m.kind === "product") productGap.set(m.id, m.cached - m.fromMovements);
  for (const productId of new Set([
    ...productGap.keys(),
    ...batchQtyByProduct.keys(),
  ])) {
    const qtyDelta =
      (productGap.get(productId) ?? 0) -
      (batchQtyByProduct.get(productId) ?? 0);
    if (qtyDelta === 0) continue;
    rows.push({
      _id: `verify:${productId}:${now}`,
      productId,
      type: "correction",
      qtyDelta,
      batchId: null,
      reason: "verify-stock",
      note: "verify-stock",
      refType: "verify_stock",
      refId: null,
    });
  }
  if (rows.length === 0) return 0;

  const session = db.client.startSession();
  try {
    await session.withTransaction(async () => {
      let seq = await allocSeq(db, session, storeId, rows.length);
      const docs = rows.map((r) => ({
        ...r,
        storeId,
        createdAt: now,
        updatedAt: now,
        createdBy: null,
        deviceId: "verify-stock",
        version: 1,
        deletedAt: null,
        syncSeq: seq++,
      }));
      await db
        .collection<Record<string, unknown>>("stockMovements")
        .insertMany(docs as never, { session });
      await writeAudit(
        {
          db,
          session,
          storeId,
          actorUserId: null,
          deviceId: "verify-stock",
          opId: `verify:${now}`,
          opCreatedAt: now,
        } as never,
        {
          action: "stock.verifyFix",
          entity: "store",
          entityId: storeId,
          newValue: { corrections: rows.length },
        },
      );
    });
  } finally {
    await session.endSession();
  }
  return rows.length;
}
