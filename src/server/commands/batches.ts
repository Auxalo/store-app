import type { AnyBulkWriteOperation } from "mongodb";
import { can } from "@/auth/permissions";
import type { CommandPayload } from "@/commands/definitions";
import { mrpRaiseVerdict } from "@/lib/batch-checks";
import {
  type BatchStatus,
  batchIdentity,
  batchIdFor,
  batchKey,
  comparePerBase,
  costAtPrice,
  costFromBatch,
  extendsExpiry,
  quarantineKey,
} from "@/lib/batches";
import { type BatchClearance, clearanceProblem } from "@/lib/clearance";
import { todayYmd } from "@/lib/expiry";
import { mrpOf, stockQty } from "@/lib/packs";
import { lineTotal } from "@/lib/qty";
import type { WireChange } from "@/schemas/sync";
import { writeAudit } from "../audit";
import { storeTimeZone } from "../data/service";
import { allocSeq, type StoreFlag } from "../sync/txn";
import {
  type MasterConfig,
  masterUpdate,
  type StoredDoc,
  toWire,
} from "./master-data";
import type { StoredMovement } from "./products";
import type { ApplyResult, ServerCtx } from "./types";

/**
 * Batches (lots) on the server: the record, the one-round-trip writer every handler uses, and the
 * batch commands themselves (`stock.opening`, `batch.update`, `batch.transfer`, `batch.merge`).
 *
 * A batch's `qty`, `costTotal` and `costQty` are caches of its movements (plan N8): they only ever
 * move by `$inc`, together with a movement that names the batch, so two devices touching the same
 * batch offline add up, and scripts/verify-stock.mjs can rebuild them. A batch id is worked out from
 * the shop, the product and the batch's identity (src/lib/batches.ts batchIdFor); the server works
 * it out again from `ctx.storeId`, so a device can never reach another shop's batch.
 */

export interface StoredBatch extends StoredDoc {
  productId: string;
  batchNo: string;
  batchKey: string;
  expiry: string;
  mfgDate?: string | null;
  mrp?: number | null;
  mrpPer?: number | null;
  mrpMax?: number;
  previousMrp?: number | null;
  previousMrpPer?: number | null;
  mrpChangedAt?: string | null;
  boxBase?: number | null;
  qty: number;
  costTotal: number;
  costQty: number;
  supplierId?: string | null;
  firstPurchaseId?: string | null;
  receivedAt: string;
  status: BatchStatus;
  mergedInto?: string | null;
  quarantineOf?: string | null;
  stub?: boolean;
  note?: string;
  /** A manager's time-limited discount on near-expiry stock (plan §8.4, `batch.update`). */
  clearance?: BatchClearance | null;
  /** The clearance before the last change and when it changed (server clock): see clearanceAtSale. */
  previousClearance?: BatchClearance | null;
  clearanceChangedAt?: string | null;
  /** When it was last set aside (quarantined or recalled by `batch.update`): the inspection list. */
  quarantinedAt?: string | null;
}

const wire = (
  collection: WireChange["collection"],
  doc: unknown,
): WireChange => ({ collection, doc: toWire(doc as StoredDoc) });
const later = (a: string, b: string) => (a > b ? a : b);

/** The batches of this shop with these ids (one query; what `prepare` already read is reused). */
export async function loadBatches(
  ctx: ServerCtx,
  ids: Iterable<string>,
): Promise<Map<string, StoredBatch>> {
  const wanted = [...new Set(ids)];
  const found = new Map<string, StoredBatch>();
  const prepared = ctx.scratch?.get("batches") as
    | Map<string, StoredBatch>
    | undefined;
  const missing: string[] = [];
  for (const id of wanted) {
    const hit = prepared?.get(id);
    if (hit) found.set(id, hit);
    else missing.push(id);
  }
  if (missing.length > 0) {
    const docs = await ctx.db
      .collection<StoredBatch>("batches")
      .find(
        { _id: { $in: missing }, storeId: ctx.storeId },
        { session: ctx.session },
      )
      .toArray();
    for (const d of docs) found.set(d._id, d);
  }
  return found;
}

/**
 * The same, with the batches they were merged into (followed to the end of the chain, a query per
 * step, none when nothing was merged): stock that a batch had goes to `resolveBatchId` of it.
 */
export async function loadBatchesWithTargets(
  ctx: ServerCtx,
  ids: Iterable<string>,
): Promise<Map<string, StoredBatch>> {
  const known = await loadBatches(ctx, ids);
  for (let step = 0; step < 8; step++) {
    const targets = [...known.values()]
      .map((b) => b.mergedInto)
      .filter((id): id is string => !!id && !known.has(id));
    if (targets.length === 0) break;
    for (const [id, b] of await loadBatches(ctx, targets)) known.set(id, b);
  }
  return known;
}

