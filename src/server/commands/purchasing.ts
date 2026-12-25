import { can } from "@/auth/permissions";
import { type CommandPayload, OP_SCHEMA_VERSION } from "@/commands/definitions";
import {
  batchIdentity,
  batchIdFor,
  costAtPrice,
  OLD_STOCK_RECEIVED,
  oldStockKey,
  quarantineBatchId,
  resolveBatchId,
} from "@/lib/batches";
import {
  companyReturnState,
  isSettlementDoc,
  type SettlementAmounts,
} from "@/lib/company-returns";
import {
  NO_INVOICE_RETURN_PERMISSION,
  noInvoiceUnitPrice,
} from "@/lib/counter-returns";
import { NO_EXPIRY } from "@/lib/expiry";
import { divRound } from "@/lib/money";
import { derivedSellingPrice, mrpOf } from "@/lib/packs";
import {
  landedCosts,
  landedLineFlags,
  linePurchasePrice,
  purchaseLineBase,
  purchaseReturnValue,
} from "@/lib/purchase-math";
import { lineTotal } from "@/lib/qty";
import {
  defaultReturnBatches,
  type ReturnedLine,
  type ReturnedPart,
  refundAmounts,
  resolveSplit,
  returnBatchesProblem,
  returnedQuantities,
  returnLineBase,
  returnLinesProblem,
  returnSplit,
  type SoldAllocation,
} from "@/lib/refund";
import { qtyByProduct, saleIdOfPayment } from "@/lib/sale-math";
import { derivedSearchFields } from "@/lib/search-fields";
import { purchaseTotals } from "@/schemas/purchase";
import { returnTotal } from "@/schemas/return";
import type { WireChange } from "@/schemas/sync";
import { writeAudit } from "../audit";
import { allocSeq, allocSeqWithStore } from "../sync/txn";
import {
  BatchWriter,
  batchesOfProducts,
  loadBatches,
  loadBatchesWithTargets,
  movementDoc,
  purchasePriceOf,
  type StoredBatch,
} from "./batches";
import {
  companyFields,
  companyReturnCreate,
  storedSettlement,
} from "./company-returns";
import { type StoredDoc, toWire } from "./master-data";
import type { StoredMovement } from "./products";
import { closeRowsForPurchase } from "./short-list";
import type { ApplyResult, ServerCtx } from "./types";

type Doc = Record<string, unknown> & { _id: string };

export const wire = (
  collection: WireChange["collection"],
  doc: unknown,
): WireChange => ({
  collection,
  doc: toWire(doc as StoredDoc),
});
export const later = (a: string, b: string) => (a > b ? a : b);
export const stamp = (ctx: ServerCtx) => ({
  createdAt: ctx.opCreatedAt,
  updatedAt: ctx.opCreatedAt,
  createdBy: ctx.actorUserId,
  deviceId: ctx.deviceId,
  version: 1,
});

export async function liveProducts(ctx: ServerCtx, ids: string[]) {
  const found = await ctx.db
    .collection<StoredDoc>("products")
    .find(
      { _id: { $in: ids }, storeId: ctx.storeId, deletedAt: null },
      { session: ctx.session },
    )
    .toArray();
  return new Map(found.map((p) => [p._id, p]));
}

export type PartyKind = "customer" | "supplier";
const PARTY_COLLECTION = {
  customer: "customers",
  supplier: "suppliers",
} as const;

export async function liveParty(
  ctx: ServerCtx,
  kind: PartyKind,
  id: string | null,
) {
  if (!id) return null;
  return ctx.db
    .collection<StoredDoc & { name: string }>(PARTY_COLLECTION[kind])
    .findOne(
      { _id: id, storeId: ctx.storeId, deletedAt: null },
      { session: ctx.session },
    );
}

/** Moves a party's balance and writes its ledger entry. Uses two sequence numbers, starting at `seq`. */
export async function adjustParty(
  ctx: ServerCtx,
  kind: PartyKind,
  party: StoredDoc,
  delta: number,
  ref: { type: string; id: string; ledgerId: string; note: string },
  seq: number,
): Promise<WireChange[]> {
  const updated = await ctx.db
    .collection<StoredDoc>(PARTY_COLLECTION[kind])
    .findOneAndUpdate(
      { _id: party._id, storeId: ctx.storeId },
      {
        $inc: { balance: delta, version: 1 },
        $set: {
          syncSeq: seq,
          "fieldVersions.balance": party.version + 1,
          updatedAt: later(ctx.opCreatedAt, party.updatedAt),
        },
      },
      { returnDocument: "after", session: ctx.session },
    );
  const entry = {
    _id: ref.ledgerId,
    storeId: ctx.storeId,
    partyType: kind,
    partyId: party._id,
    amountDelta: delta,
    refType: ref.type,
    refId: ref.id,
    note: ref.note,
    ...stamp(ctx),
    syncSeq: seq + 1,
  };
  await ctx.db
    .collection("ledgerEntries")
    .insertOne(entry as never, { session: ctx.session });
  return [
    wire(PARTY_COLLECTION[kind], updated ?? party),
    wire("ledgerEntries", entry),
  ];
}

/** Applies stock changes (already summed per product) and returns the updated product documents. */
export async function moveProducts(
  ctx: ServerCtx,
  products: Map<string, StoredDoc>,
  deltas: Map<string, number>,
  firstSeq: number,
  newCost?: Map<string, number>,
  /** Other fields to set on a product (its MRP from a purchase, its stock now counted). */
  sets?: Map<string, Record<string, unknown>>,
): Promise<WireChange[]> {
  const docs: WireChange[] = [];
  let seq = firstSeq;
  for (const [productId, delta] of deltas) {
    const product = products.get(productId) as StoredDoc;
    const cost = newCost?.get(productId);
    const costChanged = cost !== undefined && cost !== product.purchasePrice;
    const set = sets?.get(productId) ?? {};
    const updated = await ctx.db
      .collection<StoredDoc>("products")
      .findOneAndUpdate(
        { _id: productId, storeId: ctx.storeId },
        {
          $inc: { stock: delta, version: 1 },
          $set: {
            syncSeq: seq++,
            "fieldVersions.stock": product.version + 1,
            ...(costChanged
              ? {
                  purchasePrice: cost,
                  "fieldVersions.purchasePrice": product.version + 1,
                }
              : {}),
            ...set,
            ...Object.fromEntries(
              Object.keys(set).map((f) => [
                `fieldVersions.${f}`,
                product.version + 1,
              ]),
            ),
            updatedAt: later(ctx.opCreatedAt, product.updatedAt),
          },
        },
        { returnDocument: "after", session: ctx.session },
      );
    if (costChanged) {
      await writeAudit(ctx, {
        action: "product.priceChange",
        entity: "product",
        entityId: productId,
        oldValue: { purchasePrice: product.purchasePrice },
        newValue: { purchasePrice: cost, via: "purchase" },
      });
    }
    docs.push(wire("products", updated ?? product));
  }
  return docs;
}

/**
 * What a purchase line does to its product's own record: its purchase price (per base unit, from
 * the landed cost, free units included), its default MRP (the one printed on this invoice), and its
 * stock now counted. A grocery line (no pack, nothing free, no batch) keeps the old rule: the price
 * paid per unit.
 */
function productChangesOf(
  p: CommandPayload<"purchase.create">,
  products: Map<string, StoredDoc>,
  landed: number[],
  landedLine: boolean[],
): {
  newCost: Map<string, number>;
  sets: Map<string, Record<string, unknown>>;
} {
  const newCost = new Map<string, number>();
  const sets = new Map<string, Record<string, unknown>>();
  p.lines.forEach((l, i) => {
    const product = products.get(l.productId);
    if (!product) return;
    const set = sets.get(l.productId) ?? {};
    if (product.stockStatus === "uncounted") set.stockStatus = "tracked";
    if (p.updateCosts) {
      // (A line that is only free goods says nothing about what the product costs.)
      const cost = linePurchasePrice(l, landed[i], landedLine[i]);
      if (cost !== null) newCost.set(l.productId, cost);
      // The MRP on this invoice is the product's default for the next sale and purchase (older
      // batches keep their own).
      const next = mrpOf({ mrp: l.mrp, mrpPer: l.mrpPer });
      const was = mrpOf({
        mrp: (set.mrp ?? product.mrp) as number | null | undefined,
        mrpPer: (set.mrpPer ?? product.mrpPer) as number | null | undefined,
      });
      if (
        next &&
        (!was || next.mrp !== was.mrp || next.mrpPer !== was.mrpPer)
      ) {
        const sellingPrice = derivedSellingPrice(next);
        Object.assign(set, {
          mrp: next.mrp,
          mrpPer: next.mrpPer,
          ...(was
            ? {
                previousMrp: was.mrp,
                previousMrpPer: was.mrpPer,
                mrpChangedAt: new Date().toISOString(),
              }
            : {}),
          ...(sellingPrice !== null && sellingPrice !== product.sellingPrice
            ? {
                sellingPrice,
                previousSellingPrice: product.sellingPrice,
                priceChangedAt: new Date().toISOString(),
              }
            : {}),
        });
      }
    }
    if (Object.keys(set).length > 0) sets.set(l.productId, set);
  });
  return { newCost, sets };
}

