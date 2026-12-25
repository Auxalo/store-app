import type { CommandPayload } from "@/commands/definitions";
import { batchIdentity, batchIdFor, resolveBatchId } from "@/lib/batches";
import {
  batchReturnValue,
  isSettlementDoc,
  replacementLanded,
  returnNeedsManager,
  settlementIds,
  settlementProblem,
  settlementTotal,
} from "@/lib/company-returns";
import { divRound } from "@/lib/money";
import { purchaseLineBase } from "@/lib/purchase-math";
import { resolveSplit } from "@/lib/refund";
import { derivedSearchFields } from "@/lib/search-fields";
import { returnTotal } from "@/schemas/return";
import type { WireChange } from "@/schemas/sync";
import { writeAudit } from "../audit";
import { allocSeq } from "../sync/txn";
import {
  BatchWriter,
  loadBatches,
  loadBatchesWithTargets,
  movementDoc,
  purchasePriceOf,
} from "./batches";
import type { StoredDoc } from "./master-data";
import type { StoredMovement } from "./products";
import {
  adjustParty,
  later,
  liveParty,
  moveProducts,
  purchaseVoid,
  stamp,
  wire,
} from "./purchasing";
import type { ApplyResult, ServerCtx } from "./types";

/**
 * Company (expiry) returns on the server, "কোম্পানি ফেরত" (plan §9.3, §13.5, Phase 4):
 *   - a purchase return made from the builder, without a purchase (`purchaseReturn.create` with no
 *     `purchaseId`): each line leaves its batch at the batch's average cost;
 *   - its settlements (`purchaseReturn.settle`), records of their own in `returns`
 *     (`kind: "settlement"`): credit off the supplier's account (ledger `${id}:l`), cash IN (read by
 *     the cash drawer), a write-off, or replacement goods (purchase `${id}:pu`, free lines carrying
 *     their share of the claim, movements `${id}:pu:m${i}`, nothing owed for it);
 *   - a settlement keyed in wrong, cancelled (`purchaseReturn.settleVoid`): ledger `${id}:vl`, its
 *     cash counts back out that day, its replacement purchase is cancelled as any purchase is.
 * The rules are src/lib/company-returns.ts, shared with the device
 * (src/commands/local/company-returns.ts). Amounts, the supplier and every batch id come from the
 * shop's own records, never from the device.
 */

type Doc = Record<string, unknown> & { _id: string; storeId: string };

/** A stored purchase return, as a settlement reads it. */
interface StoredReturn extends StoredDoc {
  kind: string;
  returnNo: string;
  partyId: string | null;
  partyName: string;
  total: number;
  settlement?: string;
  status?: string;
}

/** A stored settlement (src/db/local/types.ts ReturnSettlementDoc). */
interface StoredSettlement extends StoredDoc {
  kind: string;
  returnId: string;
  refNo: string;
  partyId: string | null;
  credited: number;
  cashBack: number;
  writeOff: number;
  replacementValue: number;
  total: number;
  status?: string;
}

/** What a company return says about itself (plan §9.3), kept only when it says something. */
export const companyFields = (p: CommandPayload<"purchaseReturn.create">) => ({
  ...(p.repName ? { repName: p.repName } : {}),
  ...(p.slipNo ? { slipNo: p.slipNo } : {}),
  ...(p.companyId ? { companyId: p.companyId } : {}),
  ...(p.companyName ? { companyName: p.companyName } : {}),
});

/** How a purchase return's money went, as stored: "later" moves none now (plan §9.3). */
export const storedSettlement = (
  p: { settlement: string },
  split: { credited: number },
) =>
  p.settlement === "later" ? "later" : split.credited > 0 ? "credit" : "cash";

/** Every one of these products in this shop, deleted ones too; null when one is not the shop's. */
async function shopProducts(
  ctx: ServerCtx,
  ids: Iterable<string>,
): Promise<Map<string, StoredDoc> | null> {
  const wanted = [...new Set(ids)];
  const found = await ctx.db
    .collection<StoredDoc>("products")
    .find(
      { _id: { $in: wanted }, storeId: ctx.storeId },
      { session: ctx.session },
    )
    .toArray();
  return found.length === wanted.length
    ? new Map(found.map((d) => [d._id, d]))
    : null;
}