/** Every batch of these products in this shop (one query on the {storeId, productId} index). */
export async function batchesOfProducts(
  ctx: ServerCtx,
  productIds: Iterable<string>,
): Promise<StoredBatch[]> {
  const ids = [...new Set(productIds)];
  if (ids.length === 0) return [];
  return ctx.db
    .collection<StoredBatch>("batches")
    .find(
      { storeId: ctx.storeId, productId: { $in: ids } },
      { session: ctx.session },
    )
    .toArray();
}

/** Today in the shop (its time zone), as of when the operation was made. */
export async function storeDay(ctx: ServerCtx, atIso = ctx.opCreatedAt) {
  const timeZone = await storeTimeZone(ctx.db, ctx.storeId);
  const at = Date.parse(atIso);
  return todayYmd(timeZone, Number.isFinite(at) ? at : Date.now());
}

// (Shared with the device: src/lib/batches.ts.)
export { comparePerBase };

/** The highest MRP a batch has had, in its own `mrpPer`, after it is printed `next`. */
function nextMrpMax(
  before: Pick<StoredBatch, "mrp" | "mrpPer" | "mrpMax">,
  next: { mrp: number; mrpPer: number },
): number {
  const was = mrpOf(before);
  if (!was) return next.mrp;
  const maxBefore = Math.max(before.mrpMax ?? was.mrp, was.mrp);
  // The earlier maximum, restated for the new pack size (rounded up: never understated).
  const restated = Math.ceil((maxBefore * next.mrpPer) / was.mrpPer);
  return Math.max(restated, next.mrp);
}

/** What a handler wants a batch to become: created, filled in, changed, and its stock moved. */
interface Pending {
  insert?: StoredBatch;
  set: Record<string, unknown>;
  qty: number;
  costTotal: number;
  costQty: number;
}

/** What an operation says about a batch it receives stock into. */
export interface BatchMeta {
  productId: string;
  /** The identity (src/lib/batches.ts): batchIdentity, oldStockKey or quarantineKey. */
  key: string;
  batchNo: string;
  expiry: string;
  mfgDate?: string | null;
  mrp?: number | null;
  mrpPer?: number | null;
  boxBase?: number | null;
  supplierId?: string | null;
  firstPurchaseId?: string | null;
  receivedAt: string;
  status?: "active" | "quarantined";
  quarantineOf?: string | null;
  /** Made by a sale that named a batch the server had not heard of yet. */
  stub?: boolean;
}

export interface UpsertResult {
  id: string;
  /** What the server noticed: mrpMismatch (a higher MRP than the batch's, not written), expiryMismatch. */
  flags: string[];
  /** The id the device sent did not match the one worked out here. */
  redirected: boolean;
}

/**
 * Collects every batch change of one operation and writes them in ONE round trip (a bulkWrite of
 * inserts and `$inc` updates). The records sent back are worked out in memory from what was read
 * inside the same transaction (snapshot isolation: nobody else can change them under us), so there
 * is no read-back.
 */
export class BatchWriter {
  private readonly pending = new Map<string, Pending>();
  private readonly audits: Array<Parameters<typeof writeAudit>[1]> = [];

  constructor(
    private readonly ctx: ServerCtx,
    /** The batches read so far (by id). */
    readonly known: Map<string, StoredBatch>,
  ) {}

  private entry(id: string): Pending {
    let p = this.pending.get(id);
    if (!p) {
      p = { set: {}, qty: 0, costTotal: 0, costQty: 0 };
      this.pending.set(id, p);
    }
    return p;
  }

  /** The batch as it stands (stored, or about to be created by this operation). */
  get(id: string): StoredBatch | undefined {
    return this.known.get(id) ?? this.pending.get(id)?.insert;
  }

  /** Whether this operation creates any batch (the shop's first one sets `usesBatches`). */
  get flags(): StoreFlag[] {
    for (const p of this.pending.values()) if (p.insert) return ["usesBatches"];
    return [];
  }

  /** How many records `write` writes (one sequence number each). */
  get size(): number {
    return this.pending.size;
  }

  /**
   * Moves stock in or out of a batch: `qty` milli base units and, when the movement carries one, its
   * `cost` (poisha). `costQty` moves with every costed movement, in and out (plan N8).
   */
  move(id: string, qty: number, cost?: number) {
    const p = this.entry(id);
    p.qty += qty;
    if (cost !== undefined) {
      p.costTotal += cost;
      p.costQty += qty;
    }
  }

  /** Sets fields of a batch (with the movement of this operation, in the same write). */
  set(id: string, fields: Record<string, unknown>) {
    Object.assign(this.entry(id).set, fields);
  }