/**
 * Applies a purchase: the purchase, one movement per line (`${id}:m${i}`, paid and free units
 * together, in base units), the products' stock and costs, and the supplier's balance. A pharmacy
 * line comes into its batch (created, or filled in when a sale made a stub of it) with its landed
 * cost (plan §7.1); a product whose old stock (the pool) is being repriced first has that stock
 * turned into an "old stock" batch at its old MRP (`poolToBatch`, N12). A grocery purchase is
 * stored and applied exactly as before.
 */
export async function purchaseCreate(
  ctx: ServerCtx,
  p: CommandPayload<"purchase.create">,
): Promise<ApplyResult> {
  const purchases = ctx.db.collection<Doc & { storeId: string }>("purchases");
  const existing = await purchases.findOne(
    { _id: p.id },
    { session: ctx.session },
  );
  if (existing) {
    return existing.storeId === ctx.storeId
      ? { status: "applied", docs: [wire("purchases", existing)] }
      : { status: "rejected", error: "ID_COLLISION" };
  }

  // Extra on the invoice (VAT, transport) is part of the total and of the lines' landed cost; a
  // cross-product bonus may take a share of its paid line's cost (both absent: as before).
  const extraCost = p.extraCost ?? 0;
  const totals = purchaseTotals(p.lines, p.discount, p.paid, extraCost);
  const landedOptions = { moveBonusValue: p.moveBonusValue === true };
  const landed = landedCosts(p.lines, p.discount, extraCost, landedOptions);
  // Packs, free goods, batches, and every line an extra cost or a moved bonus reached: stored with
  // their landed cost and repricing their product from it (the device's rule too).
  const landedLine = landedLineFlags(p.lines, extraCost, landedOptions);
  const products = await liveProducts(ctx, [
    ...new Set(p.lines.map((l) => l.productId)),
  ]);

  // Batches: one read for every batch this purchase names (worked out again from this shop), and
  // the products whose pool turns into an old-stock batch.
  const identity = (l: (typeof p.lines)[number]) =>
    batchIdentity({ batchNo: l.batchNo, expiry: l.expiry as string });
  const batchLines = p.lines
    .map((l, index) => ({ l, index }))
    .filter(({ l }) => !!l.batchId && !!l.expiry && products.has(l.productId));
  const conversions = (p.poolToBatch ?? []).filter((e) =>
    products.has(e.productId),
  );
  let writer: BatchWriter | null = null;
  const ownBatches = new Map<string, StoredBatch[]>();
  if (batchLines.length > 0 || conversions.length > 0) {
    const known = await loadBatches(
      ctx,
      batchLines.map(({ l }) =>
        batchIdFor(ctx.storeId, l.productId, identity(l)),
      ),
    );
    if (conversions.length > 0)
      for (const b of await batchesOfProducts(
        ctx,
        conversions.map((e) => e.productId),
      )) {
        known.set(b._id, b);
        ownBatches.set(b.productId, [
          ...(ownBatches.get(b.productId) ?? []),
          b,
        ]);
      }
    writer = new BatchWriter(ctx, known);
  }

  type Row = Omit<Parameters<typeof movementDoc>[1], "syncSeq">;
  const rows: Row[] = [];
  const itemFlags = new Map<number, string[]>();
  const itemBatch = new Map<number, string>();
  const redirected: Array<{ index: number; sent: string; id: string }> = [];

  // Old stock first (it is older than anything on this invoice): pool → "পুরনো স্টক" batch.
  conversions.forEach((e, j) => {
    if (!writer) return;
    const product = products.get(e.productId) as StoredDoc;
    const inBatches = (ownBatches.get(e.productId) ?? []).reduce(
      (n, b) => n + Number(b.qty ?? 0),
      0,
    );
    // Every conversion the device lists is answered, even when the pool here is empty by now
    // (another phone sold it): the device made the batch and its two movements from its own pool,
    // and only the server's copies of those (empty) put the device right again.
    const pool = Math.max(0, Number(product.stock ?? 0) - inBatches);
    const result = writer.upsert(
      {
        productId: e.productId,
        key: oldStockKey(p.id),
        batchNo: "",
        expiry: NO_EXPIRY,
        mrp: e.mrp,
        mrpPer: e.mrpPer,
        receivedAt: OLD_STOCK_RECEIVED,
      },
      e.batchId,
    );
    const cost = costAtPrice(purchasePriceOf(product), pool);
    const line = p.lines.findIndex((l) => l.productId === e.productId);
    const i = line >= 0 ? line : p.lines.length + j;
    rows.push(
      {
        id: `${p.id}:m${i}.0`,
        productId: e.productId,
        type: "transfer",
        qtyDelta: pool === 0 ? 0 : -pool,
        note: p.purchaseNo,
        refType: "purchase",
        refId: p.id,
        batchId: null,
      },
      {
        id: `${p.id}:m${i}.1`,
        productId: e.productId,
        type: "transfer",
        qtyDelta: pool,
        note: p.purchaseNo,
        refType: "purchase",
        refId: p.id,
        batchId: result.id,
        costDelta: cost,
      },
    );
    writer.move(result.id, pool, cost);
  });

  p.lines.forEach((l, index) => {
    if (!products.has(l.productId)) return;
    const base = purchaseLineBase(l);
    let batchId: string | null = null;
    let costDelta: number | undefined;
    if (writer && l.batchId && l.expiry) {
      const result = writer.upsert(
        {
          productId: l.productId,
          key: identity(l),
          batchNo: l.batchNo,
          expiry: l.expiry,
          mfgDate: l.mfgDate,
          mrp: l.mrp,
          mrpPer: l.mrpPer,
          boxBase: l.boxBase,
          supplierId: p.supplierId,
          firstPurchaseId: p.id,
          // The invoice date, as the device writes it (a pushed purchase keeps its own day).
          receivedAt: p.date,
        },
        l.batchId,
      );
      batchId = result.id;
      if (result.flags.length > 0) itemFlags.set(index, result.flags);
      if (result.redirected)
        redirected.push({ index, sent: l.batchId, id: result.id });
      costDelta = landed[index];
      writer.move(batchId, base, costDelta);
      itemBatch.set(index, batchId);
    }
    rows.push({
      id: `${p.id}:m${index}`,
      productId: l.productId,
      type: "purchase",
      qtyDelta: base,
      note: p.purchaseNo,
      refType: "purchase",
      refId: p.id,
      batchId,
      costDelta,
    });
  });

  const deltas = new Map<string, number>();
  for (const r of rows)
    if (r.type === "purchase")
      deltas.set(r.productId, (deltas.get(r.productId) ?? 0) + r.qtyDelta);
  const { newCost, sets } = productChangesOf(p, products, landed, landedLine);
  const supplier =
    totals.due > 0 ? await liveParty(ctx, "supplier", p.supplierId) : null;
  // Paid beyond the total can stay on the supplier's account: never more than that extra.
  const toAccount =
    p.toAccount > 0 && (await liveParty(ctx, "supplier", p.supplierId))
      ? Math.min(p.toAccount, Math.max(0, p.paid - totals.paid))
      : 0;

  const counter = await allocSeqWithStore(
    ctx.db,
    ctx.session,
    ctx.storeId,
    1 + rows.length + (writer?.size ?? 0) + deltas.size + (supplier ? 2 : 0),
    writer?.flags,
  );
  let seq = counter.seq;
  const docs: WireChange[] = [];

  const purchase = {
    _id: p.id,
    storeId: ctx.storeId,
    purchaseNo: p.purchaseNo,
    invoiceRef: p.invoiceRef,
    supplierId: p.supplierId,
    supplierName: p.supplierName,
    ...derivedSearchFields("purchases", {
      purchaseNo: p.purchaseNo,
      invoiceRef: p.invoiceRef,
      supplierName: p.supplierName,
    }),
    date: p.date,
    subtotal: totals.subtotal,
    discount: totals.discount,
    total: totals.total,
    paid: totals.paid,
    due: totals.due,
    paymentMethod: p.paymentMethod,
    notes: p.notes,
    // Phase 3 fields, kept only when they say something (a grocery purchase is stored as before).
    ...(extraCost > 0 ? { extraCost } : {}),
    ...(p.dueDate ? { dueDate: p.dueDate } : {}),
    ...(p.moveBonusValue ? { moveBonusValue: true } : {}),
    itemCount: p.lines.length,
    items: p.lines.map((l, index) => {
      // A pack, free goods or a batch: the line keeps what returns and voids need (factor, free
      // units, its batch and its landed cost). A grocery line is stored as before.
      const pharmacy = landedLine[index];
      const batchId = itemBatch.get(index) ?? null;
      return {
        id: `${p.id}:i${index}`,
        productId: l.productId,
        productName: l.productName,
        productNameBn: l.productNameBn,
        unit: l.unit,
        qty: l.qty,
        unitCost: l.unitCost,
        discount: l.discount,
        lineTotal: Math.max(0, lineTotal(l.unitCost, l.qty) - l.discount),
        ...(pharmacy
          ? {
              factor: l.factor ?? 1,
              ...(l.freeQty > 0 ? { freeQty: l.freeQty } : {}),
              landed: landed[index],
            }
          : {}),
        ...(l.batchId
          ? {
              batchId,
              batchNo: l.batchNo,
              expiry: l.expiry,
              ...(l.mfgDate ? { mfgDate: l.mfgDate } : {}),
              ...(l.mrp ? { mrp: l.mrp, mrpPer: l.mrpPer ?? 1 } : {}),
              ...(l.boxBase ? { boxBase: l.boxBase } : {}),
            }
          : {}),
        ...(typeof l.bonusForLine === "number"
          ? { bonusForLine: l.bonusForLine }
          : {}),
        ...(itemFlags.has(index) ? { flags: itemFlags.get(index) } : {}),
      };
    }),
    ...(conversions.length > 0 ? { poolToBatch: conversions } : {}),
    ...stamp(ctx),
    deletedAt: null,
    syncSeq: seq++,
  };
  await purchases.insertOne(purchase, { session: ctx.session });
  docs.push(wire("purchases", purchase));

  if (rows.length > 0) {
    const movements = rows.map((r) =>
      movementDoc(ctx, { ...r, syncSeq: seq++ }),
    );
    await ctx.db
      .collection<StoredMovement>("stockMovements")
      .insertMany(movements, { session: ctx.session });
    for (const m of movements) docs.push(wire("stockMovements", m));
  }
  if (writer) docs.push(...(await writer.write(() => seq++)));
  if (deltas.size > 0) {
    docs.push(
      ...(await moveProducts(
        ctx,
        products,
        deltas,
        seq,
        p.updateCosts ? newCost : undefined,
        sets,
      )),
    );
    seq += deltas.size;
  }
  if (supplier) {
    docs.push(
      ...(await adjustParty(
        ctx,
        "supplier",
        supplier,
        totals.due,
        {
          type: "purchase",
          id: p.id,
          ledgerId: `${p.id}:l`,
          note: p.purchaseNo,
        },
        seq,
      )),
    );
  }
  // The extra kept on the account is an ordinary payment, in the same transaction.
  if (toAccount > 0 && p.supplierId) {
    const payment = await paymentCreate(ctx, "supplier", {
      id: `${p.id}:p`,
      partyId: p.supplierId,
      amount: toAccount,
      method: p.paymentMethod,
      note: p.purchaseNo,
    });
    if (payment.status === "applied") docs.push(...payment.docs);
  }
  // A pharmacy's short list: the rows still wanted for what came in are done (plan §7.6). The
  // flag comes with the counter write above, so a grocery purchase reads nothing more.
  if (counter.store.hasPharmacyData === true)
    docs.push(
      ...(await closeRowsForPurchase(
        ctx,
        p.id,
        p.lines
          .filter((l) => products.has(l.productId))
          .map((l) => l.productId),
      )),
    );
  for (const r of redirected)
    await writeAudit(ctx, {
      action: "purchase.batchIdRedirected",
      entity: "purchase",
      entityId: p.id,
      newValue: r,
    });
  for (const [index, flags] of itemFlags)
    await writeAudit(ctx, {
      action: "purchase.batchFlags",
      entity: "purchase",
      entityId: p.id,
      newValue: { index, batchId: itemBatch.get(index), flags },
    });
  return { status: "applied", docs };
}