const onlyLive = (products: Map<string, StoredDoc>) =>
  new Map([...products].filter(([, p]) => p.deletedAt == null));

// ---------------------------------------------------------------------------------------------
// purchaseReturn.create without a purchase

/**
 * A company return made from the builder: `${id}:m${i}` out of each line's batch (or its quarantine
 * twin, where the goods waited for the rep), worth the batch's average cost. A phone's return has
 * happened (the rep took the goods), so a batch it names that is not this product's goes to the
 * pool, audited; online that is refused. More than a batch holds is allowed (the person confirmed
 * it, a manager by permission) and audited.
 */
export async function companyReturnCreate(
  ctx: ServerCtx,
  p: CommandPayload<"purchaseReturn.create">,
): Promise<ApplyResult> {
  const supplier = p.supplierId
    ? await ctx.db
        .collection<StoredDoc & { name: string }>("suppliers")
        .findOne(
          { _id: p.supplierId, storeId: ctx.storeId },
          { session: ctx.session },
        )
    : null;
  if (!supplier || (ctx.prepared && supplier.deletedAt))
    return { status: "rejected", error: "NOT_FOUND" };
  const all = await shopProducts(
    ctx,
    p.lines.map((l) => l.productId),
  );
  if (!all) return { status: "rejected", error: "NOT_FOUND" };
  const products = onlyLive(all);

  const known = await loadBatchesWithTargets(
    ctx,
    p.lines.flatMap((l) => (l.batchId ? [l.batchId] : [])),
  );
  const strays: Array<{ index: number; batchId: string }> = [];
  const over: Array<{ index: number; batchId: string; held: number }> = [];
  const takenOf = new Map<string, number>();
  const lines = p.lines.map((l, index) => {
    const product = all.get(l.productId) as StoredDoc;
    const factor = l.factor ?? 1;
    const qtyBase = l.qtyBase ?? l.qty * factor;
    const found = l.batchId
      ? known.get(resolveBatchId(l.batchId, known))
      : undefined;
    const batch = found?.productId === l.productId ? found : undefined;
    if (l.batchId && !batch) strays.push({ index, batchId: l.batchId });
    if (batch) {
      const taken = (takenOf.get(batch._id) ?? 0) + qtyBase;
      takenOf.set(batch._id, taken);
      if (returnNeedsManager(taken, batch.qty))
        over.push({ index, batchId: batch._id, held: batch.qty });
    }
    const amount = batchReturnValue(
      batch ?? { costTotal: 0, costQty: 0 },
      purchasePriceOf(product),
      qtyBase,
    );
    return {
      itemIndex: l.itemIndex,
      productId: l.productId,
      productName: l.productName,
      productNameBn: l.productNameBn,
      unit: l.unit,
      qty: l.qty,
      factor,
      qtyBase,
      ...(batch ? { batchId: batch._id } : {}),
      amount,
      // Per 1 of the unit it went back in.
      unitAmount: divRound(amount * 1000, l.qty),
      ...(l.reason ? { reason: l.reason } : {}),
    };
  });
  if (ctx.prepared && strays.length > 0)
    return { status: "rejected", error: "INVALID_BATCH" };

  const total = returnTotal(lines);
  const split = resolveSplit(total, p, true);
  const creditor =
    split.credited > 0 && supplier.deletedAt == null ? supplier : null;

  const rows = lines
    .map((l, index) => ({ l, index }))
    .filter(({ l }) => products.has(l.productId));
  const deltas = new Map<string, number>();
  const writer = new BatchWriter(ctx, known);
  // What a line is worth to the claim leaves the batch as its cost too, except from a batch with no
  // costed stock: that one moves no cost (src/lib/batches.ts costFromBatch).
  const costOf = lines.map((l) =>
    l.batchId && (known.get(l.batchId)?.costQty ?? 0) > 0
      ? -l.amount
      : undefined,
  );
  for (const { l, index } of rows) {
    deltas.set(l.productId, (deltas.get(l.productId) ?? 0) - l.qtyBase);
    if (l.batchId) writer.move(l.batchId, -l.qtyBase, costOf[index]);
  }

  let seq = await allocSeq(
    ctx.db,
    ctx.session,
    ctx.storeId,
    1 + rows.length + writer.size + deltas.size + (creditor ? 2 : 0),
  );
  const doc = {
    _id: p.id,
    storeId: ctx.storeId,
    kind: "purchase",
    returnNo: p.returnNo,
    // No purchase it goes back against.
    refId: "",
    refNo: "",
    partyId: supplier._id,
    partyName: supplier.name,
    lines,
    total,
    cashBack: split.cashBack,
    credited: split.credited,
    settlement: storedSettlement(p, split),
    restock: false,
    notes: p.notes,
    ...companyFields(p),
    ...stamp(ctx),
    syncSeq: seq++,
  };
  await ctx.db
    .collection<Doc>("returns")
    .insertOne(doc, { session: ctx.session });
  const docs: WireChange[] = [wire("returns", doc)];

  if (rows.length > 0) {
    const movements = rows.map(({ l, index }) =>
      movementDoc(ctx, {
        id: `${p.id}:m${index}`,
        productId: l.productId,
        type: "purchase_return",
        qtyDelta: -l.qtyBase,
        note: p.returnNo,
        refType: "purchase_return",
        refId: p.id,
        batchId: l.batchId ?? null,
        costDelta: costOf[index],
        syncSeq: seq++,
      }),
    );
    await ctx.db
      .collection<StoredMovement>("stockMovements")
      .insertMany(movements, { session: ctx.session });
    for (const m of movements) docs.push(wire("stockMovements", m));
    docs.push(...(await writer.write(() => seq++)));
    docs.push(...(await moveProducts(ctx, products, deltas, seq)));
    seq += deltas.size;
  }
  if (creditor)
    docs.push(
      ...(await adjustParty(
        ctx,
        "supplier",
        creditor,
        -split.credited,
        {
          type: "purchase_return",
          id: p.id,
          ledgerId: `${p.id}:l`,
          note: p.returnNo,
        },
        seq,
      )),
    );
  if (strays.length > 0)
    await writeAudit(ctx, {
      action: "purchaseReturn.batchToPool",
      entity: "return",
      entityId: p.id,
      newValue: { lines: strays },
    });
  if (over.length > 0)
    await writeAudit(ctx, {
      action: "purchaseReturn.overBatch",
      entity: "return",
      entityId: p.id,
      newValue: { lines: over },
    });
  return { status: "applied", docs };
}

