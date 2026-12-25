import type { SyncCollection } from "@/commands/definitions";
import { pharmacyProductId } from "@/lib/catalog";
import { settlementIds } from "@/lib/company-returns";
import { stockQty } from "@/lib/packs";
import { resolveSplit } from "@/lib/refund";
import { computeTotals, qtyByProduct } from "@/lib/sale-math";
import { derivedSearchFields } from "@/lib/search-fields";
import type { ShortListStatus } from "@/lib/short-list";
import { type CountLineFacts, countDeltas } from "@/lib/stock-count";
import { purchaseTotals } from "@/schemas/purchase";
import { returnTotal } from "@/schemas/return";
import type { WireDoc } from "@/schemas/sync";
import { batchUpdateFields } from "./batch-effects";
import type { StoreDB } from "./db";
import { opOwns } from "./op-records";
import {
  type PurchaseLineEffect,
  purchasePriceChanges,
  purchaseStockIn,
} from "./purchase-effects";
import {
  deviceMaySeePatients,
  noteHiddenPatient,
  rxRecordOnDevice,
} from "./rx-patients";
import {
  shortListChangeFields,
  shortListCloseFields,
} from "./short-list-effects";
import type { Batch, OutboxOp, OutboxStatus, StockMovement } from "./types";

/** Operations whose effect the device still shows but the server has not confirmed. */
const UNCONFIRMED: readonly OutboxStatus[] = ["pending", "syncing", "conflict"];

type Doc = WireDoc & Record<string, unknown>;

/** Re-applies one unconfirmed local operation on top of a server record. */
function overlay(doc: Doc, op: OutboxOp): Doc {
  const payload = op.payload as Record<string, unknown>;
  const bump = { version: doc.version + 1, updatedAt: op.createdAt };
  switch (op.type) {
    case "category.update":
    case "product.update":
      return { ...doc, ...(payload.changes as object), ...bump };
    case "category.delete":
    case "product.delete":
      return { ...doc, deletedAt: op.createdAt, ...bump };
    case "setting.set":
      return { ...doc, value: payload.value, ...bump };
    case "paymentMethod.save":
      return {
        ...doc,
        value: { name: payload.name, removed: payload.removed },
        ...bump,
      };
    case "unit.save":
      return {
        ...doc,
        value: {
          name: payload.name,
          decimals: payload.decimals,
          removed: payload.removed,
        },
        ...bump,
      };
    case "stock.adjust":
      // Stock is the server's sum plus the movements this device has not synced yet.
      return {
        ...doc,
        stock: (doc.stock as number) + (payload.qtyDelta as number),
        ...bump,
      };
    case "stock.opening": {
      // Opening stock: counted now, into the product (its batches are overlaid on their own).
      const lines = payload.lines as Array<{
        productId: string;
        qty: number;
        factor?: number;
      }>;
      const qty = qtyByProduct(lines).get(doc.id);
      if (qty === undefined) return doc;
      return {
        ...doc,
        stock: (doc.stock as number) + qty,
        ...(doc.stockStatus === "uncounted" ? { stockStatus: "tracked" } : {}),
        ...bump,
      };
    }
    case "stock.count": {
      // A count: only the difference from what was expected (its batches are overlaid on their own).
      const lines = payload.lines as CountLineFacts[];
      if (!lines.some((l) => l.productId === doc.id)) return doc;
      const delta = countDeltas(lines)
        .filter((d) => d.productId === doc.id)
        .reduce((sum, d) => sum + d.delta, 0);
      const uncounted = doc.stockStatus === "uncounted";
      return delta !== 0 || uncounted
        ? {
            ...doc,
            stock: (doc.stock as number) + delta,
            ...(uncounted ? { stockStatus: "tracked" } : {}),
            ...bump,
          }
        : doc;
    }
    case "customer.update":
      return { ...doc, ...(payload.changes as object), ...bump };
    case "customer.delete":
      return { ...doc, deletedAt: op.createdAt, ...bump };
    case "supplier.update":
      return { ...doc, ...(payload.changes as object), ...bump };
    case "supplier.delete":
      return { ...doc, deletedAt: op.createdAt, ...bump };
    case "expense.void":
      return { ...doc, status: "voided", voidReason: payload.reason, ...bump };
    case "payment.void": {
      // The payment record is marked cancelled; the person's balance goes back by its amount.
      if (payload.id === doc.id)
        return {
          ...doc,
          status: "voided",
          voidReason: payload.reason,
          ...bump,
        };
      return payload.partyId === doc.id
        ? {
            ...doc,
            balance: (doc.balance as number) + (payload.amount as number),
            ...bump,
          }
        : doc;
    }
    case "party.openingBalance":
      // Like a payment, but in the other direction: only the party's balance changes here.
      return payload.partyId === doc.id
        ? {
            ...doc,
            balance: (doc.balance as number) + (payload.amount as number),
            ...bump,
          }
        : doc;
    case "payment.collect":
    case "payment.pay":
      // Only the party's balance changes; the payment record itself is created by the operation.
      return payload.partyId === doc.id
        ? {
            ...doc,
            balance: (doc.balance as number) - (payload.amount as number),
            ...bump,
          }
        : doc;
    case "shortList.add":
    case "shortList.update":
    case "shortList.close":
      return overlayShortList(doc, op);
    case "purchase.create":
      return overlayPurchase(doc, op);
    case "saleReturn.create":
      return overlayReturn(doc, op, "sale");
    case "purchaseReturn.create":
      return overlayReturn(doc, op, "purchase");
    case "sale.create":
      return overlaySale(doc, op, 1);
    case "sale.void":
      return overlaySale(doc, op, -1);
    case "return.void":
      return overlayReturnVoid(doc, op);
    case "purchase.void":
      return overlayPurchaseVoid(doc, op);
    case "purchaseReturn.settle":
      return overlaySettle(doc, op);
    case "purchaseReturn.settleVoid":
      return overlaySettleVoid(doc, op);
    case "medicine.update":
      return overlayMedicineUpdate(doc, op);
    case "product.rebase":
      return overlayRebase(doc, op);
    default:
      return doc; // creates: the server already has the record
  }
}

