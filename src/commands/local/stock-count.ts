import type { StoreDB } from "@/db/local/db";
import { getMeta } from "@/db/local/meta";
import { shopToday } from "@/db/local/queries/batches";
import type { Batch, Product } from "@/db/local/types";
import { poolQty, resolveBatchId } from "@/lib/batches";
import {
  COUNT_REASON,
  countBlock,
  countDeltas,
  countMovementId,
  expectedAsOf,
} from "@/lib/stock-count";
import type { CommandInput, CommandPayload } from "../definitions";
import { AlreadyExistsError, ConflictError, NotFoundError } from "../errors";
import {
  addMovements,
  checkBatchId,
  costMove,
  ensureBatch,
  type MovementSpec,
  moveProductStock,
} from "./batches";
import type { LocalContext } from "./registry";

/**
 * The full batch-wise stock count on the device (`stock.count`, plan §9.5, Phase 4; §12 row 63). A
 * count is taken against what the shop's records said at `asOfSyncSeq` (this device's cursor right
 * after a fresh pull) and writes only the difference, `${id}:m${i}` (type "correction", reason and
 * refType "count"), so a sale another device pushes meanwhile keeps its effect too.
 *
 * It needs the server: nothing of this device's still waiting to go and a download less than 2
 * minutes old (the screen also needs the connection; src/lib/stock-count.ts countBlock). A batch
 * found on the shelf that the records do not know is created; a missing one is counted as 0.
 */

/** The outbox operations that still count as "not yet on the server" (their effects are shown). */
export async function unconfirmedOps(db: StoreDB): Promise<number> {
  return db.outbox
    .where("status")
    .anyOf("pending", "syncing", "conflict")
    .count();
}

/** Why this device cannot save a count now (CONFLICT:COUNT_OUTBOX / COUNT_STALE_PULL), or nothing. */
async function checkReady(db: StoreDB, nowMs: number) {
  const block = countBlock({
    online: true,
    pendingOps: await unconfirmedOps(db),
    lastPullAt: (await getMeta(db, "lastPullAt")) ?? 0,
    nowMs,
  });
  if (block === "outbox") throw new ConflictError("COUNT_OUTBOX");
  if (block === "stalePull") throw new ConflictError("COUNT_STALE_PULL");
}

/**
 * What a batch (or a product's pool, `batchId` null) held at `asOfSyncSeq` on this device: what it
 * holds now less every movement on it that reached the server after that.
 */
export async function expectedOnDevice(
  db: StoreDB,
  product: Pick<Product, "id" | "stock">,
  batch: Pick<Batch, "id" | "qty"> | null,
  asOfSyncSeq: number,
): Promise<number> {
  if (batch) {
    const moves = await db.stockMovements
      .where("batchId")
      .equals(batch.id)
      .toArray();
    return expectedAsOf(batch.qty, moves, asOfSyncSeq);
  }
  const own = await db.batches.where("productId").equals(product.id).toArray();
  const moves = (
    await db.stockMovements.where("productId").equals(product.id).toArray()
  ).filter((m) => !m.batchId);
  return expectedAsOf(poolQty(product, own), moves, asOfSyncSeq);
}

export async function stockCount(
  db: StoreDB,
  ctx: LocalContext,
  input: CommandInput<"stock.count">,
  now: string,
): Promise<CommandPayload<"stock.count">> {
  if ((await db.stockMovements.where("id").startsWith(`${input.id}:m`).count()) > 0)
    throw new AlreadyExistsError("count");
  await checkReady(db, Date.parse(now));
  const today = await shopToday(db);

  const products = new Map<string, Product>();
  for (const productId of new Set(input.lines.map((l) => l.productId))) {
    const product = await db.products.get(productId);
    if (!product || product.deletedAt) throw new NotFoundError("product");
    products.set(productId, product);
  }

  // Each line against what this device's records said at `asOfSyncSeq` (the figure the server
  // works out from its own records too). A batch found on the shelf is made, expected 0.
  const lines = [];
  const batchOf = new Map<number, Batch | null>();
  for (const [index, line] of input.lines.entries()) {
    const product = products.get(line.productId) as Product;
    let batch: Batch | null = null;
    if (line.batchId !== null) {
      if (line.newBatch) {
        checkBatchId(ctx.storeId, product.id, line.newBatch);
        const existing = await db.batches.get(line.newBatch.batchId);
        batch =
          existing ??
          (await ensureBatch(
            db,
            ctx,
            product.id,
            {
              batchId: line.newBatch.batchId,
              batchNo: line.newBatch.batchNo,
              expiry: line.newBatch.expiry,
              mfgDate: line.newBatch.mfgDate,
              mrp: line.newBatch.mrp,
              mrpPer: line.newBatch.mrpPer,
              boxBase: line.newBatch.boxBase,
              receivedAt: today,
            },
            now,
          ));
        if (batch.productId !== product.id)
          throw new ConflictError("invalidBatch");
      } else {
        const own = new Map(
          (await db.batches.where("productId").equals(product.id).toArray()).map(
            (b) => [b.id, b],
          ),
        );
        batch = own.get(resolveBatchId(line.batchId, own)) ?? null;
        if (!batch) throw new NotFoundError("batch");
      }
    }
    batchOf.set(index, batch);
    // A "new" batch this device already knows (made since the screen was opened) is counted as
    // the batch it is.
    const known =
      !!line.newBatch && !!batch && (await db.stockMovements
        .where("batchId")
        .equals(batch.id)
        .count()) > 0;
    const { newBatch, ...rest } = line;
    const expected =
      newBatch && !known
        ? 0
        : await expectedOnDevice(db, product, batch, input.asOfSyncSeq);
    lines.push({
      ...rest,
      ...(newBatch && !known ? { newBatch } : {}),
      batchId: batch?.id ?? null,
      expected,
    });
  }

  const deltas = countDeltas(lines);
  const costs: number[] = lines.map(() => 0);
  const specs: MovementSpec[] = [];
  for (const d of deltas) {
    const product = products.get(d.productId) as Product;
    const batch = batchOf.get(d.index) ?? null;
    // Found stock comes in at the purchase price, missing stock leaves at the batch's average.
    const costDelta = batch
      ? costMove(batch, product.purchasePrice, d.delta)
      : undefined;
    if (costDelta !== undefined) costs[d.index] = costDelta;
    specs.push({
      id: countMovementId(input.id, d.index),
      productId: d.productId,
      type: "correction",
      qtyDelta: d.delta,
      note: input.note,
      refType: COUNT_REASON,
      refId: input.id,
      batchId: batch?.id ?? null,
      costDelta,
      reason: COUNT_REASON,
    });
  }
  await addMovements(db, ctx, specs, now);

  const byProduct = new Map<string, number>();
  for (const d of deltas)
    byProduct.set(d.productId, (byProduct.get(d.productId) ?? 0) + d.delta);
  for (const product of products.values()) {
    const delta = byProduct.get(product.id) ?? 0;
    // A counted product's stock is known now (a quick-added medicine's first count).
    const counted =
      product.stockStatus === "uncounted"
        ? { stockStatus: "tracked" as const }
        : {};
    if (delta !== 0 || product.stockStatus === "uncounted")
      await moveProductStock(db, product.id, delta, now, counted);
  }
  return {
    ...input,
    lines,
    ...(costs.some((c) => c !== 0) ? { costs } : {}),
  };
}
