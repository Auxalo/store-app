import { type CommandPayload, OP_SCHEMA_VERSION } from "@/commands/definitions";
import { divRound } from "@/lib/money";
import { lineTotal } from "@/lib/qty";
import {
  type ReturnedLine,
  refundAmounts,
  resolveSplit,
  returnedQuantities,
  returnLineBase,
  returnLinesProblem,
  returnSplit,
} from "@/lib/refund";
import { qtyByProduct, saleIdOfPayment } from "@/lib/sale-math";
import { derivedSearchFields } from "@/lib/search-fields";
import { purchaseTotals } from "@/schemas/purchase";
import { returnTotal } from "@/schemas/return";
import type { WireChange } from "@/schemas/sync";
import { writeAudit } from "../audit";
import { allocSeq } from "../sync/txn";
import { type StoredDoc, toWire } from "./master-data";
import type { StoredMovement } from "./products";
import type { ApplyResult, ServerCtx } from "./types";

type Doc = Record<string, unknown> & { _id: string };

const wire = (
  collection: WireChange["collection"],
  doc: unknown,
): WireChange => ({
  collection,
  doc: toWire(doc as StoredDoc),
});
const later = (a: string, b: string) => (a > b ? a : b);
const stamp = (ctx: ServerCtx) => ({
  createdAt: ctx.opCreatedAt,
  updatedAt: ctx.opCreatedAt,
  createdBy: ctx.actorUserId,
  deviceId: ctx.deviceId,
  version: 1,
});

async function liveProducts(ctx: ServerCtx, ids: string[]) {
  const found = await ctx.db
    .collection<StoredDoc>("products")
    .find(
      { _id: { $in: ids }, storeId: ctx.storeId, deletedAt: null },
      { session: ctx.session },
    )
    .toArray();
  return new Map(found.map((p) => [p._id, p]));
}

type PartyKind = "customer" | "supplier";
const PARTY_COLLECTION = {
  customer: "customers",
  supplier: "suppliers",
} as const;

async function liveParty(ctx: ServerCtx, kind: PartyKind, id: string | null) {
  if (!id) return null;
  return ctx.db
    .collection<StoredDoc & { name: string }>(PARTY_COLLECTION[kind])
    .findOne(
      { _id: id, storeId: ctx.storeId, deletedAt: null },
      { session: ctx.session },
    );
}