/**
 * A sale (sign +1) or its cancellation (sign −1) touches several records. Replay the part that
 * concerns this one: the product's stock, the customer's balance, or the sale's own status.
 * A sale line moves `qty × factor` base units (see stockQty); a cancellation's lines are already
 * in base units.
 */
function overlaySale(doc: Doc, op: OutboxOp, sign: 1 | -1): Doc {
  const p = op.payload as {
    id?: string;
    saleId?: string;
    customerId: string | null;
    due?: number;
    voidPayment?: boolean;
    paymentAmount?: number;
    lines: Array<{ productId: string; qty: number; factor?: number }>;
    discount?: number;
    tendered?: number;
    creditUsed?: number;
    toAccount?: number;
    rounding?: number;
    taxInclusive?: boolean;
  };
  const bump = { version: doc.version + 1, updatedAt: op.createdAt };
  const qty = qtyByProduct(p.lines).get(doc.id);
  if (qty !== undefined)
    return { ...doc, stock: (doc.stock as number) - sign * qty, ...bump };

  if (p.customerId === doc.id) {
    // What the sale puts on the balance: its due plus the store credit it uses up (a cancellation
    // carries that same figure as `due`).
    const t =
      sign === 1
        ? computeTotals(
            p.lines as never,
            p.discount ?? 0,
            p.tendered ?? 0,
            p.creditUsed ?? 0,
            p.rounding ?? 0,
            p.taxInclusive ?? true,
          )
        : null;
    // (The extra kept on the account comes off the balance too: it can leave an advance.)
    const due = t ? t.due + t.creditUsed - (p.toAccount ?? 0) : (p.due ?? 0);
    // A cancellation that also cancels the kept-on-account payment puts that money back as owed.
    const back = sign === -1 && p.voidPayment ? (p.paymentAmount ?? 0) : 0;
    const delta = sign * due + back;
    return delta !== 0
      ? { ...doc, balance: (doc.balance as number) + delta, ...bump }
      : doc;
  }
  if (sign === -1 && p.saleId === doc.id)
    return { ...doc, status: "voided", voidedAt: op.createdAt, ...bump };
  if (sign === -1 && p.voidPayment && doc.id === `${p.saleId}:p`)
    return { ...doc, status: "voided", voidedAt: op.createdAt, ...bump };
  return doc;
}