  audit(entry: Parameters<typeof writeAudit>[1]) {
    this.audits.push(entry);
  }

  /**
   * The batch stock comes into: worked out again from this shop (a mismatching id from the device
   * is redirected to the right one), created when it is new, filled in when it is a stub. An MRP
   * lower than the batch's is applied (audited); a higher one is not written but flagged, and so is
   * a different expiry day.
   */
  upsert(meta: BatchMeta, claimedId?: string | null): UpsertResult {
    const id = batchIdFor(this.ctx.storeId, meta.productId, meta.key);
    const redirected = !!claimedId && claimedId !== id;
    const flags: string[] = [];
    const existing = this.get(id);
    const anchor = mrpOf({ mrp: meta.mrp, mrpPer: meta.mrpPer });
    if (!existing) {
      const now = this.ctx.opCreatedAt;
      const doc: StoredBatch = {
        _id: id,
        storeId: this.ctx.storeId,
        productId: meta.productId,
        batchNo: meta.batchNo,
        batchKey: batchKey(meta.batchNo),
        expiry: meta.expiry,
        mfgDate: meta.mfgDate ?? null,
        ...(anchor
          ? { mrp: anchor.mrp, mrpPer: anchor.mrpPer, mrpMax: anchor.mrp }
          : {}),
        ...(meta.boxBase ? { boxBase: meta.boxBase } : {}),
        qty: 0,
        costTotal: 0,
        costQty: 0,
        supplierId: meta.supplierId ?? null,
        firstPurchaseId: meta.firstPurchaseId ?? null,
        receivedAt: meta.receivedAt,
        status: meta.status ?? "active",
        ...(meta.quarantineOf ? { quarantineOf: meta.quarantineOf } : {}),
        ...(meta.stub ? { stub: true } : {}),
        version: 0,
        fieldVersions: {},
        createdAt: now,
        updatedAt: now,
        createdBy: this.ctx.actorUserId,
        deviceId: this.ctx.deviceId,
        deletedAt: null,
        syncSeq: 0,
      };
      this.entry(id).insert = doc;
      return { id, flags, redirected };
    }
    if (meta.stub) return { id, flags, redirected };
    if (existing.stub) {
      // A sale got here first and only knew what its allocation said: the invoice fills it in.
      this.set(id, {
        stub: false,
        batchNo: meta.batchNo,
        batchKey: batchKey(meta.batchNo),
        expiry: meta.expiry,
        mfgDate: meta.mfgDate ?? existing.mfgDate ?? null,
        ...(anchor
          ? {
              mrp: anchor.mrp,
              mrpPer: anchor.mrpPer,
              mrpMax: nextMrpMax(existing, anchor),
            }
          : {}),
        ...(meta.boxBase ? { boxBase: meta.boxBase } : {}),
        supplierId: meta.supplierId ?? existing.supplierId ?? null,
        firstPurchaseId:
          meta.firstPurchaseId ?? existing.firstPurchaseId ?? null,
        receivedAt: meta.receivedAt,
      });
      return { id, flags, redirected };
    }
    const was = mrpOf(existing);
    if (anchor && was) {
      const order = comparePerBase(anchor, was);
      if (order < 0) {
        this.set(id, {
          mrp: anchor.mrp,
          mrpPer: anchor.mrpPer,
          previousMrp: was.mrp,
          previousMrpPer: was.mrpPer,
          mrpChangedAt: new Date().toISOString(),
          mrpMax: nextMrpMax(existing, anchor),
        });
        this.audit({
          action: "batch.mrpLowered",
          entity: "batch",
          entityId: id,
          oldValue: was,
          newValue: anchor,
        });
      } else if (order > 0) flags.push("mrpMismatch");
    } else if (anchor && !was)
      this.set(id, {
        mrp: anchor.mrp,
        mrpPer: anchor.mrpPer,
        mrpMax: anchor.mrp,
      });
    if (existing.expiry !== meta.expiry) flags.push("expiryMismatch");
    return { id, flags, redirected };
  }