// ---------------------------------------------------------------------------------------------
// purchaseReturn.settle

/**
 * Money or goods for a company return made with settlement "later" (rows 53 to 56). Create-only:
 * the settlement's own record is looked for first, so a retry changes nothing. The supplier is the
 * return's, whatever the device says.
 */
export async function purchaseReturnSettle(
  ctx: ServerCtx,
  p: CommandPayload<"purchaseReturn.settle">,
): Promise<ApplyResult> {
  const returns = ctx.db.collection<Doc>("returns");
  const existing = await returns.findOne(
    { _id: p.id },
    { session: ctx.session },
  );
  if (existing)
    return existing.storeId === ctx.storeId && isSettlementDoc(existing)
      ? { status: "applied", docs: [wire("returns", existing)] }
      : { status: "rejected", error: "ID_COLLISION" };

  const ret = await ctx.db
    .collection<StoredReturn>("returns")
    .findOne(
      { _id: p.returnId, storeId: ctx.storeId },
      { session: ctx.session },
    );
  if (ret?.kind !== "purchase")
    return { status: "rejected", error: "NOT_FOUND" };
  if (ret.status === "voided")
    return { status: "rejected", error: "RETURN_VOIDED" };
  if (ret.settlement !== "later")
    return { status: "rejected", error: "NOT_LATER" };

  const replacementValue = p.replacement?.value ?? 0;
  const supplier =
    p.credited > 0 ? await liveParty(ctx, "supplier", ret.partyId) : null;
  // A phone settled it before it knew the supplier was deleted (allowed at a balance of 0): the cash
  // and goods did come in, so the settlement is kept, with no account left to credit (as a phone's
  // return itself is, above).
  const gone = p.credited > 0 && !supplier && !ctx.prepared && !!ret.partyId;
  const problem = settlementProblem(
    { ...p, replacementValue },
    !!supplier || gone,
  );
  if (problem === "empty")
    return { status: "rejected", error: "INVALID_PAYLOAD" };
  if (problem === "supplierForDue")
    return { status: "rejected", error: "NO_SUPPLIER" };

  // The goods first: nothing is written before they are known to be this shop's.
  let received: WireChange[] = [];
  if (p.replacement) {
    const result = await receiveReplacement(ctx, p, ret, p.replacement);
    if (result.status !== "applied") return result;
    received = result.docs;
  }

  let seq = await allocSeq(
    ctx.db,
    ctx.session,
    ctx.storeId,
    1 + (supplier ? 2 : 0),
  );
  const doc = {
    _id: p.id,
    storeId: ctx.storeId,
    kind: "settlement",
    type: "settlement",
    returnId: ret._id,
    refId: ret._id,
    refNo: ret.returnNo,
    partyId: ret.partyId,
    partyName: ret.partyName,
    credited: p.credited,
    cashBack: p.cashBack,
    method: p.method,
    writeOff: p.writeOff,
    replacementValue,
    replacementPurchaseId: p.replacement ? settlementIds.purchase(p.id) : null,
    total: settlementTotal({ ...p, replacementValue }),
    lines: [],
    settlement: p.credited > 0 ? "credit" : "cash",
    restock: false,
    notes: p.notes,
    status: "active",
    ...stamp(ctx),
    syncSeq: seq++,
  };
  await returns.insertOne(doc, { session: ctx.session });
  const docs: WireChange[] = [wire("returns", doc), ...received];
  if (supplier)
    docs.push(
      ...(await adjustParty(
        ctx,
        "supplier",
        supplier,
        -p.credited,
        {
          type: "return_settlement",
          id: p.id,
          ledgerId: settlementIds.ledger(p.id),
          note: ret.returnNo,
        },
        seq,
      )),
    );
  await writeAudit(ctx, {
    action: "purchaseReturn.settle",
    entity: "return",
    entityId: ret._id,
    newValue: {
      settleId: p.id,
      credited: p.credited,
      cashBack: p.cashBack,
      method: p.method,
      writeOff: p.writeOff,
      replacementValue,
      ...(gone ? { supplierDeleted: true } : {}),
    },
  });
  return { status: "applied", docs };
}