/**
 * A purchase brings stock in, paid and free, in base units (and may reprice the product: per base
 * unit from its landed cost, and its printed MRP), and may add to what we owe the supplier. The same
 * rules as the device handler (src/db/local/purchase-effects.ts).
 */
function overlayPurchase(doc: Doc, op: OutboxOp): Doc {
  const p = op.payload as {
    supplierId: string | null;
    lines: PurchaseLineEffect[];
    discount: number;
    paid: number;
    toAccount?: number;
    updateCosts: boolean;
    extraCost?: number;
    moveBonusValue?: boolean;
  };
  const bump = { version: doc.version + 1, updatedAt: op.createdAt };
  // Absent on older purchases (and every grocery one): no extra cost, bonus value not moved.
  const extraCost = p.extraCost ?? 0;
  const qty = purchaseStockIn(p.lines).get(doc.id);
  if (qty !== undefined) {
    const changes = p.updateCosts
      ? (purchasePriceChanges(p.lines, p.discount, extraCost, {
          moveBonusValue: p.moveBonusValue === true,
        }).get(doc.id) ?? {})
      : {};
    return {
      ...doc,
      stock: (doc.stock as number) + qty,
      ...changes,
      ...(doc.stockStatus === "uncounted" ? { stockStatus: "tracked" } : {}),
      ...bump,
    };
  }
  if (p.supplierId === doc.id) {
    // (The extra kept on the account comes off what we owe too: it can leave an advance.)
    const { due } = purchaseTotals(p.lines, p.discount, p.paid, extraCost);
    const change = due - (p.toAccount ?? 0);
    return change !== 0
      ? { ...doc, balance: (doc.balance as number) + change, ...bump }
      : doc;
  }
  return doc;
}

/**
 * The short list ("ঘাটতি খাতা", pharmacy). An added row is the server's once it has it (a create);
 * its advance is the customer's deposit, so their balance goes down by it, like `payment.collect`
 * (the payment `${id}:adv` itself is created by the operation). An edit replays its changes, and a
 * close marks the rows still wanted "done". The same rules as the device handler
 * (src/commands/local/short-list.ts).
 */
function overlayShortList(doc: Doc, op: OutboxOp): Doc {
  const bump = { version: doc.version + 1, updatedAt: op.createdAt };
  switch (op.type) {
    case "shortList.add": {
      const p = op.payload as { customerId?: string | null; advance?: number };
      const advance = p.advance ?? 0;
      return advance > 0 && p.customerId === doc.id
        ? { ...doc, balance: (doc.balance as number) - advance, ...bump }
        : doc;
    }
    case "shortList.update": {
      const p = op.payload as { id: string; changes: Record<string, unknown> };
      if (p.id !== doc.id) return doc;
      return {
        ...doc,
        ...shortListChangeFields(
          doc.status as ShortListStatus,
          p.changes,
          op.createdAt,
        ),
        ...bump,
      };
    }
    case "shortList.close": {
      const p = op.payload as { ids: string[]; purchaseId?: string | null };
      if (!p.ids.includes(doc.id) || doc.status === "done") return doc;
      return {
        ...doc,
        ...shortListCloseFields(p.purchaseId ?? null, op.createdAt),
        ...bump,
      };
    }
    default:
      return doc;
  }
}

