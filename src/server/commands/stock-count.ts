import type { CommandPayload } from "@/commands/definitions";
import {
  batchIdentity,
  costAtPrice,
  costFromBatch,
  poolQty,
  quarantineKey,
  resolveBatchId,
} from "@/lib/batches";
import { mrpOf } from "@/lib/packs";
import {
  COUNT_PULL_MAX_AGE_MS,
  COUNT_REASON,
  countDeltas,
  countMovementId,
  expectedAsOf,
  RECOUNT_WINDOW_MS,
  recountedKeys,
} from "@/lib/stock-count";
import type { WireChange } from "@/schemas/sync";
import { writeAudit } from "../audit";
import { allocSeqWithStore } from "../sync/txn";
import {
  BatchWriter,
  batchesOfProducts,
  insertMovements,
  loadBatchesWithTargets,
  movementDoc,
  productMrp,
  purchasePriceOf,
  type StoredBatch,
  storeDay,
  writeProducts,
} from "./batches";
import type { StoredDoc } from "./master-data";
import type { StoredMovement } from "./products";
import type { ApplyResult, ServerCtx } from "./types";

/**
 * The full batch-wise stock count on the server (`stock.count`, plan §9.5, §13.5; §12 row 63).
 *
 * A count says what is on the shelf against what the records said at `asOfSyncSeq`. The server works
 * that figure out itself (what the batch holds now, less every movement on it since) and writes only
 * the difference, so a sale another device pushed while the shelf was being counted keeps its own
 * effect. (A line whose figure was read later than the sheet says its own `asOfSyncSeq`.) Stock found
 * comes in at the product's purchase price, missing stock leaves at the batch's
 * average cost; a batch found that the records did not know is created.
 *
 * Every count is kept whole in `stockCounts` (server only, not sent to devices: a count's lines can
 * be a thousand, and nobody needs them on a phone). It is what makes a retry change nothing, what
 * says a batch was already counted within 24 hours, and where the owner reviews what was flagged.
 */

export const STOCK_COUNTS = "stockCounts";

/**
 * What a reviewer should look at. Never a refusal of a phone's count (plan N10):
 *   - recounted: a batch in it was counted by another count within 24 hours;
 *   - movedDuring: stock of a counted batch moved after `asOfSyncSeq` (sales during the count);
 *   - expectedMismatch: the device's expected figure was not what the records said (the server's
 *     was used);
 *   - late: it reached the server over 2 minutes after it was saved (a count needs the connection);
 *   - deletedProduct: a product in it was deleted meanwhile, its lines were left out.
 */
export type CountFlag =
  | "recounted"
  | "movedDuring"
  | "expectedMismatch"
  | "late"
  | "deletedProduct";

export interface StoredCount {
  _id: string;
  storeId: string;
  scope: string;
  note: string;
  asOfSyncSeq: number;
  lines: Array<{
    productId: string;
    productName: string;
    batchId: string | null;
    expected: number;
    counted: number;
    delta: number;
  }>;
  flags: CountFlag[];
  /** The batches (or `pool:${productId}`) counted before within 24 hours. */
  recounted: string[];
  /** The batches (or `pool:${productId}`) that moved during the count. */
  movedDuring: string[];
  createdAt: string;
  createdBy: string;
  deviceId: string;
}

const refused = (error: string): ApplyResult => ({ status: "rejected", error });
const keyOf = (l: { productId: string; batchId: string | null }) =>
  l.batchId ?? `pool:${l.productId}`;

