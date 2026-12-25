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
 * A line may say its own `asOfSyncSeq`: its figure was read again when that shelf was counted, so
 * what was sold before then is in the figure, and what is sold after it keeps its effect.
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

/**
 * Why this device cannot save a count now (CONFLICT:COUNT_OFFLINE / COUNT_OUTBOX /
 * COUNT_STALE_PULL), or nothing. (The browser's own "no network" is all that is known here of the
 * connection; the fresh download says the rest.)
 */
async function checkReady(db: StoreDB, nowMs: number) {
  const block = countBlock({
    online: typeof navigator === "undefined" || navigator.onLine !== false,
    pendingOps: await unconfirmedOps(db),
    lastPullAt: (await getMeta(db, "lastPullAt")) ?? 0,
    nowMs,
  });
  if (block === "offline") throw new ConflictError("COUNT_OFFLINE");
  if (block === "outbox") throw new ConflictError("COUNT_OUTBOX");
  if (block === "stalePull") throw new ConflictError("COUNT_STALE_PULL");
}

/**
 * What a batch (or a product's pool, `batchId` null) held at `asOfSyncSeq` on this device: what it
 * holds now less every movement on it that reached the server after that. (A movement here without a
 * syncSeq reached it after this device's last download, so after `asOfSyncSeq` too: a count needs
 * an empty outbox.)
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
    return expectedAsOf(batch.qty, moves.map(placed), asOfSyncSeq);
  }
  const own = await db.batches.where("productId").equals(product.id).toArray();
  const moves = (
    await db.stockMovements.where("productId").equals(product.id).toArray()
  ).filter((m) => !m.batchId);
  return expectedAsOf(poolQty(product, own), moves.map(placed), asOfSyncSeq);
}

const placed = (m: { qtyDelta: number; syncSeq?: number }) => ({
  qtyDelta: m.qtyDelta,
  syncSeq: m.syncSeq ?? Number.MAX_SAFE_INTEGER,
});

export async function stockCount(
  db: StoreDB,
  ctx: LocalContext,
  input: CommandInput<"stock.count">,
  now: string,
): Promise<CommandPayload<"stock.count">> {
  if (
    (await db.stockMovements.where("id").startsWith(`${input.id}:m`).count()) >
    0
  )
    throw new AlreadyExistsError("count");
  await checkReady(db, Date.parse(now));
  const today = await shopToday(db);

  // A product deleted while the shelf was being counted is left out (as the server does): one of
  // them must not cost the whole count.
  const products = new Map<string, Product>();
  for (const productId of new Set(input.lines.map((l) => l.productId))) {
    const product = await db.products.get(productId);
    if (product && !product.deletedAt) products.set(productId, product);
  }
  const wanted = input.lines.filter((l) => products.has(l.productId));
  if (wanted.length === 0) throw new NotFoundError("product");

  // Each line against what this device's records said when its figure was read (the server works it
  // out from its own records too). A batch found on the shelf is made, expected 0. A batch merged
  // since is still the batch that was counted; only its difference goes where its stock is now.
  const lines = [];
  const targetOf = new Map<number, string>();
  const mergedInto: Record<string, string> = {};
  for (const [index, line] of wanted.entries()) {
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
        batch = (await db.batches.get(line.batchId)) ?? null;
        if (batch?.productId !== product.id) throw new NotFoundError("batch");
      }
      const target = await holderOf(db, batch as Batch);
      targetOf.set(index, target);
      if (target !== batch?.id) mergedInto[line.batchId] = target;
    }
    // A "new" batch this device already knows (made since the screen was opened) is counted as
    // the batch it is.
    const known =
      !!line.newBatch &&
      !!batch &&
      (await db.stockMovements.where("batchId").equals(batch.id).count()) > 0;
    const { newBatch, ...rest } = line;
    const expected =
      newBatch && !known
        ? 0
        : await expectedOnDevice(
            db,
            product,
            batch,
            line.asOfSyncSeq ?? input.asOfSyncSeq,
          );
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
  // Each batch's cost as this count moves it (two counted batches may be one by now).
  const holds = new Map<string, Pick<Batch, "costTotal" | "costQty">>();
  for (const d of deltas) {
    const product = products.get(d.productId) as Product;
    const batchId = targetOf.get(d.index) ?? null;
    // Found stock comes in at the purchase price, missing stock leaves at the batch's average.
    let costDelta: number | undefined;
    if (batchId) {
      const held =
        holds.get(batchId) ?? ((await db.batches.get(batchId)) as Batch);
      costDelta = costMove(held, product.purchasePrice, d.delta);
      if (costDelta !== undefined) {
        costs[d.index] = costDelta;
        holds.set(batchId, {
          costTotal: held.costTotal + costDelta,
          costQty: held.costQty + d.delta,
        });
      }
    }
    specs.push({
      id: countMovementId(input.id, d.index),
      productId: d.productId,
      type: "correction",
      qtyDelta: d.delta,
      note: input.note,
      refType: COUNT_REASON,
      refId: input.id,
      batchId,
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
    ...(Object.keys(mergedInto).length > 0 ? { mergedInto } : {}),
  };
}

/** The batch that holds this one's stock now: itself, unless it was merged into another. */
async function holderOf(db: StoreDB, batch: Batch): Promise<string> {
  if (batch.status !== "merged") return batch.id;
  const own = new Map(
    (await db.batches.where("productId").equals(batch.productId).toArray()).map(
      (b) => [b.id, b],
    ),
  );
  const id = resolveBatchId(batch.id, own);
  if (!own.has(id)) throw new NotFoundError("batch");
  return id;
}