type Replacement = NonNullable<
  CommandPayload<"purchaseReturn.settle">["replacement"]
>;

/**
 * Replacement goods (row 54): the purchase `${settleId}:pu` from the return's supplier with only
 * free lines, each into its batch at its share of the claim (spread by TP here again), so the
 * batches' average is what the claim was worth and nothing is owed (its total is 0). The products
 * and quantities may be different from what went back. Refuses before it writes anything.
 */
async function receiveReplacement(
  ctx: ServerCtx,
  p: CommandPayload<"purchaseReturn.settle">,
  ret: StoredReturn,
  replacement: Replacement,
): Promise<ApplyResult> {
  const purchaseId = settlementIds.purchase(p.id);
  const purchaseNo = p.replacementPurchaseNo ?? "";
  const purchases = ctx.db.collection<Doc>("purchases");
  if (await purchases.findOne({ _id: purchaseId }, { session: ctx.session }))
    return { status: "rejected", error: "ID_COLLISION" };
  const all = await shopProducts(
    ctx,
    replacement.lines.map((l) => l.productId),
  );
  if (!all) return { status: "rejected", error: "NOT_FOUND" };
  const products = onlyLive(all);
  const landed = replacementLanded(replacement.lines, replacement.value);

  // Into its batch when the product keeps batches and the line has an expiry (the device's rule).
  const identityOf = (l: Replacement["lines"][number]) =>
    products.get(l.productId)?.trackBatch === true && l.expiry
      ? batchIdentity({ batchNo: l.batchNo, expiry: l.expiry })
      : null;
  const writer = new BatchWriter(
    ctx,
    await loadBatches(
      ctx,
      replacement.lines.flatMap((l) => {
        const key = identityOf(l);
        return key ? [batchIdFor(ctx.storeId, l.productId, key)] : [];
      }),
    ),
  );
  const flagged: Array<{ index: number; batchId: string; flags: string[] }> =
    [];
  const batchOf = replacement.lines.map((l, index) => {
    const key = identityOf(l);
    if (!key || !l.expiry) return null;
    const result = writer.upsert(
      {
        productId: l.productId,
        key,
        batchNo: l.batchNo,
        expiry: l.expiry,
        mfgDate: l.mfgDate,
        mrp: l.mrp,
        mrpPer: l.mrpPer,
        boxBase: l.boxBase,
        supplierId: ret.partyId,
        firstPurchaseId: purchaseId,
        receivedAt: replacement.date,
      },
      l.batchId,
    );
    if (result.flags.length > 0)
      flagged.push({ index, batchId: result.id, flags: result.flags });
    return result.id;
  });
  const flagsOf = new Map(flagged.map((f) => [f.index, f.flags]));

  const deltas = new Map<string, number>();
  const sets = new Map<string, Record<string, unknown>>();
  const rows = replacement.lines.flatMap((l, index) => {
    const product = products.get(l.productId);
    if (!product) return [];
    const qty = purchaseLineBase({
      qty: 0,
      freeQty: l.freeQty,
      factor: l.factor,
    });
    deltas.set(l.productId, (deltas.get(l.productId) ?? 0) + qty);
    if (product.stockStatus === "uncounted")
      sets.set(l.productId, { stockStatus: "tracked" });
    const batchId = batchOf[index];
    if (batchId) writer.move(batchId, qty, landed[index]);
    return [{ index, productId: l.productId, qty, batchId }];
  });

  let seq = await allocSeq(
    ctx.db,
    ctx.session,
    ctx.storeId,
    1 + rows.length + writer.size + deltas.size,
    writer.flags,
  );
  const purchase = {
    _id: purchaseId,
    storeId: ctx.storeId,
    purchaseNo,
    invoiceRef: ret.returnNo,
    supplierId: ret.partyId,
    supplierName: ret.partyName,
    ...derivedSearchFields("purchases", {
      purchaseNo,
      invoiceRef: ret.returnNo,
      supplierName: ret.partyName,
    }),
    date: replacement.date,
    subtotal: 0,
    discount: 0,
    total: 0,
    paid: 0,
    due: 0,
    paymentMethod: "cash",
    notes: "",
    itemCount: replacement.lines.length,
    items: replacement.lines.map((l, index) => ({
      id: `${purchaseId}:i${index}`,
      productId: l.productId,
      productName: l.productName,
      productNameBn: l.productNameBn,
      unit: l.unit,
      // Nothing paid: all of it came free, at its share of the claim.
      qty: 0,
      unitCost: 0,
      discount: 0,
      lineTotal: 0,
      factor: l.factor,
      freeQty: l.freeQty,
      landed: landed[index],
      ...(batchOf[index]
        ? {
            batchId: batchOf[index],
            batchNo: l.batchNo,
            expiry: l.expiry,
            ...(l.mfgDate ? { mfgDate: l.mfgDate } : {}),
          }
        : {}),
      ...(l.mrp ? { mrp: l.mrp, mrpPer: l.mrpPer ?? 1 } : {}),
      ...(l.boxBase ? { boxBase: l.boxBase } : {}),
      ...(flagsOf.has(index) ? { flags: flagsOf.get(index) } : {}),
    })),
    replacementFor: ret._id,
    ...stamp(ctx),
    deletedAt: null,
    syncSeq: seq++,
  };
  await purchases.insertOne(purchase, { session: ctx.session });
  const docs: WireChange[] = [wire("purchases", purchase)];

  if (rows.length > 0) {
    const movements = rows.map((r) =>
      movementDoc(ctx, {
        id: settlementIds.movement(p.id, r.index),
        productId: r.productId,
        type: "purchase",
        qtyDelta: r.qty,
        note: purchaseNo,
        refType: "purchase",
        refId: purchaseId,
        batchId: r.batchId,
        costDelta: r.batchId ? landed[r.index] : undefined,
        syncSeq: seq++,
      }),
    );
    await ctx.db
      .collection<StoredMovement>("stockMovements")
      .insertMany(movements, { session: ctx.session });
    for (const m of movements) docs.push(wire("stockMovements", m));
    docs.push(...(await writer.write(() => seq++)));
    docs.push(
      ...(await moveProducts(ctx, products, deltas, seq, undefined, sets)),
    );
  }
  for (const f of flagged)
    await writeAudit(ctx, {
      action: "purchase.batchFlags",
      entity: "purchase",
      entityId: purchaseId,
      newValue: f,
    });
  return { status: "applied", docs };
}