export async function stockCount(
  ctx: ServerCtx,
  p: CommandPayload<"stock.count">,
): Promise<ApplyResult> {
  const counts = ctx.db.collection<StoredCount>(STOCK_COUNTS);
  const existing = await counts.findOne(
    { _id: p.id },
    { session: ctx.session },
  );
  if (existing) return alreadyCounted(ctx, existing);

  // A device cannot have seen what has not happened: a cursor past the shop's own (a restored
  // backup, a made-up one) says nothing about these records.
  const store = await ctx.db
    .collection<{ _id: string; syncSeq?: number }>("stores")
    .findOne(
      { _id: ctx.storeId },
      { session: ctx.session, projection: { syncSeq: 1 } },
    );
  /** What a line's figure is as of: its own reading, or the sheet's. */
  const asOf = (l: { asOfSyncSeq?: number }) => l.asOfSyncSeq ?? p.asOfSyncSeq;
  const positions = p.lines.map(asOf);
  if (Math.max(...positions) > Number(store?.syncSeq ?? 0))
    return refused("COUNT_STALE_PULL");

  const ids = [...new Set(p.lines.map((l) => l.productId))];
  const found = await ctx.db
    .collection<StoredDoc>("products")
    .find({ _id: { $in: ids }, storeId: ctx.storeId }, { session: ctx.session })
    .toArray();
  if (found.length !== ids.length) return refused("NOT_FOUND");
  const products = new Map(
    found.filter((d) => d.deletedAt == null).map((d) => [d._id, d]),
  );
  if (ctx.prepared && products.size !== ids.length) return refused("DELETED");

  const known = await loadBatchesWithTargets(
    ctx,
    p.lines.flatMap((l) => (l.batchId ? [l.batchId] : [])),
  );
  // A product counted in its pool (no batch): what is not in any of its batches.
  const pooled = p.lines
    .filter((l) => l.batchId === null && products.has(l.productId))
    .map((l) => l.productId);
  const batchesByProduct = new Map<string, StoredBatch[]>();
  for (const b of await batchesOfProducts(ctx, pooled)) {
    const list = batchesByProduct.get(b.productId) ?? [];
    list.push(b);
    batchesByProduct.set(b.productId, list);
  }

  // Everything that moved these products since the device's (oldest) figures, by batch (or pool).
  const since = new Map<string, StoredMovement[]>();
  for (const m of await ctx.db
    .collection<StoredMovement>("stockMovements")
    .find(
      {
        storeId: ctx.storeId,
        syncSeq: { $gt: Math.min(...positions) },
        productId: { $in: ids },
      },
      { session: ctx.session },
    )
    .toArray()) {
    const key = keyOf({ productId: m.productId, batchId: m.batchId ?? null });
    const list = since.get(key) ?? [];
    list.push(m);
    since.set(key, list);
  }

  /** What moved a line's batch (or pool) after its own figure was read. */
  const movedSince = (l: (typeof p.lines)[number]) =>
    (since.get(keyOf(l)) ?? []).filter((m) => m.syncSeq > asOf(l));

  // Where each line's stock is now, and what the records said it held then. Checked before anything
  // is written.
  const writer = new BatchWriter(ctx, known);
  const today = p.lines.some((l) => l.newBatch) ? await storeDay(ctx) : "";
  const targets: Array<string | null> = [];
  const expected: number[] = [];
  for (const [index, l] of p.lines.entries()) {
    targets[index] = null;
    expected[index] = l.expected;
    const product = products.get(l.productId);
    if (!product) continue;
    const moved = movedSince(l);
    if (l.batchId === null) {
      const inPool = poolQty(
        { id: product._id, stock: Number(product.stock ?? 0) },
        batchesByProduct.get(product._id) ?? [],
      );
      expected[index] = expectedAsOf(inPool, moved, asOf(l));
      continue;
    }
    const batch = known.get(l.batchId);
    if (batch) {
      if (batch.productId !== l.productId) return refused("INVALID_BATCH");
      expected[index] = expectedAsOf(batch.qty, moved, asOf(l));
      // (Merged since: its stock is in the batch it was merged into, and so is the difference.)
      targets[index] = resolveBatchId(batch._id, known);
      if (!known.has(targets[index] as string)) return refused("INVALID_BATCH");
      continue;
    }
    const nb = l.newBatch;
    if (!nb) return refused("INVALID_BATCH");
    const anchor =
      mrpOf({ mrp: nb.mrp, mrpPer: nb.mrpPer }) ?? productMrp(product);
    const result = writer.upsert({
      productId: l.productId,
      key: nb.quarantineOf
        ? quarantineKey(nb.quarantineOf)
        : batchIdentity({ batchNo: nb.batchNo, expiry: nb.expiry }),
      batchNo: nb.batchNo,
      expiry: nb.expiry,
      mfgDate: nb.mfgDate,
      mrp: anchor?.mrp,
      mrpPer: anchor?.mrpPer,
      boxBase: nb.boxBase,
      receivedAt: today,
      status: nb.quarantineOf ? "quarantined" : (nb.status ?? "active"),
      quarantineOf: nb.quarantineOf ?? null,
    });
    if (result.id !== l.batchId) return refused("INVALID_BATCH");
    targets[index] = result.id;
    expected[index] = 0;
  }

  // Online nothing is lost by asking again: the person counted against figures that were not the
  // shop's (something changed while the list was loading), so they see the right ones first.
  const mismatched = p.lines.some(
    (l, i) => products.has(l.productId) && expected[i] !== l.expected,
  );
  if (ctx.prepared && mismatched) return refused("COUNT_STALE_PULL");

  const counted = p.lines
    .map((line, index) => ({ line, index }))
    .filter(({ line }) => products.has(line.productId));
  const changes = countDeltas(
    counted.map(({ line }) => line),
    (_line, i) => expected[counted[i].index],
  ).map((d) => ({ ...d, index: counted[d.index].index }));
  const deltaOf = new Map(changes.map((d) => [d.index, d.delta]));

  const deltas = new Map<string, number>();
  const rows: Array<Omit<Parameters<typeof movementDoc>[1], "syncSeq">> = [];
  for (const d of changes) {
    const product = products.get(d.productId) as StoredDoc;
    const batchId = targets[d.index];
    const price = purchasePriceOf(product);
    let costDelta: number | undefined;
    if (batchId) {
      if (d.delta > 0) costDelta = costAtPrice(price, d.delta);
      else {
        const out = costFromBatch(
          writer.get(batchId) as StoredBatch,
          price,
          -d.delta,
        );
        costDelta = out === undefined ? undefined : -out;
      }
      writer.move(batchId, d.delta, costDelta);
    }
    rows.push({
      id: countMovementId(p.id, d.index),
      productId: d.productId,
      type: "correction",
      qtyDelta: d.delta,
      note: p.note,
      refType: COUNT_REASON,
      refId: p.id,
      batchId,
      costDelta,
      reason: COUNT_REASON,
    });
    deltas.set(d.productId, (deltas.get(d.productId) ?? 0) + d.delta);
  }
  // Stock that only moved between a product's batches leaves the product as it was.
  for (const [id, delta] of deltas) if (delta === 0) deltas.delete(id);
  // A counted product's stock is known now (a quick-added medicine's first count).
  const sets = new Map<string, Record<string, unknown>>();
  for (const { line } of counted)
    if (products.get(line.productId)?.stockStatus === "uncounted")
      sets.set(line.productId, { stockStatus: "tracked" });

  const count: StoredCount = {
    _id: p.id,
    storeId: ctx.storeId,
    scope: p.scope,
    note: p.note,
    asOfSyncSeq: p.asOfSyncSeq,
    lines: counted.map(({ line, index }) => ({
      productId: line.productId,
      productName: String(products.get(line.productId)?.name ?? ""),
      batchId: targets[index],
      expected: expected[index],
      counted: line.counted,
      delta: deltaOf.get(index) ?? 0,
    })),
    flags: [],
    recounted: [],
    movedDuring: counted
      .filter(({ line }) => movedSince(line).length > 0)
      .map(({ line }) => keyOf(line)),
    createdAt: ctx.opCreatedAt,
    createdBy: ctx.actorUserId,
    deviceId: ctx.deviceId,
  };
  count.recounted = recountedKeys(
    count.lines,
    await recentlyCounted(ctx, Date.parse(ctx.opCreatedAt)),
    Date.parse(ctx.opCreatedAt),
    p.id,
  );
  if (count.recounted.length > 0) count.flags.push("recounted");
  if (count.movedDuring.length > 0) count.flags.push("movedDuring");
  if (mismatched) count.flags.push("expectedMismatch");
  if (Date.now() - Date.parse(ctx.opCreatedAt) > COUNT_PULL_MAX_AGE_MS)
    count.flags.push("late");
  if (counted.length < p.lines.length) count.flags.push("deletedProduct");
  await counts.insertOne(count, { session: ctx.session });

  const docs: WireChange[] = [];
  const size =
    rows.length +
    writer.size +
    new Set([...deltas.keys(), ...sets.keys()]).size;
  if (size > 0) {
    let { seq } = await allocSeqWithStore(
      ctx.db,
      ctx.session,
      ctx.storeId,
      size,
      writer.flags,
    );
    const next = () => seq++;
    docs.push(
      ...(await insertMovements(
        ctx,
        rows.map((r) => movementDoc(ctx, { ...r, syncSeq: next() })),
      )),
    );
    docs.push(...(await writer.write(next)));
    docs.push(...(await writeProducts(ctx, products, deltas, sets, next)));
  }
  await writeAudit(ctx, {
    action: "stock.count",
    entity: "stockCount",
    entityId: p.id,
    newValue: {
      scope: p.scope,
      lines: count.lines.length,
      changed: changes.length,
      flags: count.flags,
    },
  });
  return { status: "applied", docs };
}