  /**
   * Writes everything, one sequence number per batch from `nextSeq`, and returns the records as
   * they now are. Call it before the products are written (batches get the lower numbers).
   */
  async write(nextSeq: () => number): Promise<WireChange[]> {
    if (this.pending.size === 0) {
      for (const a of this.audits) await writeAudit(this.ctx, a);
      return [];
    }
    const ops: AnyBulkWriteOperation<StoredBatch>[] = [];
    const after: StoredBatch[] = [];
    for (const [id, p] of this.pending) {
      const syncSeq = nextSeq();
      if (p.insert) {
        const doc: StoredBatch = {
          ...p.insert,
          ...p.set,
          qty: p.qty,
          costTotal: p.costTotal,
          costQty: p.costQty,
          version: 1,
          syncSeq,
        };
        doc.fieldVersions = Object.fromEntries(
          Object.keys(doc)
            .filter(
              (k) =>
                ![
                  "_id",
                  "storeId",
                  "fieldVersions",
                  "version",
                  "syncSeq",
                ].includes(k),
            )
            .map((k) => [k, 1]),
        );
        ops.push({ insertOne: { document: doc } });
        after.push(doc);
        continue;
      }
      const before = this.known.get(id) as StoredBatch;
      const version = before.version + 1;
      const fields = Object.keys(p.set);
      const moved = p.qty !== 0 || p.costTotal !== 0 || p.costQty !== 0;
      const $set: Record<string, unknown> = {
        ...p.set,
        syncSeq,
        updatedAt: later(this.ctx.opCreatedAt, before.updatedAt),
        ...Object.fromEntries(
          [...fields, ...(moved ? ["qty", "costTotal", "costQty"] : [])].map(
            (f) => [`fieldVersions.${f}`, version],
          ),
        ),
      };
      ops.push({
        updateOne: {
          filter: { _id: id, storeId: this.ctx.storeId },
          update: {
            $inc: {
              qty: p.qty,
              costTotal: p.costTotal,
              costQty: p.costQty,
              version: 1,
            },
            $set,
          },
        },
      });
      after.push({
        ...before,
        ...p.set,
        qty: before.qty + p.qty,
        costTotal: before.costTotal + p.costTotal,
        costQty: before.costQty + p.costQty,
        version,
        syncSeq,
        updatedAt: $set.updatedAt as string,
      });
    }
    await this.ctx.db
      .collection<StoredBatch>("batches")
      .bulkWrite(ops as never, { ordered: true, session: this.ctx.session });
    for (const doc of after) this.known.set(doc._id, doc);
    for (const a of this.audits) await writeAudit(this.ctx, a);
    return after.map((doc) => wire("batches", doc));
  }
}

/** A ledger line, optionally naming its batch, its cost and why. */
export function movementDoc(
  ctx: ServerCtx,
  m: {
    id: string;
    productId: string;
    type: string;
    qtyDelta: number;
    note: string;
    refType?: string | null;
    refId?: string | null;
    batchId?: string | null;
    costDelta?: number;
    reason?: string;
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
    refType: m.refType ?? null,
    refId: m.refId ?? null,
    // Kept only when they say something, so a grocery movement is stored exactly as before.
    ...(m.batchId ? { batchId: m.batchId } : {}),
    ...(m.costDelta !== undefined ? { costDelta: m.costDelta } : {}),
    ...(m.reason ? { reason: m.reason } : {}),
    createdAt: ctx.opCreatedAt,
    updatedAt: ctx.opCreatedAt,
    createdBy: ctx.actorUserId,
    deviceId: ctx.deviceId,
    version: 1,
    syncSeq: m.syncSeq,
  };
}

/**
 * Moves products' stock (`$inc`) and sets fields, in one round trip, returning the records as they
 * now are (worked out in memory from the read made in this transaction, no read-back).
 */
export async function writeProducts(
  ctx: ServerCtx,
  products: Map<string, StoredDoc>,
  deltas: Map<string, number>,
  sets: Map<string, Record<string, unknown>>,
  nextSeq: () => number,
): Promise<WireChange[]> {
  const ids = [...new Set([...deltas.keys(), ...sets.keys()])].filter((id) =>
    products.has(id),
  );
  if (ids.length === 0) return [];
  const ops = [];
  const docs: WireChange[] = [];
  for (const id of ids) {
    const before = products.get(id) as StoredDoc;
    const delta = deltas.get(id) ?? 0;
    const set = sets.get(id) ?? {};
    const version = before.version + 1;
    const syncSeq = nextSeq();
    const updatedAt = later(ctx.opCreatedAt, before.updatedAt);
    const fields = [...Object.keys(set), ...(delta !== 0 ? ["stock"] : [])];
    ops.push({
      updateOne: {
        filter: { _id: id, storeId: ctx.storeId },
        update: {
          $inc: { stock: delta, version: 1 },
          $set: {
            ...set,
            syncSeq,
            updatedAt,
            ...Object.fromEntries(
              fields.map((f) => [`fieldVersions.${f}`, version]),
            ),
          },
        },
      },
    });
    const after = {
      ...before,
      ...set,
      stock: Number(before.stock ?? 0) + delta,
      version,
      syncSeq,
      updatedAt,
    };
    products.set(id, after);
    docs.push(wire("products", after));
  }
  await ctx.db
    .collection<StoredDoc>("products")
    .bulkWrite(ops as never, { ordered: true, session: ctx.session });
  return docs;
}