/** Collecting a due from a customer, or paying a supplier. */
export async function paymentCreate(
  ctx: ServerCtx,
  kind: PartyKind,
  p: CommandPayload<"payment.collect">,
): Promise<ApplyResult> {
  const payments = ctx.db.collection<Doc & { storeId: string }>("payments");
  const existing = await payments.findOne(
    { _id: p.id },
    { session: ctx.session },
  );
  if (existing) {
    return existing.storeId === ctx.storeId
      ? { status: "applied", docs: [wire("payments", existing)] }
      : { status: "rejected", error: "ID_COLLISION" };
  }
  const party = await liveParty(ctx, kind, p.partyId);
  if (!party) return { status: "rejected", error: "NOT_FOUND" };

  const seq = await allocSeq(ctx.db, ctx.session, ctx.storeId, 3);
  const payment = {
    _id: p.id,
    storeId: ctx.storeId,
    partyType: kind,
    partyId: p.partyId,
    partyName: party.name,
    amount: p.amount,
    method: p.method,
    note: p.note,
    ...stamp(ctx),
    syncSeq: seq,
  };
  await payments.insertOne(payment, { session: ctx.session });
  const partyDocs = await adjustParty(
    ctx,
    kind,
    party,
    -p.amount,
    { type: "payment", id: p.id, ledgerId: `${p.id}:l`, note: p.note },
    seq + 1,
  );
  return { status: "applied", docs: [wire("payments", payment), ...partyDocs] };
}

/**
 * Cancels a payment: it stays on record, marked cancelled, and a reversing ledger entry puts the
 * balance back. Cancelling twice changes nothing (a retry). The amount and the person come from the
 * server's own record, never from the device.
 */
export async function paymentVoid(
  ctx: ServerCtx,
  p: CommandPayload<"payment.void">,
): Promise<ApplyResult> {
  const payments = ctx.db.collection<
    StoredDoc & {
      status?: string;
      partyType: PartyKind;
      partyId: string;
      amount: number;
    }
  >("payments");
  const payment = await payments.findOne(
    { _id: p.id, storeId: ctx.storeId },
    { session: ctx.session },
  );
  if (!payment) return { status: "rejected", error: "NOT_FOUND" };
  if (payment.status === "voided")
    return { status: "applied", docs: [wire("payments", payment)] };

  // Money a sale or purchase kept on the account belongs to it: it goes with that sale or purchase,
  // not on its own.
  const ownerId = saleIdOfPayment(p.id);
  if (ownerId) {
    const forSale = payment.partyType === "customer";
    const owner = await ctx.db
      .collection<{ _id: string; status?: string }>(
        forSale ? "sales" : "purchases",
      )
      .findOne({ _id: ownerId, storeId: ctx.storeId } as never, {
        session: ctx.session,
        projection: { status: 1 },
      });
    if (owner && owner.status !== "voided")
      return {
        status: "rejected",
        error: forSale ? "LINKED_TO_SALE" : "LINKED_TO_PURCHASE",
      };
  }

  const party = await liveParty(ctx, payment.partyType, payment.partyId);
  const seq = await allocSeq(ctx.db, ctx.session, ctx.storeId, 3);
  const updated = await payments.findOneAndUpdate(
    { _id: p.id, storeId: ctx.storeId },
    {
      $inc: { version: 1 },
      $set: {
        status: "voided",
        voidReason: p.reason,
        voidedAt: ctx.opCreatedAt,
        voidedBy: ctx.actorUserId,
        syncSeq: seq,
        updatedAt: later(ctx.opCreatedAt, payment.updatedAt),
      },
    },
    { returnDocument: "after", session: ctx.session },
  );
  const partyDocs = party
    ? await adjustParty(
        ctx,
        payment.partyType,
        party,
        payment.amount,
        {
          type: "payment_void",
          id: p.id,
          ledgerId: `${p.id}:vl`,
          note: p.reason,
        },
        seq + 1,
      )
    : [];
  await writeAudit(ctx, {
    action: "payment.void",
    entity: "payment",
    entityId: p.id,
    oldValue: { status: "active", amount: payment.amount },
    newValue: { status: "voided", reason: p.reason },
  });
  return {
    status: "applied",
    docs: [wire("payments", updated ?? payment), ...partyDocs],
  };
}