/** A return puts goods back (sales) or sends them back (purchases), and may settle against the balance. */
function overlayReturn(doc: Doc, op: OutboxOp, kind: "sale" | "purchase"): Doc {
  const p = op.payload as {
    customerId?: string | null;
    supplierId?: string | null;
    lines: Array<{
      productId: string;
      qty: number;
      /** A sale return line's level and the base units it brings back (absent: factor 1). */
      factor?: number;
      qtyBase?: number;
      unitPrice?: number;
      unitCost?: number;
      amount?: number;
      /** A sale return line put back on the shelf (absent: the return's own `restock`). */
      restock?: boolean;
    }>;
    /** How much is handed back in cash; the rest comes off the balance. */
    cashBack?: number;
    /** "later" (a company return): goods out now, no money (its settlements bring it). */
    settlement?: "cash" | "credit" | "later";
    restock?: boolean;
  };
  const bump = { version: doc.version + 1, updatedAt: op.createdAt };
  // Stock moves in base units (4 tablets back from a strip line are 4 tablets, not 4 strips).
  const base = (lines: typeof p.lines) =>
    qtyByProduct(
      lines.map((l) => ({
        productId: l.productId,
        qty: l.qtyBase ?? stockQty(l),
      })),
    ).get(doc.id);
  if (p.lines.some((l) => l.productId === doc.id)) {
    if (kind === "sale") {
      // Only the lines put back on the shelf.
      const qty = base(p.lines.filter((l) => l.restock ?? p.restock));
      return qty !== undefined
        ? { ...doc, stock: (doc.stock as number) + qty, ...bump }
        : doc;
    }
    return {
      ...doc,
      stock: (doc.stock as number) - (base(p.lines) ?? 0),
      ...bump,
    };
  }
  const partyId = kind === "sale" ? p.customerId : p.supplierId;
  if (partyId === doc.id) {
    // Only the credited part (off what is owed, or kept as credit) moves the balance.
    const { credited } = resolveSplit(returnTotal(p.lines), p, true);
    if (credited > 0)
      return {
        ...doc,
        balance: (doc.balance as number) - credited,
        ...bump,
      };
  }
  return doc;
}

/** A cancelled return: its stock change and its credit are undone, and it is marked cancelled. */
function overlayReturnVoid(doc: Doc, op: OutboxOp): Doc {
  const p = op.payload as {
    id: string;
    reason?: string;
    partyId?: string | null;
    credited?: number;
    stock?: Array<{ productId: string; qty: number }>;
  };
  const bump = { version: doc.version + 1, updatedAt: op.createdAt };
  if (doc.id === p.id)
    return {
      ...doc,
      status: "voided",
      voidedAt: op.createdAt,
      voidReason: p.reason,
      ...bump,
    };
  const change = (p.stock ?? [])
    .filter((s) => s.productId === doc.id)
    .reduce((sum, s) => sum + s.qty, 0);
  if (change !== 0)
    return { ...doc, stock: (doc.stock as number) - change, ...bump };
  if (p.partyId && p.partyId === doc.id && (p.credited ?? 0) > 0)
    return {
      ...doc,
      balance: (doc.balance as number) + (p.credited ?? 0),
      ...bump,
    };
  return doc;
}

/** A cancelled purchase: goods out, the supplier's account back, its kept-on-account payment cancelled. */
function overlayPurchaseVoid(doc: Doc, op: OutboxOp): Doc {
  const p = op.payload as {
    purchaseId: string;
    reason?: string;
    supplierId?: string | null;
    due?: number;
    paymentAmount?: number;
    lines?: Array<{ productId: string; qty: number }>;
  };
  const bump = { version: doc.version + 1, updatedAt: op.createdAt };
  if (doc.id === p.purchaseId)
    return {
      ...doc,
      status: "voided",
      voidedAt: op.createdAt,
      voidReason: p.reason,
      ...bump,
    };
  if (doc.id === `${p.purchaseId}:p` && (p.paymentAmount ?? 0) > 0)
    return { ...doc, status: "voided", voidedAt: op.createdAt, ...bump };
  const qty = qtyByProduct(p.lines ?? []).get(doc.id);
  if (qty !== undefined)
    return { ...doc, stock: (doc.stock as number) - qty, ...bump };
  if (p.supplierId && p.supplierId === doc.id) {
    // The purchase's due comes off; the cancelled extra payment puts back what it had taken off.
    const change = -(p.due ?? 0) + (p.paymentAmount ?? 0);
    return change !== 0
      ? { ...doc, balance: (doc.balance as number) + change, ...bump }
      : doc;
  }
  return doc;
}

/**
 * A company return's settlement (plan §9.3): what it credits comes off the supplier's account, and
 * replacement goods come into stock, free. The settlement and its replacement purchase are created
 * by the operation, the return it settles does not change (its status is derived), and the batches
 * are overlaid from their movements.
 */