/** The movements of an operation (one insert), with their wire copies. */
export async function insertMovements(
  ctx: ServerCtx,
  movements: StoredMovement[],
): Promise<WireChange[]> {
  if (movements.length === 0) return [];
  await ctx.db
    .collection<StoredMovement>("stockMovements")
    .insertMany(movements, { session: ctx.session });
  return movements.map((m) => wire("stockMovements", m));
}

/** Already applied (its first movement exists): the answer, or a clash with another shop's id. */
async function alreadyDone(
  ctx: ServerCtx,
  movementId: string,
): Promise<ApplyResult | null> {
  const found = await ctx.db
    .collection<StoredMovement>("stockMovements")
    .findOne({ _id: movementId }, { session: ctx.session });
  if (!found) return null;
  if (found.storeId !== ctx.storeId)
    return { status: "rejected", error: "ID_COLLISION" };
  return { status: "applied", docs: [wire("stockMovements", found)] };
}

/** A product of this shop that has not been deleted, or why not. */
async function liveProduct(
  ctx: ServerCtx,
  id: string,
): Promise<StoredDoc | ApplyResult> {
  const product = await ctx.db
    .collection<StoredDoc>("products")
    .findOne({ _id: id, storeId: ctx.storeId }, { session: ctx.session });
  if (!product) return { status: "rejected", error: "NOT_FOUND" };
  if (product.deletedAt)
    return {
      status: "rejected",
      error: "DELETED",
      docs: [wire("products", product)],
    };
  return product;
}
const isResult = (v: unknown): v is ApplyResult =>
  !!v && typeof v === "object" && "status" in v;

/** A stored product's default MRP, as the pack math reads it. */
export const productMrp = (product: Record<string, unknown>) =>
  mrpOf({
    mrp: product.mrp as number | null | undefined,
    mrpPer: product.mrpPer as number | null | undefined,
  });

/** The product's purchase price per base unit (what stock without a cost of its own is worth). */
export const purchasePriceOf = (product: Record<string, unknown> | undefined) =>
  Number(product?.purchasePrice ?? 0);

/** The status a product's stock takes once real stock has been entered for it. */
const trackedSet = (product: Record<string, unknown>) =>
  product.stockStatus === "uncounted" ? { stockStatus: "tracked" } : null;

// ---------------------------------------------------------------------------------------------
// stock.opening

/**
 * What is on the shelf when the shop starts: one `opening` movement per line (`${id}:m${i}`), into
 * the line's batch (created when new) or the pool. A line with a cost brings that cost into its
 * batch; one without leaves the batch at the product's purchase price.
 */
export async function stockOpening(
  ctx: ServerCtx,
  p: CommandPayload<"stock.opening">,
): Promise<ApplyResult> {
  const done = await alreadyDone(ctx, `${p.id}:m0`);
  if (done) return done;

  const ids = [...new Set(p.lines.map((l) => l.productId))];
  const found = await ctx.db
    .collection<StoredDoc>("products")
    .find({ _id: { $in: ids }, storeId: ctx.storeId }, { session: ctx.session })
    .toArray();
  const products = new Map(found.map((d) => [d._id, d]));
  if (ids.some((id) => !products.has(id)))
    return { status: "rejected", error: "NOT_FOUND" };
  if (found.some((d) => d.deletedAt))
    return { status: "rejected", error: "DELETED" };

  const today = await storeDay(ctx);
  const writer = new BatchWriter(
    ctx,
    await loadBatches(
      ctx,
      p.lines.flatMap((l) =>
        l.batchId && l.expiry
          ? [
              batchIdFor(
                ctx.storeId,
                l.productId,
                batchIdentity({ batchNo: l.batchNo, expiry: l.expiry }),
              ),
            ]
          : [],
      ),
    ),
  );
  const deltas = new Map<string, number>();
  const sets = new Map<string, Record<string, unknown>>();
  const rows: Array<Omit<Parameters<typeof movementDoc>[1], "syncSeq">> = [];
  p.lines.forEach((l, i) => {
    const product = products.get(l.productId) as StoredDoc;
    const base = stockQty(l);
    let batchId: string | null = null;
    let cost: number | undefined;
    if (l.batchId && l.expiry) {
      const anchor =
        mrpOf({ mrp: l.mrp, mrpPer: l.mrpPer }) ?? productMrp(product);
      const result = writer.upsert(
        {
          productId: l.productId,
          key: batchIdentity({ batchNo: l.batchNo, expiry: l.expiry }),
          batchNo: l.batchNo,
          expiry: l.expiry,
          mfgDate: l.mfgDate,
          mrp: anchor?.mrp,
          mrpPer: anchor?.mrpPer,
          boxBase: l.boxBase,
          receivedAt: today,
        },
        l.batchId,
      );
      batchId = result.id;
      // Its cost when it was given, otherwise the product's purchase price (plan §6.1).
      cost =
        l.unitCost !== undefined && l.unitCost > 0
          ? lineTotal(l.unitCost, l.qty)
          : costAtPrice(purchasePriceOf(product), base);
      writer.move(batchId, base, cost);
    }
    rows.push({
      id: `${p.id}:m${i}`,
      productId: l.productId,
      type: "opening",
      qtyDelta: base,
      note: p.note,
      refType: "opening",
      refId: p.id,
      batchId,
      costDelta: cost,
    });
    deltas.set(l.productId, (deltas.get(l.productId) ?? 0) + base);
    const tracked = trackedSet(product);
    if (tracked) sets.set(l.productId, tracked);
  });

  let seq = await allocSeq(
    ctx.db,
    ctx.session,
    ctx.storeId,
    rows.length +
      writer.size +
      new Set([...deltas.keys(), ...sets.keys()]).size,
    writer.flags,
  );
  const next = () => seq++;
  const docs = await insertMovements(
    ctx,
    rows.map((r) => movementDoc(ctx, { ...r, syncSeq: next() })),
  );
  docs.push(...(await writer.write(next)));
  docs.push(...(await writeProducts(ctx, products, deltas, sets, next)));
  return { status: "applied", docs };
}