/** Moves a party's balance and writes its ledger entry. Uses two sequence numbers, starting at `seq`. */
async function adjustParty(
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

function movementsFor(
  ctx: ServerCtx,
  docId: string,
  type: string,
  refType: string,
  note: string,
  rows: Array<{ index: number; productId: string; delta: number }>,
  firstSeq: number,
): StoredMovement[] {
  return rows.map((r, n) => ({
    _id: `${docId}:m${r.index}`,
    storeId: ctx.storeId,
    productId: r.productId,
    type,
    qtyDelta: r.delta,
    note,
    refType,
    refId: docId,
    ...stamp(ctx),
    syncSeq: firstSeq + n,
  }));
}

/** Applies stock changes (already summed per product) and returns the updated product documents. */
async function moveProducts(
  ctx: ServerCtx,
  products: Map<string, StoredDoc>,
  deltas: Map<string, number>,
  firstSeq: number,
  newCost?: Map<string, number>,
): Promise<WireChange[]> {
  const docs: WireChange[] = [];
  let seq = firstSeq;
  for (const [productId, delta] of deltas) {
    const product = products.get(productId) as StoredDoc;
    const cost = newCost?.get(productId);
    const costChanged = cost !== undefined && cost !== product.purchasePrice;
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

  const totals = purchaseTotals(p.lines, p.discount, p.paid);
  const products = await liveProducts(ctx, [
    ...new Set(p.lines.map((l) => l.productId)),
  ]);
  const stockRows = p.lines
    .map((l, index) => ({ index, productId: l.productId, delta: l.qty }))
    .filter((r) => products.has(r.productId));
  const deltas = qtyByProduct(
    stockRows.map((r) => ({ productId: r.productId, qty: r.delta })),
  );
  const supplier =
    totals.due > 0 ? await liveParty(ctx, "supplier", p.supplierId) : null;
  // Paid beyond the total can stay on the supplier's account: never more than that extra.
  const toAccount =
    p.toAccount > 0 && (await liveParty(ctx, "supplier", p.supplierId))
      ? Math.min(p.toAccount, Math.max(0, p.paid - totals.paid))
      : 0;

  let seq = await allocSeq(
    ctx.db,
    ctx.session,
    ctx.storeId,
    1 + stockRows.length + deltas.size + (supplier ? 2 : 0),
  );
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
    itemCount: p.lines.length,
    items: p.lines.map((l, index) => ({
      id: `${p.id}:i${index}`,
      productId: l.productId,
      productName: l.productName,
      productNameBn: l.productNameBn,
      unit: l.unit,
      qty: l.qty,
      unitCost: l.unitCost,
      discount: l.discount,
      lineTotal: Math.max(0, lineTotal(l.unitCost, l.qty) - l.discount),
    })),
    ...stamp(ctx),
    deletedAt: null,
    syncSeq: seq++,
  };
  await purchases.insertOne(purchase, { session: ctx.session });
  docs.push(wire("purchases", purchase));

  if (stockRows.length > 0) {
    const movements = movementsFor(
      ctx,
      p.id,
      "purchase",
      "purchase",
      p.purchaseNo,
      stockRows,
      seq,
    );
    seq += movements.length;
    await ctx.db
      .collection<StoredMovement>("stockMovements")
      .insertMany(movements, { session: ctx.session });
    for (const m of movements) docs.push(wire("stockMovements", m));
  }
  if (deltas.size > 0) {
    const newCost = p.updateCosts
      ? new Map(
          p.lines
            .filter((l) => l.unitCost > 0)
            .map((l) => [l.productId, l.unitCost]),
        )
      : undefined;
    docs.push(...(await moveProducts(ctx, products, deltas, seq, newCost)));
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

/**
 * Rejects a purchase return that would send back more than was bought, counting earlier returns
 * too. (A sale return counts in base units instead: see saleReturnCreate.)
 */
async function returnProblem(
  ctx: ServerCtx,
  kind: "sale" | "purchase",
  refId: string,
  original: Array<{ productId: string; qty: number }>,
  lines: Array<{ itemIndex: number; productId: string; qty: number }>,
): Promise<{ problem: string | null; returned: Map<number, number> }> {
  const prior = await ctx.db
    .collection<{ lines: Array<{ itemIndex: number; qty: number }> }>("returns")
    .find(
      { storeId: ctx.storeId, kind, refId, status: { $ne: "voided" } } as never,
      { session: ctx.session },
    )
    .toArray();
  const returned = new Map<number, number>();
  for (const r of prior)
    for (const l of r.lines)
      returned.set(l.itemIndex, (returned.get(l.itemIndex) ?? 0) + l.qty);

  const asked = new Map<number, number>();
  for (const line of lines) {
    const item = original[line.itemIndex];
    if (!item || item.productId !== line.productId)
      return { problem: "INVALID_LINE", returned };
    asked.set(line.itemIndex, (asked.get(line.itemIndex) ?? 0) + line.qty);
  }
  for (const [index, qty] of asked) {
    if (qty > original[index].qty - (returned.get(index) ?? 0))
      return { problem: "RETURN_TOO_MUCH", returned };
  }
  return { problem: null, returned };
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
  const products = p.restock
    ? await liveProducts(ctx, [...new Set(p.lines.map((l) => l.productId))])
    : new Map<string, StoredDoc>();
  const stockRows = p.lines
    .map((l, index) => ({ index, productId: l.productId, delta: l.qtyBase }))
    .filter((r) => products.has(r.productId));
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
    1 + stockRows.length + deltas.size + (customer ? 2 : 0),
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
    lines: p.lines.map((l) => ({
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
    })),
    total,
    cashBack: split.cashBack,
    credited: split.credited,
    settlement: split.credited > 0 ? "credit" : "cash",
    restock: p.restock,
    notes: p.notes,
    ...stamp(ctx),
    syncSeq: seq++,
  };
  await returns.insertOne(doc, { session: ctx.session });
  docs.push(wire("returns", doc));

  if (stockRows.length > 0) {
    const movements = movementsFor(
      ctx,
      p.id,
      "sale_return",
      "sale_return",
      p.returnNo,
      stockRows,
      seq,
    );
    seq += movements.length;
    await ctx.db
      .collection<StoredMovement>("stockMovements")
      .insertMany(movements, { session: ctx.session });
    for (const m of movements) docs.push(wire("stockMovements", m));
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

export async function purchaseReturnCreate(
  ctx: ServerCtx,
  p: CommandPayload<"purchaseReturn.create">,
): Promise<ApplyResult> {
  const returns = ctx.db.collection<Doc & { storeId: string }>("returns");
  const existing = await returns.findOne(
    { _id: p.id },
    { session: ctx.session },
  );
  if (existing) {
    return existing.storeId === ctx.storeId
      ? { status: "applied", docs: [wire("returns", existing)] }
      : { status: "rejected", error: "ID_COLLISION" };
  }

  const purchase = await ctx.db
    .collection<{
      _id: string;
      purchaseNo: string;
      supplierId: string | null;
      supplierName: string;
      status?: string;
      items: Array<{ productId: string; qty: number }>;
    }>("purchases")
    .findOne(
      { _id: p.purchaseId, storeId: ctx.storeId },
      { session: ctx.session },
    );
  if (!purchase) return { status: "rejected", error: "NOT_FOUND" };
  if (purchase.status === "voided")
    return { status: "rejected", error: "PURCHASE_VOIDED" };
  if (
    p.cashBack === undefined &&
    p.settlement === "credit" &&
    !purchase.supplierId
  )
    return { status: "rejected", error: "NO_SUPPLIER" };
  const { problem } = await returnProblem(
    ctx,
    "purchase",
    purchase._id,
    purchase.items,
    p.lines,
  );
  if (problem) return { status: "rejected", error: problem };

  const total = returnTotal(p.lines);
  const split = resolveSplit(total, p, !!purchase.supplierId);
  const products = await liveProducts(ctx, [
    ...new Set(p.lines.map((l) => l.productId)),
  ]);
  const stockRows = p.lines
    .map((l, index) => ({ index, productId: l.productId, delta: -l.qty }))
    .filter((r) => products.has(r.productId));
  const deltas = new Map<string, number>();
  for (const r of stockRows)
    deltas.set(r.productId, (deltas.get(r.productId) ?? 0) + r.delta);
  const supplier =
    split.credited > 0
      ? await liveParty(ctx, "supplier", purchase.supplierId)
      : null;

  let seq = await allocSeq(
    ctx.db,
    ctx.session,
    ctx.storeId,
    1 + stockRows.length + deltas.size + (supplier ? 2 : 0),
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
    lines: p.lines.map((l) => ({
      itemIndex: l.itemIndex,
      productId: l.productId,
      productName: l.productName,
      productNameBn: l.productNameBn,
      unit: l.unit,
      qty: l.qty,
      unitAmount: l.unitCost,
    })),
    total,
    cashBack: split.cashBack,
    credited: split.credited,
    settlement: split.credited > 0 ? "credit" : "cash",
    restock: false,
    notes: p.notes,
    ...stamp(ctx),
    syncSeq: seq++,
  };
  await returns.insertOne(doc, { session: ctx.session });
  docs.push(wire("returns", doc));

  if (stockRows.length > 0) {
    const movements = movementsFor(
      ctx,
      p.id,
      "purchase_return",
      "purchase_return",
      p.returnNo,
      stockRows,
      seq,
    );
    seq += movements.length;
    await ctx.db
      .collection<StoredMovement>("stockMovements")
      .insertMany(movements, { session: ctx.session });
    for (const m of movements) docs.push(wire("stockMovements", m));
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
      settlement?: "cash" | "credit";
      status?: string;
    }
  >("returns");
  const ret = await returns.findOne(
    { _id: p.id, storeId: ctx.storeId },
    { session: ctx.session },
  );
  if (!ret) return { status: "rejected", error: "NOT_FOUND" };
  if (ret.status === "voided")
    return { status: "applied", docs: [wire("returns", ret)] };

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
  const { credited } = returnSplit(ret);
  const partyKind: PartyKind = ret.kind === "sale" ? "customer" : "supplier";
  const party =
    credited > 0 ? await liveParty(ctx, partyKind, ret.partyId) : null;

  let seq = await allocSeq(
    ctx.db,
    ctx.session,
    ctx.storeId,
    1 + undo.length + deltas.size + (party ? 2 : 0),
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
      ...stamp(ctx),
      syncSeq: seq++,
    }));
    await ctx.db
      .collection<StoredMovement>("stockMovements")
      .insertMany(movements, { session: ctx.session });
    for (const m of movements) docs.push(wire("stockMovements", m));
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
): Promise<ApplyResult> {
  const purchases = ctx.db.collection<
    StoredDoc & {
      purchaseNo: string;
      supplierId: string | null;
      total: number;
      due: number;
      status?: string;
    }
  >("purchases");
  const purchase = await purchases.findOne(
    { _id: p.purchaseId, storeId: ctx.storeId },
    { session: ctx.session },
  );
  if (!purchase) return { status: "rejected", error: "NOT_FOUND" };
  if (purchase.status === "voided")
    return { status: "applied", docs: [wire("purchases", purchase)] };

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
    .filter((m) => String(m._id).startsWith(`${purchase._id}:m`))
    .sort((a, b) => String(a._id).localeCompare(String(b._id)));
  const products = await liveProducts(ctx, [
    ...new Set(made.map((m) => m.productId)),
  ]);
  const undo = made.filter((m) => products.has(m.productId));
  const deltas = new Map<string, number>();
  for (const m of undo)
    deltas.set(m.productId, (deltas.get(m.productId) ?? 0) - m.qtyDelta);
  const supplier =
    purchase.due > 0
      ? await liveParty(ctx, "supplier", purchase.supplierId)
      : null;

  let seq = await allocSeq(
    ctx.db,
    ctx.session,
    ctx.storeId,
    1 + undo.length + deltas.size + (supplier ? 2 : 0),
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
      ...stamp(ctx),
      syncSeq: seq++,
    }));
    await ctx.db
      .collection<StoredMovement>("stockMovements")
      .insertMany(movements, { session: ctx.session });
    for (const m of movements) docs.push(wire("stockMovements", m));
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