function overlaySettle(doc: Doc, op: OutboxOp): Doc {
  const p = op.payload as {
    supplierId?: string | null;
    credited: number;
    replacement?: { lines: PurchaseLineEffect[] };
  };
  const bump = { version: doc.version + 1, updatedAt: op.createdAt };
  if (p.supplierId === doc.id)
    return p.credited > 0
      ? { ...doc, balance: (doc.balance as number) - p.credited, ...bump }
      : doc;
  const qty = purchaseStockIn(
    (p.replacement?.lines ?? []).map((l) => ({ ...l, qty: 0 })),
  ).get(doc.id);
  return qty !== undefined
    ? {
        ...doc,
        stock: (doc.stock as number) + qty,
        ...(doc.stockStatus === "uncounted" ? { stockStatus: "tracked" } : {}),
        ...bump,
      }
    : doc;
}

/** A cancelled settlement: it and its replacement purchase marked so, the goods and credit back. */
function overlaySettleVoid(doc: Doc, op: OutboxOp): Doc {
  const p = op.payload as {
    settleId: string;
    reason?: string;
    supplierId?: string | null;
    credited?: number;
    lines?: Array<{ productId: string; qty: number }>;
  };
  const bump = { version: doc.version + 1, updatedAt: op.createdAt };
  if (doc.id === p.settleId || doc.id === settlementIds.purchase(p.settleId))
    return {
      ...doc,
      status: "voided",
      voidedAt: op.createdAt,
      voidReason: p.reason,
      ...bump,
    };
  if (p.supplierId && p.supplierId === doc.id)
    return (p.credited ?? 0) > 0
      ? {
          ...doc,
          balance: (doc.balance as number) + (p.credited ?? 0),
          ...bump,
        }
      : doc;
  // (Its lines are in base units already.)
  const qty = qtyByProduct(p.lines ?? []).get(doc.id);
  return qty !== undefined
    ? { ...doc, stock: (doc.stock as number) - qty, ...bump }
    : doc;
}

/**
 * A medicine edit touches two records: the product (`changes`) and its pharmacy record
 * (`pharmacy`, `${id}:ph`), each by its own id. (medicine.create and medicine.quickAdd create
 * both: the server has them only once it applied the operation, so nothing is replayed.)
 */
function overlayMedicineUpdate(doc: Doc, op: OutboxOp): Doc {
  const p = op.payload as {
    id: string;
    changes?: Record<string, unknown>;
    pharmacy?: Record<string, unknown>;
  };
  const bump = { version: doc.version + 1, updatedAt: op.createdAt };
  if (doc.id === p.id && p.changes) return { ...doc, ...p.changes, ...bump };
  if (doc.id === pharmacyProductId(p.id) && p.pharmacy)
    return { ...doc, ...p.pharmacy, ...bump };
  return doc;
}

/**
 * A rebase: the old product's stock leaves (`qty`, what this device moved) and it is replaced and
 * hidden. The new product is created by the operation (nothing to replay).
 */
function overlayRebase(doc: Doc, op: OutboxOp): Doc {
  const p = op.payload as {
    fromId: string;
    newProduct: { id: string };
    qty?: number;
  };
  if (doc.id !== p.fromId) return doc;
  return {
    ...doc,
    stock: (doc.stock as number) - (p.qty ?? 0),
    replacedBy: p.newProduct.id,
    isActive: false,
    version: doc.version + 1,
    updatedAt: op.createdAt,
  };
}

/**
 * A batch, with an unconfirmed operation replayed on top: the stock and cost this device's own
 * movements for it moved (`moves`: the movements the operation wrote that name this batch, the same
 * records undo would take back), and what the operation changed on the batch itself (an edit, a
 * merge). So a pull never makes an unsynced sale, purchase or transfer vanish from a batch.
 */