/** A balance that existed before the shop started using the app: a ledger entry and a balance change. */
export async function openingBalanceCreate(
  ctx: ServerCtx,
  p: CommandPayload<"party.openingBalance">,
): Promise<ApplyResult> {
  const ledgerId = `${p.id}:l`;
  const party = await liveParty(ctx, p.partyType, p.partyId);
  const existing = await ctx.db
    .collection<Doc & { storeId: string }>("ledgerEntries")
    .findOne({ _id: ledgerId }, { session: ctx.session });
  if (existing) {
    // Already applied (a retry that lost its answer): answer with what is there, change nothing.
    if (existing.storeId !== ctx.storeId)
      return { status: "rejected", error: "ID_COLLISION" };
    return {
      status: "applied",
      docs: [
        ...(party ? [wire(PARTY_COLLECTION[p.partyType], party)] : []),
        wire("ledgerEntries", existing),
      ],
    };
  }
  if (!party) return { status: "rejected", error: "NOT_FOUND" };

  const seq = await allocSeq(ctx.db, ctx.session, ctx.storeId, 2);
  const docs = await adjustParty(
    ctx,
    p.partyType,
    party,
    p.amount,
    { type: "opening", id: p.id, ledgerId, note: p.note },
    seq,
  );
  return { status: "applied", docs };
}

export async function expenseCreate(
  ctx: ServerCtx,
  p: CommandPayload<"expense.create">,
): Promise<ApplyResult> {
  const expenses = ctx.db.collection<Doc & { storeId: string }>("expenses");
  const existing = await expenses.findOne(
    { _id: p.id },
    { session: ctx.session },
  );
  if (existing) {
    return existing.storeId === ctx.storeId
      ? { status: "applied", docs: [wire("expenses", existing)] }
      : { status: "rejected", error: "ID_COLLISION" };
  }
  const syncSeq = await allocSeq(ctx.db, ctx.session, ctx.storeId);
  const { id, ...fields } = p;
  const expense = {
    _id: id,
    storeId: ctx.storeId,
    ...fields,
    status: "active",
    ...stamp(ctx),
    syncSeq,
  };
  await expenses.insertOne(expense, { session: ctx.session });
  return { status: "applied", docs: [wire("expenses", expense)] };
}

export async function expenseVoid(
  ctx: ServerCtx,
  p: CommandPayload<"expense.void">,
): Promise<ApplyResult> {
  const expenses = ctx.db.collection<StoredDoc & { status: string }>(
    "expenses",
  );
  const expense = await expenses.findOne(
    { _id: p.id, storeId: ctx.storeId },
    { session: ctx.session },
  );
  if (!expense) return { status: "rejected", error: "NOT_FOUND" };
  if (expense.status === "voided")
    return { status: "applied", docs: [wire("expenses", expense)] };

  const syncSeq = await allocSeq(ctx.db, ctx.session, ctx.storeId);
  const updated = await expenses.findOneAndUpdate(
    { _id: p.id, storeId: ctx.storeId },
    {
      $inc: { version: 1 },
      $set: {
        status: "voided",
        voidReason: p.reason,
        syncSeq,
        updatedAt: later(ctx.opCreatedAt, expense.updatedAt),
      },
    },
    { returnDocument: "after", session: ctx.session },
  );
  await writeAudit(ctx, {
    action: "expense.void",
    entity: "expense",
    entityId: p.id,
    oldValue: { status: "active" },
    newValue: { status: "voided", reason: p.reason },
  });
  return { status: "applied", docs: [wire("expenses", updated ?? expense)] };
}

/** The payload version from which a refund includes its share of the bill's cash rounding. */
const ROUNDING_IN_REFUNDS_SINCE = 2;