// ---------------------------------------------------------------------------------------------
// purchaseReturn.settleVoid

/**
 * Cancels a settlement keyed in wrong. Its replacement purchase is cancelled first, under the
 * purchase-void rules (refused while something was returned from it, before anything is written);
 * then what it took off the supplier's account goes back (`${settleId}:vl`) and the record is
 * marked cancelled (its cash counts back out on that day). Cancelling twice changes nothing.
 */
export async function purchaseReturnSettleVoid(
  ctx: ServerCtx,
  p: CommandPayload<"purchaseReturn.settleVoid">,
): Promise<ApplyResult> {
  const returns = ctx.db.collection<StoredSettlement>("returns");
  const found = await returns.findOne(
    { _id: p.settleId, storeId: ctx.storeId },
    { session: ctx.session },
  );
  if (found?.kind !== "settlement")
    return { status: "rejected", error: "NOT_FOUND" };
  if (found.status === "voided")
    return { status: "applied", docs: [wire("returns", found)] };

  const docs: WireChange[] = [];
  if (found.replacementValue > 0) {
    const result = await purchaseVoid(
      ctx,
      {
        purchaseId: settlementIds.purchase(found._id),
        reason: p.reason,
        lines: [],
      },
      true,
    );
    if (result.status !== "applied") return result;
    docs.push(...result.docs);
  }

  // (A supplier deleted since has no balance to put it back on: the record is still cancelled.)
  const supplier =
    found.credited > 0 ? await liveParty(ctx, "supplier", found.partyId) : null;
  let seq = await allocSeq(
    ctx.db,
    ctx.session,
    ctx.storeId,
    1 + (supplier ? 2 : 0),
  );
  const updated = await returns.findOneAndUpdate(
    { _id: found._id, storeId: ctx.storeId },
    {
      $inc: { version: 1 },
      $set: {
        status: "voided",
        voidedAt: ctx.opCreatedAt,
        voidReason: p.reason,
        voidedBy: ctx.actorUserId,
        syncSeq: seq++,
        updatedAt: later(ctx.opCreatedAt, found.updatedAt),
      },
    } as never,
    { returnDocument: "after", session: ctx.session },
  );
  docs.unshift(wire("returns", updated ?? found));
  if (supplier)
    docs.push(
      ...(await adjustParty(
        ctx,
        "supplier",
        supplier,
        found.credited,
        {
          type: "return_settlement_void",
          id: found._id,
          ledgerId: settlementIds.voidLedger(found._id),
          note: found.refNo,
        },
        seq,
      )),
    );
  await writeAudit(ctx, {
    action: "purchaseReturn.settleVoid",
    entity: "return",
    entityId: found.returnId,
    oldValue: { settleId: found._id, status: "active", total: found.total },
    newValue: { status: "voided", reason: p.reason },
  });
  return { status: "applied", docs };
}