export function overlayBatch(
  doc: Doc,
  op: OutboxOp,
  moves: readonly Pick<StockMovement, "qtyDelta" | "costDelta">[],
): Doc {
  const payload = op.payload as Record<string, unknown>;
  let next = doc;
  let changed = false;
  if (moves.length > 0) {
    let qty = 0;
    let cost = 0;
    let costQty = 0;
    for (const m of moves) {
      qty += m.qtyDelta;
      if (m.costDelta !== undefined) {
        cost += m.costDelta;
        costQty += m.qtyDelta;
      }
    }
    next = {
      ...next,
      qty: Number(next.qty ?? 0) + qty,
      costTotal: Number(next.costTotal ?? 0) + cost,
      costQty: Number(next.costQty ?? 0) + costQty,
    };
    changed = true;
  }
  if (op.type === "batch.update" && payload.batchId === doc.id) {
    next = {
      ...next,
      ...batchUpdateFields(
        next as unknown as Batch,
        payload.changes as never,
        op.createdAt,
      ),
    };
    changed = true;
  }
  if (op.type === "batch.merge" && payload.fromBatchId === doc.id) {
    next = { ...next, status: "merged", mergedInto: payload.toBatchId };
    changed = true;
  }
  return changed
    ? { ...next, version: doc.version + 1, updatedAt: op.createdAt }
    : doc;
}

/** Fields that exist only on this device (never synced), derived from the synced ones. */
export function withLocalFields(collection: SyncCollection, doc: Doc): Doc {
  switch (collection) {
    case "products":
    case "customers":
    case "suppliers":
    case "sales":
    case "purchases":
      return { ...doc, ...derivedSearchFields(collection, doc) };
    default:
      return doc;
  }
}

/**
 * Writes server records into the device database WITHOUT losing local edits that have not synced.
 *
 * For each record: take the server's state, then replay every unconfirmed local operation on top.
 * So a pull that arrives while the cashier has unsynced edits never makes their change vanish,
 * and the version counter stays "server version + edits still in the queue".
 *
 * Must run inside a transaction that includes the target table and `outbox`.
 */
export async function applyServerDocs(
  db: StoreDB,
  collection: SyncCollection,
  docs: WireDoc[],
): Promise<void> {
  if (docs.length === 0) return;
  const table = db.table(collection);

  for (const incoming of docs) {
    const local = await table.get(incoming.id);
    // Older than what we already have (e.g. a duplicate delivery): ignore.
    if (local?.syncSeq !== undefined && incoming.syncSeq < local.syncSeq)
      continue;

    const unconfirmed = await db.outbox
      .where("entityIds")
      .equals(incoming.id)
      .filter((op) => UNCONFIRMED.includes(op.status))
      .sortBy("seq");

    let merged: Doc;
    if (collection === "batches") {
      // A batch's stock and cost: the server's, plus this device's movements not confirmed yet.
      const local = unconfirmed.length
        ? await db.stockMovements.where("batchId").equals(incoming.id).toArray()
        : [];
      merged = unconfirmed.reduce<Doc>(
        (doc, op) =>
          overlayBatch(
            doc,
            op,
            local.filter((m) => opOwns(op, m.id)),
          ),
        incoming as Doc,
      );
    } else
      merged = unconfirmed.reduce<Doc>(
        (doc, op) => overlay(doc, op),
        incoming as Doc,
      );
    let record = withLocalFields(collection, merged);
    if (collection === "rxRecords") {
      // Patients follow the person working on this device now (src/db/local/rx-patients.ts).
      record = rxRecordOnDevice(record, local, deviceMaySeePatients());
      if (record.patientHidden) await noteHiddenPatient(db);
    }
    if (collection === "sales") {
      // The server keeps a sale's lines inside the sale; on the device they are their own table.
      const { items, ...sale } = record as Doc & {
        items?: Array<Record<string, unknown>>;
      };
      await table.put(sale);
      if (items?.length) {
        await db.saleItems.bulkPut(
          items.map((item) => ({
            ...item,
            saleId: sale.id,
            createdAt: sale.createdAt,
          })) as never,
        );
      }
    } else if (collection === "purchases") {
      const { items, ...purchase } = record as Doc & {
        items?: Array<Record<string, unknown>>;
      };
      await table.put(purchase);
      if (items?.length) {
        await db.purchaseItems.bulkPut(
          items.map((item) => ({
            ...item,
            purchaseId: purchase.id,
            createdAt: purchase.createdAt,
          })) as never,
        );
      }
    } else {
      await table.put(record);
    }
  }
}