export async function saleReturnCreate(
  ctx: ServerCtx,
  payload: CommandPayload<"saleReturn.create">,
): Promise<ApplyResult> {
  const returns = ctx.db.collection<Doc & { storeId: string }>("returns");
  const existing = await returns.findOne(
    { _id: payload.id },
    { session: ctx.session },
  );
  if (existing) {
    return existing.storeId === ctx.storeId
      ? { status: "applied", docs: [wire("returns", existing)] }
      : { status: "rejected", error: "ID_COLLISION" };
  }
  // Bought elsewhere (plan §9.1, Phase 4): no sale to return against.
  if (payload.noInvoice) return noInvoiceReturnCreate(ctx, payload);
  if (!payload.saleId) return { status: "rejected", error: "INVALID_PAYLOAD" };

  const sale = await ctx.db
    .collection<{
      _id: string;
      invoiceNo: string;
      status: string;
      customerId: string | null;
      customerName: string;
      discount?: number;
      rounding?: number;
      taxInclusive?: boolean;
      items: Array<{
        productId: string;
        qty: number;
        factor?: number;
        unitPrice: number;
        discount?: number;
        taxRate?: number;
        batches?: SoldAllocation[];
      }>;
    }>("sales")
    .findOne(
      { _id: payload.saleId, storeId: ctx.storeId },
      { session: ctx.session },
    );
  if (!sale) return { status: "rejected", error: "NOT_FOUND" };
  if (sale.status === "voided")
    return { status: "rejected", error: "SALE_VOIDED" };
  if (
    payload.cashBack === undefined &&
    payload.settlement === "credit" &&
    !sale.customerId
  )
    return { status: "rejected", error: "NO_CUSTOMER" };
  // Everything is counted in base units: 4 tablets back from a strip line of 10 are 4 of its 10.
  const prior = await returns
    .find(
      {
        storeId: ctx.storeId,
        kind: "sale",
        refId: sale._id,
        status: { $ne: "voided" },
      } as never,
      { session: ctx.session },
    )
    .toArray();
  const returned = returnedQuantities(
    prior as unknown as Array<{ lines: ReturnedLine[] }>,
    sale.items,
  );
  const problem = returnLinesProblem(sale.items, returned, payload.lines);
  if (problem) return { status: "rejected", error: problem };
  // A line taken from batches comes back to batches it was sold from, no more of each than is
  // still with the customer (plan §9.1).
  const earlierParts = (itemIndex: number): ReturnedPart[] =>
    (prior as unknown as Array<{ lines: ReturnedLine[] }>).flatMap((r) =>
      r.lines
        .filter((l) => l.itemIndex === itemIndex)
        .map((l) => ({
          base: returnLineBase(l, sale.items[itemIndex]?.factor ?? 1),
          batches: l.batches ?? null,
        })),
    );
  for (const itemIndex of new Set(payload.lines.map((l) => l.itemIndex))) {
    const allocations = sale.items[itemIndex]?.batches;
    const asked = payload.lines.filter(
      (l) => l.itemIndex === itemIndex && !!l.batches?.length,
    );
    if (asked.length === 0) continue;
    const batchProblem = allocations?.length
      ? returnBatchesProblem(
          allocations,
          earlierParts(itemIndex),
          asked.map((l) => ({
            base: returnLineBase(l, sale.items[itemIndex]?.factor ?? 1),
            batches: l.batches,
          })),
        )
      : "INVALID_BATCH";
    if (batchProblem) return { status: "rejected", error: batchProblem };
  }

  // What goes back is what the customer really paid for the goods (the line's price less its
  // discount, its share of the bill discount and of the bill's cash rounding), worked out here
  // from the sale itself and never taken from the device. A version-1 return was priced by an
  // older app that left the rounding out, and it handed that amount over: it keeps that math, or
  // the drawer and the customer's account would disagree with what really changed hands.
  const roundingCounts =
    (ctx.schemaVersion ?? OP_SCHEMA_VERSION) >= ROUNDING_IN_REFUNDS_SINCE;
  const amounts = refundAmounts(
    sale.items,
    sale.discount ?? 0,
    returned,
    payload.lines,
    sale.taxInclusive === false,
    roundingCounts ? (sale.rounding ?? 0) : 0,
  );
  const p = {
    ...payload,
    lines: payload.lines.map((l, i) => {
      const itemFactor = sale.items[l.itemIndex]?.factor ?? 1;
      return {
        ...l,
        // The level it came back in; an older device's line is in the sold line's own level.
        factor: l.factor ?? itemFactor,
        qtyBase: returnLineBase(l, itemFactor),
        amount: amounts[i],
        // Per 1 of the unit it came back in.
        unitPrice: divRound(amounts[i] * 1000, l.qty),
      };
    }),
  };

  const total = returnTotal(p.lines);
  // The device's split stands (the cash really changed hands); it is only kept within the refund.
  const split = resolveSplit(total, p, !!sale.customerId);
  // Each line says whether it goes back on the shelf; an older one follows the return.
  const restocks = (l: (typeof p.lines)[number]) =>
    (l.restock ?? p.restock) !== false;
  const products = p.lines.some(restocks)
    ? await liveProducts(ctx, [
        ...new Set(p.lines.filter(restocks).map((l) => l.productId)),
      ])
    : new Map<string, StoredDoc>();
  const stockLines = p.lines
    .map((l, index) => ({ l, index }))
    .filter(({ l }) => restocks(l) && products.has(l.productId));

  // Which batch each restocked line goes back to: what it says, else what is still with the
  // customer, latest expiry first. A batch merged since: the one it was merged into.
  const lineParts = new Map<
    number,
    Array<{ batchId: string | null; qty: number }>
  >();
  const running = new Map<number, ReturnedPart[]>();
  p.lines.forEach((l, index) => {
    const allocations = sale.items[l.itemIndex]?.batches;
    if (!allocations?.length) return;
    const before = running.get(l.itemIndex) ?? earlierParts(l.itemIndex);
    const parts = l.batches?.length
      ? l.batches.map((b) => ({ batchId: b.batchId, qty: b.qty }))
      : defaultReturnBatches(allocations, before, l.qtyBase);
    running.set(l.itemIndex, [...before, { base: l.qtyBase, batches: parts }]);
    lineParts.set(index, parts);
  });
  let writer: BatchWriter | null = null;
  const restockParts = new Map<
    number,
    Array<{ batchId: string | null; qty: number }>
  >();
  if (stockLines.some(({ index }) => lineParts.has(index))) {
    const named = stockLines.flatMap(({ index }) =>
      (lineParts.get(index) ?? []).flatMap((b) =>
        b.batchId ? [b.batchId] : [],
      ),
    );
    const known = await loadBatches(ctx, named);
    const targets = [...known.values()]
      .map((b) => b.mergedInto)
      .filter((id): id is string => !!id && !known.has(id));
    if (targets.length > 0)
      for (const [id, b] of await loadBatches(ctx, targets)) known.set(id, b);
    writer = new BatchWriter(ctx, known);
    for (const { index } of stockLines) {
      const parts = lineParts.get(index);
      if (!parts) continue;
      const resolved = parts.map((b) => {
        const id = b.batchId ? resolveBatchId(b.batchId, known) : null;
        return { batchId: id && known.has(id) ? id : null, qty: b.qty };
      });
      for (const part of resolved)
        if (part.batchId) writer.move(part.batchId, part.qty);
      restockParts.set(index, resolved);
    }
  }
  const stockRows = stockLines.flatMap(({ l, index }) => {
    const parts = restockParts.get(index);
    if (!parts)
      return [
        {
          id: `${p.id}:m${index}`,
          productId: l.productId,
          delta: l.qtyBase,
          batchId: null as string | null,
        },
      ];
    return parts.map((part, k) => ({
      id: parts.length > 1 ? `${p.id}:m${index}.${k}` : `${p.id}:m${index}`,
      productId: l.productId,
      delta: part.qty,
      batchId: part.batchId,
    }));
  });
  const deltas = qtyByProduct(
    stockRows.map((r) => ({ productId: r.productId, qty: r.delta })),
  );
  const customer =
    split.credited > 0
      ? await liveParty(ctx, "customer", sale.customerId)
      : null;

  let seq = await allocSeq(
    ctx.db,
    ctx.session,
    ctx.storeId,
    1 +
      stockRows.length +
      (writer?.size ?? 0) +
      deltas.size +
      (customer ? 2 : 0),
  );
  const docs: WireChange[] = [];
  const doc = {
    _id: p.id,
    storeId: ctx.storeId,
    kind: "sale",
    returnNo: p.returnNo,
    refId: sale._id,
    refNo: sale.invoiceNo,
    partyId: sale.customerId,
    partyName: sale.customerName,
    lines: p.lines.map((l, i) => ({
      itemIndex: l.itemIndex,
      productId: l.productId,
      productName: l.productName,
      productNameBn: l.productNameBn,
      unit: l.unit,
      qty: l.qty,
      // Kept whenever a level is involved (always, for a line sold in packs: tablets back from a
      // strip line must not read as strips later); a grocery return is stored as before.
      ...(l.factor !== 1 || (sale.items[l.itemIndex]?.factor ?? 1) !== 1
        ? { factor: l.factor, qtyBase: l.qtyBase }
        : {}),
      unitAmount: l.unitPrice,
      amount: l.amount,
      // Pharmacy: the batches it came back to, and whether it went back on the shelf (and why not).
      ...(lineParts.has(i) ? { batches: lineParts.get(i) } : {}),
      ...(l.restock !== undefined ? { restock: l.restock } : {}),
      ...(l.discardReason ? { discardReason: l.discardReason } : {}),
    })),
    total,
    cashBack: split.cashBack,
    credited: split.credited,
    settlement: split.credited > 0 ? "credit" : "cash",
    restock: p.restock,
    notes: p.notes,
    // An exchange (plan §8.7): the new sale made with it (absent on every other return).
    ...(p.exchangeSaleId ? { exchangeSaleId: p.exchangeSaleId } : {}),
    ...stamp(ctx),
    syncSeq: seq++,
  };
  await returns.insertOne(doc, { session: ctx.session });
  docs.push(wire("returns", doc));

  if (stockRows.length > 0) {
    const movements = stockRows.map((r) =>
      movementDoc(ctx, {
        id: r.id,
        productId: r.productId,
        type: "sale_return",
        qtyDelta: r.delta,
        note: p.returnNo,
        refType: "sale_return",
        refId: p.id,
        batchId: r.batchId,
        syncSeq: seq++,
      }),
    );
    await ctx.db
      .collection<StoredMovement>("stockMovements")
      .insertMany(movements, { session: ctx.session });
    for (const m of movements) docs.push(wire("stockMovements", m));
    if (writer) docs.push(...(await writer.write(() => seq++)));
    docs.push(...(await moveProducts(ctx, products, deltas, seq)));
    seq += deltas.size;
  }
  if (customer) {
    docs.push(
      ...(await adjustParty(
        ctx,
        "customer",
        customer,
        -split.credited,
        {
          type: "sale_return",
          id: p.id,
          ledgerId: `${p.id}:l`,
          note: p.returnNo,
        },
        seq,
      )),
    );
  }
  return { status: "applied", docs };
}

/** The discard reason an invoice-less line gets when none was given (loss register, plan §10). */
export const NO_INVOICE_DISCARD = "no_invoice";

/**
 * A customer return without an invoice (bought elsewhere, plan §9.1, §12 row 49): owners and
 * managers only (the command's own permission, checked again here), refunded at the CURRENT cost of
 * the batch it is said to be from (src/lib/counter-returns.ts noInvoiceUnitPrice; the product's
 * purchase price without one), never restocked (no movement), and always audited. Nothing the device
 * says about the price is taken. A named batch that is not this product's (or this shop's) is
 * dropped: the line is then priced at the product's purchase price.
 */