// ---------------------------------------------------------------------------------------------
// batch.update

/**
 * A batch's status, note, MRP or mfg date: merged like any edit (fieldVersions, last write wins, a
 * clash on the MRP is a conflict for a person). Lowering the MRP is a manager's; raising it is the
 * owner's (with a reason). The batch no. and the expiry never change (a correction is a new batch
 * and a transfer).
 */
export async function batchUpdate(
  ctx: ServerCtx,
  p: CommandPayload<"batch.update">,
): Promise<ApplyResult> {
  let managerFix = false;
  const config: MasterConfig = {
    collection: "batches",
    criticalFields: ["mrp", "mrpPer"],
    refine: async (_ctx, before, effective) => {
      const batch = before as StoredBatch;
      if (batch.productId !== p.productId || batch.status === "merged")
        return { error: "INVALID_BATCH" };
      const also: Record<string, unknown> = {};
      // A clearance discount (plan §8.4): only on near-expiry stock, from the day it was set to no
      // later than the expiry (clearing it is always allowed). What it was before is kept, so a
      // sale a phone rang up under it is still policy when it arrives (clearanceAtSale).
      if ("clearance" in effective) {
        const next = effective.clearance as BatchClearance | null;
        if (clearanceProblem(next, batch, await storeDay(ctx)))
          return { error: "CLEARANCE" };
        also.previousClearance = batch.clearance ?? null;
        also.clearanceChangedAt = new Date().toISOString();
      }
      // The day it was set aside, for the inspection list (plan §10, row 104).
      if (typeof effective.status === "string") {
        const aside = effective.status !== "active";
        if (!aside) also.quarantinedAt = null;
        else if (batch.status === "active")
          also.quarantinedAt = ctx.opCreatedAt;
      }
      if (!("mrp" in effective) && !("mrpPer" in effective)) return { also };
      const was = mrpOf(batch);
      const next = mrpOf({
        mrp: (effective.mrp as number | undefined) ?? batch.mrp,
        mrpPer: (effective.mrpPer as number | undefined) ?? batch.mrpPer,
      });
      if (!next) return { error: "INVALID_PAYLOAD" };
      if (was && comparePerBase(next, was) === 0) return { also };
      // Raising a printed price is the owner's; a manager may fix a typo within 24 h of the
      // purchase that created the batch, with a reason (plan §9.6). The purchase's time is its own
      // record here; it and the fix are both dated by devices (an offline op keeps a past date),
      // so the server's own clock must also be within the window (plus a grace for a late sync).
      if (
        was &&
        comparePerBase(next, was) > 0 &&
        !can(ctx.role, "settings.manage")
      ) {
        const verdict = mrpRaiseVerdict({
          isOwner: false,
          // A manager's raise says it is a fix (`mrpFix`), as the device does.
          isManager: p.mrpFix === true && can(ctx.role, "stock.adjust"),
          purchaseCreatedAt: await creatingPurchaseAt(ctx, batch),
          now: ctx.opCreatedAt,
          serverNow: new Date().toISOString(),
          reason: p.reason,
        });
        if (verdict !== "ok") return { error: "FORBIDDEN" };
        managerFix = true;
      }
      return {
        also: {
          ...also,
          ...(was
            ? {
                previousMrp: was.mrp,
                previousMrpPer: was.mrpPer,
                mrpChangedAt: new Date().toISOString(),
              }
            : {}),
          mrpMax: nextMrpMax(batch, next),
        },
      };
    },
  };
  return masterUpdate(
    ctx,
    config,
    p.batchId,
    p.baseVersion,
    p.changes,
    async (before, applied) => {
      await writeAudit(ctx, {
        action: "batch.update",
        entity: "batch",
        entityId: p.batchId,
        oldValue: Object.fromEntries(
          Object.keys(applied).map((k) => [k, before[k] ?? null]),
        ),
        newValue: {
          ...applied,
          reason: p.reason,
          ...(managerFix ? { mrpFix: true } : {}),
        },
      });
    },
  );
}