/** A retry of a count that was saved: the movements it wrote (nothing is written again). */
async function alreadyCounted(
  ctx: ServerCtx,
  count: StoredCount,
): Promise<ApplyResult> {
  if (count.storeId !== ctx.storeId) return refused("ID_COLLISION");
  const made = await ctx.db
    .collection<StoredMovement>("stockMovements")
    .find(
      { storeId: ctx.storeId, refType: COUNT_REASON, refId: count._id },
      { session: ctx.session },
    )
    .toArray();
  return {
    status: "applied",
    docs: made.map(({ _id, ...m }) => ({
      collection: "stockMovements" as const,
      doc: { ...m, id: _id } as never,
    })),
  };
}

/** Every batch (or pool) this shop counted in the 24 hours before `atMs`. */
async function recentlyCounted(ctx: ServerCtx, atMs: number) {
  const earlier = await ctx.db
    .collection<StoredCount>(STOCK_COUNTS)
    .find(
      {
        storeId: ctx.storeId,
        createdAt: { $gte: new Date(atMs - RECOUNT_WINDOW_MS).toISOString() },
      },
      {
        session: ctx.session,
        projection: { createdAt: 1, "lines.productId": 1, "lines.batchId": 1 },
      },
    )
    .toArray();
  return earlier.flatMap((c) =>
    c.lines.map((l) => ({
      productId: l.productId,
      batchId: l.batchId,
      createdAt: c.createdAt,
      refId: c._id,
    })),
  );
}