async function noInvoiceReturnCreate(
  ctx: ServerCtx,
  p: CommandPayload<"saleReturn.create">,
): Promise<ApplyResult> {
  if (!can(ctx.role, NO_INVOICE_RETURN_PERMISSION))
    return { status: "rejected", error: "FORBIDDEN" };
  const ids = [...new Set(p.lines.map((l) => l.productId))];
  // Every product of THIS shop (a deleted one too: the money still goes back).
  const found = await ctx.db
    .collection<StoredDoc>("products")
    .find({ _id: { $in: ids }, storeId: ctx.storeId }, { session: ctx.session })
    .toArray();
  if (found.length !== ids.length)
    return { status: "rejected", error: "NOT_FOUND" };
  const products = new Map(found.map((d) => [d._id, d]));
  const sentBatch = (l: (typeof p.lines)[number]) =>
    l.batches?.find((b) => !!b.batchId)?.batchId ?? null;
  const named = p.lines.flatMap((l) => {
    const id = sentBatch(l);
    return id ? [id] : [];
  });
  const known =
    named.length > 0
      ? await loadBatchesWithTargets(ctx, named)
      : new Map<string, StoredBatch>();
  const customer = p.customerId
    ? await liveParty(ctx, "customer", p.customerId)
    : null;

  const lines = p.lines.map((l, index) => {
    const product = products.get(l.productId) as StoredDoc;
    const factor = l.factor ?? 1;
    const qtyBase = l.qty * factor;
    const sent = sentBatch(l);
    const resolved = sent ? resolveBatchId(sent, known) : null;
    const candidate = resolved ? known.get(resolved) : undefined;
    const batch =
      candidate && candidate.productId === l.productId ? candidate : undefined;
    const unitAmount = noInvoiceUnitPrice(
      batch,
      purchasePriceOf(product),
      factor,
    );
    return {
      itemIndex: index,
      productId: l.productId,
      productName: l.productName,
      productNameBn: l.productNameBn,
      unit: l.unit,
      qty: l.qty,
      factor,
      qtyBase,
      unitAmount,
      amount: lineTotal(unitAmount, l.qty),
      ...(batch ? { batches: [{ batchId: batch._id, qty: qtyBase }] } : {}),
      restock: false,
      discardReason: l.discardReason || NO_INVOICE_DISCARD,
    };
  });
  const total = lines.reduce((n, l) => n + l.amount, 0);
  const split = resolveSplit(total, p, !!customer);
  const party = split.credited > 0 ? customer : null;

  let seq = await allocSeq(
    ctx.db,
    ctx.session,
    ctx.storeId,
    1 + (party ? 2 : 0),
  );
  const doc = {
    _id: p.id,
    storeId: ctx.storeId,
    kind: "sale",
    returnNo: p.returnNo,
    refId: "",
    refNo: "",
    partyId: customer?._id ?? null,
    partyName: customer?.name ?? "",
    lines,
    total,
    cashBack: split.cashBack,
    credited: split.credited,
    settlement: split.credited > 0 ? "credit" : "cash",
    restock: false,
    notes: p.notes,
    noInvoice: true,
    ...(p.exchangeSaleId ? { exchangeSaleId: p.exchangeSaleId } : {}),
    ...stamp(ctx),
    syncSeq: seq++,
  };
  await ctx.db
    .collection<Doc & { storeId: string }>("returns")
    .insertOne(doc, { session: ctx.session });
  const docs: WireChange[] = [wire("returns", doc)];
  if (party)
    docs.push(
      ...(await adjustParty(
        ctx,
        "customer",
        party,
        -split.credited,
        {
          type: "sale_return",
          id: p.id,
          ledgerId: `${p.id}:l`,
          note: p.returnNo,
        },
        seq,
      )),
    );
  await writeAudit(ctx, {
    action: "saleReturn.noInvoice",
    entity: "return",
    entityId: p.id,
    newValue: {
      total,
      notes: p.notes,
      lines: lines.map((l) => ({
        productId: l.productId,
        qtyBase: l.qtyBase,
        batchId: l.batches?.[0]?.batchId ?? null,
        amount: l.amount,
      })),
    },
  });
  return { status: "applied", docs };
}

/**
 * Goods back to the supplier from a purchase. Counted in base units (a box line can send back a
 * strip; free units can go back too). A line of a pharmacy purchase (a batch, or free goods) is
 * worth its share of the line's landed cost (purchaseReturnValue: all returns of a line together
 * give back exactly what it cost) and leaves its batch with that cost, so the batch's average does
 * not move. A grocery return is worked out and stored exactly as before.
 */