/**
 * When the purchase that created a batch was entered (its own record's `createdAt`), or null for a
 * batch that did not come from a purchase (opening stock, a transfer, a sale's stub) or whose
 * purchase was cancelled (as the device decides).
 */
async function creatingPurchaseAt(
  ctx: ServerCtx,
  batch: StoredBatch,
): Promise<string | null> {
  if (!batch.firstPurchaseId) return null;
  const purchase = await ctx.db
    .collection<{ _id: string; createdAt?: string; status?: string }>(
      "purchases",
    )
    .findOne(
      { _id: batch.firstPurchaseId, storeId: ctx.storeId },
      { session: ctx.session, projection: { createdAt: 1, status: 1 } },
    );
  return purchase && purchase.status !== "voided"
    ? (purchase.createdAt ?? null)
    : null;
}

/**
 * The clearance a phone's sale is judged by: the one the batch has, or the one it had until a
 * manager changed it after the sale was rung up (the phone could not know yet).
 */
export function clearanceAtSale(
  batch: StoredBatch,
  saleAt: string,
): BatchClearance | null {
  return batch.clearanceChangedAt && batch.clearanceChangedAt > saleAt
    ? (batch.previousClearance ?? batch.clearance ?? null)
    : (batch.clearance ?? null);
}

// ---------------------------------------------------------------------------------------------
// batch.transfer / batch.merge

interface TransferPlan {
  id: string;
  productId: string;
  fromBatchId: string | null;
  toBatchId: string | null;
  newBatch?: CommandPayload<"batch.transfer">["newBatch"];
  reason: string;
  note: string;
}

/**
 * The two batches of a transfer (or merge), checked: both this product's, neither merged; a new
 * target is created (its id worked out again here). Also whether the move extends an expiry (a
 * later expiry, or expired stock made sellable), which is the owner's alone.
 */
async function transferEnds(
  ctx: ServerCtx,
  t: TransferPlan,
  product: StoredDoc,
): Promise<
  | ApplyResult
  | {
      writer: BatchWriter;
      from: StoredBatch | null;
      toId: string | null;
      extends: boolean;
    }
> {
  const ids = [t.fromBatchId, t.toBatchId].filter((x): x is string => !!x);
  const writer = new BatchWriter(ctx, await loadBatches(ctx, ids));
  const invalid: ApplyResult = { status: "rejected", error: "INVALID_BATCH" };
  const from = t.fromBatchId ? writer.get(t.fromBatchId) : null;
  if (t.fromBatchId && (!from || from.productId !== t.productId))
    return invalid;
  if (from?.status === "merged") return invalid;

  let toId: string | null = null;
  if (t.toBatchId) {
    const existing = writer.get(t.toBatchId);
    if (existing) {
      if (existing.productId !== t.productId || existing.status === "merged")
        return invalid;
      toId = existing._id;
    } else if (t.newBatch) {
      const nb = t.newBatch;
      const twin = nb.quarantineOf ?? null;
      if (twin && twin !== t.fromBatchId) return invalid;
      const anchor =
        mrpOf({ mrp: nb.mrp, mrpPer: nb.mrpPer }) ?? productMrp(product);
      const result = writer.upsert({
        productId: t.productId,
        key: twin
          ? quarantineKey(twin)
          : batchIdentity({ batchNo: nb.batchNo, expiry: nb.expiry }),
        batchNo: nb.batchNo,
        expiry: nb.expiry,
        mfgDate: nb.mfgDate,
        mrp: anchor?.mrp,
        mrpPer: anchor?.mrpPer,
        boxBase: nb.boxBase ?? from?.boxBase ?? null,
        supplierId: from?.supplierId ?? null,
        receivedAt: from?.receivedAt ?? (await storeDay(ctx)),
        status: twin ? "quarantined" : (nb.status ?? "active"),
        quarantineOf: twin,
      });
      // The device and the server work the id out the same way: a different one is refused.
      if (result.id !== t.toBatchId) return invalid;
      toId = result.id;
    } else return invalid;
  }

  const to = toId ? writer.get(toId) : null;
  const today = await storeDay(ctx);
  return {
    writer,
    from: from ?? null,
    toId,
    // (The device's rule too: see extendsExpiry.)
    extends: extendsExpiry(from, to, today),
  };
}