export async function purchaseReturnCreate(
  ctx: ServerCtx,
  payload: CommandPayload<"purchaseReturn.create">,
): Promise<ApplyResult> {
  const returns = ctx.db.collection<Doc & { storeId: string }>("returns");
  const existing = await returns.findOne(
    { _id: payload.id },
    { session: ctx.session },
  );
  if (existing) {
    return existing.storeId === ctx.storeId
      ? { status: "applied", docs: [wire("returns", existing)] }
      : { status: "rejected", error: "ID_COLLISION" };
  }
  // A company return made from the builder (plan §9.3): no purchase, each line names its batch.
  if (!payload.purchaseId) return companyReturnCreate(ctx, payload);

  const purchase = await ctx.db
    .collection<{
      _id: string;
      purchaseNo: string;
      supplierId: string | null;
      supplierName: string;
      status?: string;
      items: Array<{
        productId: string;
        qty: number;
        unitCost: number;
        lineTotal?: number;
        factor?: number;
        freeQty?: number;
        batchId?: string | null;
        landed?: number;
      }>;
    }>("purchases")
    .findOne(
      { _id: payload.purchaseId, storeId: ctx.storeId },
      { session: ctx.session },
    );
  if (!purchase) return { status: "rejected", error: "NOT_FOUND" };
  if (purchase.status === "voided")
    return { status: "rejected", error: "PURCHASE_VOIDED" };
  if (
    payload.cashBack === undefined &&
    payload.settlement === "credit" &&
    !purchase.supplierId
  )
    return { status: "rejected", error: "NO_SUPPLIER" };

  // Everything in base units: what came in (paid and free) less what already went back.
  const prior = await returns
    .find(
      {
        storeId: ctx.storeId,
        kind: "purchase",
        refId: purchase._id,
        status: { $ne: "voided" },
      } as never,
      { session: ctx.session },
    )
    .toArray();
  const received = purchase.items.map((item) => ({
    productId: item.productId,
    qty: item.qty + (item.freeQty ?? 0),
    factor: item.factor ?? 1,
  }));
  const returned = returnedQuantities(
    prior as unknown as Array<{ lines: ReturnedLine[] }>,
    received,
  );
  const problem = returnLinesProblem(received, returned, payload.lines);
  if (problem) return { status: "rejected", error: problem };

  // What each line is worth: a pharmacy line its share of the landed cost (from the running total
  // of what went back before), anything else what was paid per unit, as before.
  const running = new Map(returned);
  const p = {
    ...payload,
    lines: payload.lines.map((l) => {
      const item = purchase.items[l.itemIndex];
      const itemFactor = item.factor ?? 1;
      const qtyBase = returnLineBase(l, itemFactor);
      // (A line stored with its landed cost: a pack, free goods or a batch. Same rule as the device
      // and the return screen.)
      const landedLine = item.landed !== undefined;
      // (Whatever value or batch a device sent is never taken: the server works them out. The one
      // exception is the line batch's quarantine twin, where expired goods wait for the company's
      // rep (plan §9.3): they leave from there.)
      const { amount: _sent, batchId: sentBatch, ...line } = l;
      const twin = item.batchId
        ? quarantineBatchId(ctx.storeId, item.productId, item.batchId)
        : null;
      const batchId =
        twin && sentBatch === twin ? twin : (item.batchId ?? null);
      if (!landedLine)
        return { ...line, factor: l.factor ?? itemFactor, qtyBase };
      const before = running.get(l.itemIndex) ?? 0;
      running.set(l.itemIndex, before + qtyBase);
      const amount = purchaseReturnValue(
        item.landed ?? item.lineTotal ?? lineTotal(item.unitCost, item.qty),
        purchaseLineBase(item),
        before,
        qtyBase,
      );
      return {
        ...line,
        factor: l.factor ?? itemFactor,
        qtyBase,
        amount,
        // Per 1 of the unit it went back in.
        unitCost: divRound(amount * 1000, l.qty),
        batchId,
      };
    }),
  };

  const total = returnTotal(p.lines);
  const split = resolveSplit(total, p, !!purchase.supplierId);
  const products = await liveProducts(ctx, [
    ...new Set(p.lines.map((l) => l.productId)),
  ]);
  const stockRows = p.lines
    .map((l, index) => ({ l, index }))
    .filter(({ l }) => products.has(l.productId));
  const deltas = new Map<string, number>();
  for (const { l } of stockRows)
    deltas.set(l.productId, (deltas.get(l.productId) ?? 0) - l.qtyBase);

  // The batch each line leaves, with the value it is worth (a batch merged since: its target).
  let writer: BatchWriter | null = null;
  const leaves = new Map<number, { batchId: string; cost: number }>();
  const batchRows = stockRows.filter(({ l }) => "batchId" in l && !!l.batchId);
  if (batchRows.length > 0) {
    const known = await loadBatches(
      ctx,
      batchRows.map(({ l }) => (l as { batchId: string }).batchId),
    );
    const targets = [...known.values()]
      .map((b) => b.mergedInto)
      .filter((id): id is string => !!id && !known.has(id));
    if (targets.length > 0)
      for (const [id, b] of await loadBatches(ctx, targets)) known.set(id, b);
    writer = new BatchWriter(ctx, known);
    for (const { l, index } of batchRows) {
      const id = resolveBatchId((l as { batchId: string }).batchId, known);
      if (!known.has(id)) continue;
      const cost = (l as { amount: number }).amount;
      writer.move(id, -l.qtyBase, -cost);
      leaves.set(index, { batchId: id, cost });
    }
  }
  const supplier =
    split.credited > 0
      ? await liveParty(ctx, "supplier", purchase.supplierId)
      : null;

  let seq = await allocSeq(
    ctx.db,
    ctx.session,
    ctx.storeId,
    1 +
      stockRows.length +
      (writer?.size ?? 0) +
      deltas.size +
      (supplier ? 2 : 0),
  );
  const docs: WireChange[] = [];
  const doc = {
    _id: p.id,
    storeId: ctx.storeId,
    kind: "purchase",
    returnNo: p.returnNo,
    refId: purchase._id,
    refNo: purchase.purchaseNo,
    partyId: purchase.supplierId,
    partyName: purchase.supplierName,
    lines: p.lines.map((l, index) => {
      const item = purchase.items[l.itemIndex];
      const pharmacy =
        (item?.factor ?? 1) !== 1 || l.factor !== 1 || "amount" in l;
      return {
        itemIndex: l.itemIndex,
        productId: l.productId,
        productName: l.productName,
        productNameBn: l.productNameBn,
        unit: l.unit,
        qty: l.qty,
        unitAmount: l.unitCost,
        // A pharmacy line keeps its level, its base quantity, its batch and what it was worth.
        ...(pharmacy ? { factor: l.factor, qtyBase: l.qtyBase } : {}),
        ...("amount" in l ? { amount: l.amount } : {}),
        ...(leaves.has(index)
          ? { batchId: leaves.get(index)?.batchId }
          : "batchId" in l && l.batchId
            ? { batchId: l.batchId }
            : {}),
        ...(l.reason ? { reason: l.reason } : {}),
      };
    }),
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
  await returns.insertOne(doc, { session: ctx.session });
  docs.push(wire("returns", doc));

  if (stockRows.length > 0) {
    const movements = stockRows.map(({ l, index }) =>
      movementDoc(ctx, {
        id: `${p.id}:m${index}`,
        productId: l.productId,
        type: "purchase_return",
        qtyDelta: -l.qtyBase,
        note: p.returnNo,
        refType: "purchase_return",
        refId: p.id,
        batchId: leaves.get(index)?.batchId ?? null,
        costDelta: leaves.has(index)
          ? -(leaves.get(index)?.cost ?? 0)
          : undefined,
        syncSeq: seq++,
      }),
    );
    await ctx.db
      .collection<StoredMovement>("stockMovements")
      .insertMany(movements, { session: ctx.session });
    for (const m of movements) docs.push(wire("stockMovements", m));
    if (writer) docs.push(...(await writer.write(() => seq++)));
    docs.push(...(await moveProducts(ctx, products, deltas, seq)));
    seq += deltas.size;
  }
  if (supplier) {
    docs.push(
      ...(await adjustParty(
        ctx,
        "supplier",
        supplier,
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
  }
  return { status: "applied", docs };
}

/**
 * A reversal names the same batch (or the batch it has been merged into since: the stock is there
 * now) and takes back the same cost (plan §6.1: voids copy −costDelta).
 */
const reversedBatch = (
  m: StoredMovement,
  batchOf: (m: StoredMovement) => string | null,
) => {
  const batchId = batchOf(m);
  return {
    ...(batchId ? { batchId } : {}),
    ...(typeof m.costDelta === "number" ? { costDelta: -m.costDelta } : {}),
  };
};

/**
 * The batch side of reversing movements: each batch they named (followed into the batch it was
 * merged into, as the device does) gets its quantity and cost back (one read, one write). The
 * writer is null when none named a batch (every grocery document).
 */
async function reverseBatches(
  ctx: ServerCtx,
  movements: StoredMovement[],
): Promise<{
  writer: BatchWriter | null;
  batchOf: (m: StoredMovement) => string | null;
}> {
  const named = movements.filter((m) => !!m.batchId);
  if (named.length === 0) return { writer: null, batchOf: () => null };
  const writer = new BatchWriter(
    ctx,
    await loadBatchesWithTargets(
      ctx,
      named.map((m) => m.batchId as string),
    ),
  );
  const batchOf = (m: StoredMovement) =>
    m.batchId ? resolveBatchId(m.batchId, writer.known) : null;
  for (const m of named) {
    const id = batchOf(m) as string;
    // A batch that is not there any more (never expected): its movement still reverses the stock.
    if (!writer.get(id)) continue;
    writer.move(
      id,
      -m.qtyDelta,
      typeof m.costDelta === "number" ? -m.costDelta : undefined,
    );
  }
  return { writer, batchOf };
}

/**
 * Cancels a return: each stock movement it made is reversed (`<id>:vm<n>`), what it took off a
 * balance (or kept as credit) goes back (`<id>:vl`), and the return is marked cancelled. Cancelling
 * twice changes nothing. Everything comes from the server's own records, never from the device.
 */
export async function returnVoid(
  ctx: ServerCtx,
  p: CommandPayload<"return.void">,
): Promise<ApplyResult> {
  const returns = ctx.db.collection<
    StoredDoc & {
      kind: "sale" | "purchase";
      returnNo: string;
      partyId: string | null;
      total: number;
      cashBack?: number;
      credited?: number;
      settlement?: "cash" | "credit" | "later";
      status?: string;
    }
  >("returns");
  const ret = await returns.findOne(
    { _id: p.id, storeId: ctx.storeId },
    { session: ctx.session },
  );
  // (A settlement is cancelled with purchaseReturn.settleVoid, never as a return.)
  if (!ret || isSettlementDoc(ret))
    return { status: "rejected", error: "NOT_FOUND" };
  if (ret.status === "voided")
    return { status: "applied", docs: [wire("returns", ret)] };
  // A company return that has settlements is fixed by cancelling them first (plan §9.3).
  if (ret.kind === "purchase" && ret.settlement === "later") {
    const settlements = await ctx.db
      .collection<SettlementAmounts & { _id: string }>("returns")
      .find(
        { storeId: ctx.storeId, kind: "settlement", refId: ret._id } as never,
        { session: ctx.session },
      )
      .toArray();
    if (companyReturnState(ret, settlements).activeSettlements > 0)
      return { status: "rejected", error: "HAS_SETTLEMENTS" };
  }

  const own = await ctx.db
    .collection<StoredMovement>("stockMovements")
    .find(
      {
        storeId: ctx.storeId,
        refId: ret._id,
        refType: ret.kind === "sale" ? "sale_return" : "purchase_return",
      } as never,
      { session: ctx.session },
    )
    .toArray();
  const made = own
    .filter((m) => String(m._id).startsWith(`${ret._id}:m`))
    .sort((a, b) => String(a._id).localeCompare(String(b._id)));
  const products = await liveProducts(ctx, [
    ...new Set(made.map((m) => m.productId)),
  ]);
  const undo = made.filter((m) => products.has(m.productId));
  const deltas = new Map<string, number>();
  for (const m of undo)
    deltas.set(m.productId, (deltas.get(m.productId) ?? 0) - m.qtyDelta);
  const { writer, batchOf } = await reverseBatches(ctx, undo);
  const { credited } = returnSplit(ret);
  const partyKind: PartyKind = ret.kind === "sale" ? "customer" : "supplier";
  const party =
    credited > 0 ? await liveParty(ctx, partyKind, ret.partyId) : null;

  let seq = await allocSeq(
    ctx.db,
    ctx.session,
    ctx.storeId,
    1 + undo.length + (writer?.size ?? 0) + deltas.size + (party ? 2 : 0),
  );
  const docs: WireChange[] = [];
  const updated = await returns.findOneAndUpdate(
    { _id: ret._id, storeId: ctx.storeId },
    {
      $inc: { version: 1 },
      $set: {
        status: "voided",
        voidedAt: ctx.opCreatedAt,
        voidReason: p.reason,
        voidedBy: ctx.actorUserId,
        syncSeq: seq++,
        updatedAt: later(ctx.opCreatedAt, ret.updatedAt),
      },
    },
    { returnDocument: "after", session: ctx.session },
  );
  docs.push(wire("returns", updated ?? ret));

  if (undo.length > 0) {
    const movements: StoredMovement[] = undo.map((m) => ({
      _id: `${ret._id}:v${String(m._id).slice(ret._id.length + 1)}`,
      storeId: ctx.storeId,
      productId: m.productId,
      type: m.type,
      qtyDelta: -m.qtyDelta,
      note: ret.returnNo,
      refType: "return_void",
      refId: ret._id,
      ...reversedBatch(m, batchOf),
      ...stamp(ctx),
      syncSeq: seq++,
    }));
    await ctx.db
      .collection<StoredMovement>("stockMovements")
      .insertMany(movements, { session: ctx.session });
    for (const m of movements) docs.push(wire("stockMovements", m));
    if (writer) docs.push(...(await writer.write(() => seq++)));
    docs.push(...(await moveProducts(ctx, products, deltas, seq)));
    seq += deltas.size;
  }
  if (party) {
    docs.push(
      ...(await adjustParty(
        ctx,
        partyKind,
        party,
        credited,
        {
          type: "return_void",
          id: ret._id,
          ledgerId: `${ret._id}:vl`,
          note: ret.returnNo,
        },
        seq,
      )),
    );
  }
  await writeAudit(ctx, {
    action: "return.void",
    entity: "return",
    entityId: ret._id,
    oldValue: { status: "active", total: ret.total },
    newValue: { status: "voided", reason: p.reason },
  });
  return { status: "applied", docs };
}

/**
 * Cancels a purchase: its goods leave stock again (`<id>:vm<n>`), what it put on the supplier's
 * account comes off (`<id>:vl`), the extra kept on their account (`<id>:p`) is cancelled, and the
 * purchase is marked cancelled; the money paid on it counts back on the day it is cancelled. A
 * purchase with returns is refused until they are cancelled (otherwise the goods would come back
 * twice). Everything comes from the server's own records.
 */
export async function purchaseVoid(
  ctx: ServerCtx,
  p: CommandPayload<"purchase.void">,
  /** Called by the settlement a replacement purchase belongs to: the only way it is cancelled. */
  forSettlement = false,
): Promise<ApplyResult> {
  const purchases = ctx.db.collection<
    StoredDoc & {
      purchaseNo: string;
      supplierId: string | null;
      total: number;
      due: number;
      status?: string;
      replacementFor?: string | null;
    }
  >("purchases");
  const purchase = await purchases.findOne(
    { _id: p.purchaseId, storeId: ctx.storeId },
    { session: ctx.session },
  );
  if (!purchase) return { status: "rejected", error: "NOT_FOUND" };
  if (purchase.status === "voided")
    return { status: "applied", docs: [wire("purchases", purchase)] };
  // Goods a company gave for a return go with their settlement (purchaseReturn.settleVoid).
  if (purchase.replacementFor && !forSettlement)
    return { status: "rejected", error: "REPLACEMENT_PURCHASE" };

  const activeReturns = await ctx.db.collection("returns").countDocuments(
    {
      storeId: ctx.storeId,
      kind: "purchase",
      refId: purchase._id,
      status: { $ne: "voided" },
    } as never,
    { session: ctx.session },
  );
  if (activeReturns > 0) return { status: "rejected", error: "HAS_RETURNS" };

  const made = (
    await ctx.db
      .collection<StoredMovement>("stockMovements")
      .find(
        {
          storeId: ctx.storeId,
          refId: purchase._id,
          refType: "purchase",
        } as never,
        { session: ctx.session },
      )
      .toArray()
  )
    // The pool turned into an old-stock batch stays so (as on the device): that stock was on the
    // shelf before the purchase, and the MRP it carries is the one printed on it.
    .filter(
      (m) =>
        String(m._id).startsWith(`${purchase._id}:m`) && m.type !== "transfer",
    )
    .sort((a, b) => String(a._id).localeCompare(String(b._id)));
  const products = await liveProducts(ctx, [
    ...new Set(made.map((m) => m.productId)),
  ]);
  const undo = made.filter((m) => products.has(m.productId));
  const deltas = new Map<string, number>();
  for (const m of undo)
    deltas.set(m.productId, (deltas.get(m.productId) ?? 0) - m.qtyDelta);
  // Its batches lose what it brought in, cost and all (a batch partly sold since goes below zero,
  // and shows among the stock problems).
  const { writer, batchOf } = await reverseBatches(ctx, undo);
  const supplier =
    purchase.due > 0
      ? await liveParty(ctx, "supplier", purchase.supplierId)
      : null;

  let seq = await allocSeq(
    ctx.db,
    ctx.session,
    ctx.storeId,
    1 + undo.length + (writer?.size ?? 0) + deltas.size + (supplier ? 2 : 0),
  );
  const docs: WireChange[] = [];
  const updated = await purchases.findOneAndUpdate(
    { _id: purchase._id, storeId: ctx.storeId },
    {
      $inc: { version: 1 },
      $set: {
        status: "voided",
        voidedAt: ctx.opCreatedAt,
        voidReason: p.reason,
        voidedBy: ctx.actorUserId,
        syncSeq: seq++,
        updatedAt: later(ctx.opCreatedAt, purchase.updatedAt),
      },
    },
    { returnDocument: "after", session: ctx.session },
  );
  docs.push(wire("purchases", updated ?? purchase));

  if (undo.length > 0) {
    const movements: StoredMovement[] = undo.map((m) => ({
      _id: `${purchase._id}:v${String(m._id).slice(purchase._id.length + 1)}`,
      storeId: ctx.storeId,
      productId: m.productId,
      type: "purchase",
      qtyDelta: -m.qtyDelta,
      note: purchase.purchaseNo,
      refType: "purchase_void",
      refId: purchase._id,
      ...reversedBatch(m, batchOf),
      ...stamp(ctx),
      syncSeq: seq++,
    }));
    await ctx.db
      .collection<StoredMovement>("stockMovements")
      .insertMany(movements, { session: ctx.session });
    for (const m of movements) docs.push(wire("stockMovements", m));
    if (writer) docs.push(...(await writer.write(() => seq++)));
    docs.push(...(await moveProducts(ctx, products, deltas, seq)));
    seq += deltas.size;
  }
  if (supplier) {
    docs.push(
      ...(await adjustParty(
        ctx,
        "supplier",
        supplier,
        -purchase.due,
        {
          type: "purchase_void",
          id: purchase._id,
          ledgerId: `${purchase._id}:vl`,
          note: purchase.purchaseNo,
        },
        seq,
      )),
    );
  }
  // The extra kept on the supplier's account goes with the purchase (the purchase is already
  // marked cancelled above, so the payment may go).
  const linked = await ctx.db
    .collection<{ _id: string; status?: string }>("payments")
    .findOne({ _id: `${purchase._id}:p`, storeId: ctx.storeId } as never, {
      session: ctx.session,
      projection: { status: 1 },
    });
  if (linked && linked.status !== "voided") {
    const result = await paymentVoid(ctx, { id: linked._id, reason: p.reason });
    if (result.status === "applied") docs.push(...result.docs);
  }
  await writeAudit(ctx, {
    action: "purchase.void",
    entity: "purchase",
    entityId: purchase._id,
    oldValue: { status: "active", total: purchase.total },
    newValue: { status: "voided", reason: p.reason },
  });
  return { status: "applied", docs };
}