async function applyTransfer(
  ctx: ServerCtx,
  t: TransferPlan,
  qtyOf: (from: StoredBatch | null) => number | ApplyResult,
  mergeSource: boolean,
): Promise<ApplyResult> {
  const done = await alreadyDone(ctx, `${t.id}:out`);
  if (done) return done;
  const product = await liveProduct(ctx, t.productId);
  if (isResult(product)) return product;

  const ends = await transferEnds(ctx, t, product);
  if (isResult(ends)) return ends;
  const { writer, from, toId } = ends;
  // A later expiry (or expired stock made sellable again) is a correction only the owner makes.
  if (ends.extends && !can(ctx.role, "settings.manage"))
    return { status: "rejected", error: "FORBIDDEN" };

  const qty = qtyOf(from);
  if (isResult(qty)) return qty;
  const fallback = purchasePriceOf(product);
  // At the source's average (an uncosted batch moves no cost); out of the pool, at the price.
  const cost = from
    ? costFromBatch(from, fallback, qty)
    : costAtPrice(fallback, qty);
  const rows: Array<Omit<Parameters<typeof movementDoc>[1], "syncSeq">> = [];
  if (qty !== 0) {
    rows.push({
      id: `${t.id}:out`,
      productId: t.productId,
      type: "transfer",
      qtyDelta: -qty,
      note: t.note,
      refType: mergeSource ? "batch_merge" : "batch_transfer",
      refId: t.id,
      batchId: t.fromBatchId,
      costDelta: from && cost !== undefined ? -cost : undefined,
      reason: t.reason,
    });
    rows.push({
      id: `${t.id}:in`,
      productId: t.productId,
      type: "transfer",
      qtyDelta: qty,
      note: t.note,
      refType: mergeSource ? "batch_merge" : "batch_transfer",
      refId: t.id,
      batchId: toId,
      costDelta: toId && cost !== undefined ? cost : undefined,
      reason: t.reason,
    });
    if (from)
      writer.move(from._id, -qty, cost === undefined ? undefined : -cost);
    if (toId) writer.move(toId, qty, cost);
  }
  if (mergeSource && from)
    writer.set(from._id, { status: "merged", mergedInto: toId });
  if (ends.extends)
    writer.audit({
      action: "batch.expiryCorrected",
      entity: "batch",
      entityId: toId ?? t.productId,
      oldValue: { batchId: t.fromBatchId, expiry: from?.expiry ?? null },
      newValue: {
        batchId: toId,
        expiry: toId ? (writer.get(toId)?.expiry ?? null) : null,
        reason: t.reason,
      },
    });
  writer.audit({
    action: mergeSource ? "batch.merge" : "batch.transfer",
    entity: "batch",
    entityId: t.fromBatchId ?? toId ?? t.productId,
    newValue: { from: t.fromBatchId, to: toId, qty, reason: t.reason },
  });

  let seq = await allocSeq(
    ctx.db,
    ctx.session,
    ctx.storeId,
    rows.length + writer.size,
    writer.flags,
  );
  const next = () => seq++;
  const docs = await insertMovements(
    ctx,
    rows.map((r) => movementDoc(ctx, { ...r, syncSeq: next() })),
  );
  docs.push(...(await writer.write(next)));
  return { status: "applied", docs };
}

/**
 * Stock and its cost from one batch (or the pool) to another: `${id}:out` and `${id}:in`, the cost
 * at the source's average (a whole batch moves all of its cost), so both averages stay put.
 */
export function batchTransfer(
  ctx: ServerCtx,
  p: CommandPayload<"batch.transfer">,
): Promise<ApplyResult> {
  return applyTransfer(ctx, p, () => p.qty, false);
}

/**
 * A whole batch into another (a typo'd batch no. or expiry): everything the source holds now (as
 * the server has it, whatever the device saw), and the source ends "merged" into the target.
 */
export function batchMerge(
  ctx: ServerCtx,
  p: CommandPayload<"batch.merge">,
): Promise<ApplyResult> {
  return applyTransfer(
    ctx,
    p,
    (from) =>
      from ? from.qty : { status: "rejected", error: "INVALID_BATCH" },
    true,
  );
}
