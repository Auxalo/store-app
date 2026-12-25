import type { StoreDB } from "@/db/local/db";
import { opOwns } from "@/db/local/op-records";
import type { OutboxOp } from "@/db/local/types";
import { pharmacyProductId } from "@/lib/catalog";
import { settlementIds } from "@/lib/company-returns";
import { rxRecordId } from "@/lib/rx";
import { shortListAdvanceId } from "@/lib/short-list";

/**
 * When the server refuses an operation (or the person discards it), the device must go back to
 * what it showed before that operation: not only the record the operation created, but also what
 * it did to other records on the same device:
 *   - the stock movements and ledger entries it wrote,
 *   - the product stock, the batches (stock, cost and costed stock) and the customer or supplier
 *     balance those moved; a batch it made that nothing else uses is removed,
 *   - the lines of a sale or purchase, a payment record, and the prescription a sale captured
 *     (`<id>:rx`, pharmacy: a refused sale must not leave its Rx to block the next one),
 *   - a sale's "voided" mark,
 *   - a company return's settlement: its replacement purchase (`<id>:pu`) and lines, and a
 *     cancelled settlement's own marks (Phase 4).
 *
 * A command names the records it writes after its own id ("<id>:m0", "<id>:l", "<id>:i0"; a
 * cancellation uses "<id>:vm0" and "<id>:vl"), so they can be found again. Each number is moved back
 * by exactly what the removed records had moved it, which stays right whatever else is queued.
 *
 * Must run inside a transaction that includes every table.
 */
const HAS_EFFECTS = new Set([
  "stock.adjust",
  "stock.opening",
  "batch.transfer",
  "batch.merge",
  "sale.create",
  "sale.void",
  "saleReturn.create",
  "purchaseReturn.create",
  "purchase.create",
  "payment.collect",
  "payment.pay",
  "payment.void",
  "party.openingBalance",
  "return.void",
  "purchase.void",
  // Pharmacy (Phase 1C): a medicine added with stock on the shelf (`${id}:m0`), and a rebase
  // (`${id}:out` / `${id}:in`).
  "medicine.create",
  "medicine.quickAdd",
  "product.rebase",
  // Pharmacy (Phase 3): a short-list row's advance, a customer payment `${id}:adv` (its ledger
  // entry `${id}:adv:l` moved the customer's balance).
  "shortList.add",
  // Pharmacy (Phase 4): a count (`${id}:m${i}`), and a company return's settlement (its ledger entry
  // `${id}:l`, its replacement goods `${id}:pu:m${i}`) and that settlement's cancellation.
  "stock.count",
  "purchaseReturn.settle",
  "purchaseReturn.settleVoid",
]);

/**
 * Operations whose every effect undo takes back (stock moved by hand or between batches): a
 * discarded one needs no fresh download to put the screen right.
 */
const UNDONE_IN_FULL: ReadonlySet<string> = new Set([
  "stock.adjust",
  "stock.opening",
  "stock.count",
  "batch.transfer",
]);

export function undoneInFull(op: Pick<OutboxOp, "type" | "payload">) {
  // An older app's adjustment is found only by its movement's name; should that have gone, a fresh
  // download still puts the product right, as it always did.
  return UNDONE_IN_FULL.has(op.type) && legacyAdjustMovementId(op) === null;
}

/** The movement of a stock adjustment from an app before 0.3.0, which sent no `id`. */
function legacyAdjustMovementId(
  op: Pick<OutboxOp, "type" | "payload">,
): string | null {
  if (op.type !== "stock.adjust") return null;
  const p = op.payload as { id?: string; movementId?: string };
  return p.id === undefined && p.movementId ? p.movementId : null;
}

export async function undoLocalEffects(
  db: StoreDB,
  op: OutboxOp,
): Promise<void> {
  if (!HAS_EFFECTS.has(op.type)) return;
  const root = op.entityId;
  const mine = (id: string) => opOwns(op, id);

  // The records this operation wrote.
  const movements = (
    await db.stockMovements.where("id").startsWith(`${root}:`).toArray()
  ).filter((m) => mine(m.id));
  // An adjustment queued by an older app (no `id`) named its movement freely: find it by that name.
  const legacy = legacyAdjustMovementId(op);
  if (legacy) {
    const m = await db.stockMovements.get(legacy);
    if (m && m.productId === root) movements.push(m);
  }
  const ledger = (
    await db.ledgerEntries.where("id").startsWith(`${root}:`).toArray()
  ).filter((l) => mine(l.id));
  // A sale cancelled together with its kept-on-account payment also wrote that payment's reversal
  // (a cancelled purchase always takes it along).
  const withPayment =
    (op.type === "sale.void" &&
      (op.payload as { voidPayment?: boolean }).voidPayment === true) ||
    (op.type === "purchase.void" &&
      ((op.payload as { paymentAmount?: number }).paymentAmount ?? 0) > 0);
  if (withPayment) {
    const reversal = await db.ledgerEntries.get(`${root}:p:vl`);
    if (reversal) ledger.push(reversal);
  }

  // What they moved, taken back.
  const stock = new Map<string, number>();
  for (const m of movements)
    stock.set(m.productId, (stock.get(m.productId) ?? 0) + m.qtyDelta);
  for (const [productId, delta] of stock) {
    const product = await db.products.get(productId);
    if (product)
      await db.products.update(productId, { stock: product.stock - delta });
  }
  const balance = new Map<string, { type: string; delta: number }>();
  for (const l of ledger) {
    const key = `${l.partyType}:${l.partyId}`;
    balance.set(key, {
      type: l.partyType,
      delta: (balance.get(key)?.delta ?? 0) + l.amountDelta,
    });
  }
  for (const [key, { type, delta }] of balance) {
    const partyId = key.slice(type.length + 1);
    const table = type === "customer" ? db.customers : db.suppliers;
    const party = await table.get(partyId);
    if (party)
      await table.update(partyId, { balance: (party.balance ?? 0) - delta });
  }
  // The batches they moved: their stock, their cost, and the costed stock their average is over.
  const batches = new Map<
    string,
    { qty: number; cost: number; costQty: number }
  >();
  for (const m of movements) {
    if (!m.batchId) continue;
    const sum = batches.get(m.batchId) ?? { qty: 0, cost: 0, costQty: 0 };
    sum.qty += m.qtyDelta;
    if (m.costDelta !== undefined) {
      sum.cost += m.costDelta;
      sum.costQty += m.qtyDelta;
    }
    batches.set(m.batchId, sum);
  }
  for (const [batchId, sum] of batches) {
    const batch = await db.batches.get(batchId);
    if (batch)
      await db.batches.update(batchId, {
        qty: batch.qty - sum.qty,
        costTotal: batch.costTotal - sum.cost,
        costQty: batch.costQty - sum.costQty,
      });
  }
  await db.stockMovements.bulkDelete(movements.map((m) => m.id));
  await db.ledgerEntries.bulkDelete(ledger.map((l) => l.id));
  // A batch this operation made on this device, that the server never had and nothing else uses,
  // goes too (a refused purchase must not leave an empty batch behind).
  for (const batchId of batches.keys()) {
    const batch = await db.batches.get(batchId);
    if (
      batch &&
      batch.syncSeq === undefined &&
      batch.qty === 0 &&
      batch.costTotal === 0 &&
      batch.costQty === 0 &&
      (await db.stockMovements.where("batchId").equals(batchId).count()) === 0
    )
      await db.batches.delete(batchId);
  }
  // A merge that did not happen: the batch it emptied is itself again.
  if (op.type === "batch.merge") {
    const p = op.payload as { fromBatchId: string; toBatchId: string };
    const from = await db.batches.get(p.fromBatchId);
    if (from?.status === "merged" && from.mergedInto === p.toBatchId)
      await db.batches.update(from.id, { status: "active", mergedInto: null });
  }

  // A rebase that did not happen: the old product is itself again (it was active to be rebased).
  if (op.type === "product.rebase") {
    const p = op.payload as { fromId: string; newProduct: { id: string } };
    const old = await db.products.get(p.fromId);
    if (old && old.replacedBy === p.newProduct.id)
      await db.products.update(old.id, { replacedBy: null, isActive: true });
  }

  // The lines and records that belong to the operation's own document.
  if (op.type === "sale.create") {
    await db.saleItems.where("saleId").equals(root).delete();
    await db.payments.delete(`${root}:p`); // the extra kept on the account
    await db.rxRecords.delete(rxRecordId(root)); // the prescription it captured
  }
  if (op.type === "purchase.create") {
    await db.purchaseItems.where("purchaseId").equals(root).delete();
    await db.payments.delete(`${root}:p`);
  }
  // A settlement that did not happen: no replacement goods were received.
  if (op.type === "purchaseReturn.settle") {
    const purchaseId = settlementIds.purchase(root);
    await db.purchaseItems.where("purchaseId").equals(purchaseId).delete();
    await db.purchases.delete(purchaseId);
  }
  if (op.type === "payment.collect" || op.type === "payment.pay")
    await db.payments.delete(root);
  // A short-list row that was not added: its advance was not paid either.
  if (op.type === "shortList.add")
    await db.payments.delete(shortListAdvanceId(root));

  // A cancelled payment that was not cancelled after all: the payment is active again.
  if (op.type === "payment.void") {
    const payment = await db.payments.get(root);
    if (payment?.status === "voided")
      await db.payments.update(root, {
        status: "active",
        voidReason: undefined,
        voidedAt: undefined,
        voidedBy: undefined,
      });
  }

  // A cancelled return or purchase that was not cancelled after all.
  if (op.type === "return.void") {
    const ret = await db.returns.get(root);
    if (ret?.status === "voided")
      await db.returns.update(root, {
        status: "active",
        voidedAt: undefined,
        voidReason: undefined,
        voidedBy: undefined,
      });
  }
  // A settlement that was not cancelled after all: it stands, and so do its replacement goods.
  if (op.type === "purchaseReturn.settleVoid") {
    const active = {
      status: "active" as const,
      voidedAt: undefined,
      voidReason: undefined,
      voidedBy: undefined,
    };
    if ((await db.returns.get(root))?.status === "voided")
      await db.returns.update(root, active);
    const purchaseId = settlementIds.purchase(root);
    if ((await db.purchases.get(purchaseId))?.status === "voided")
      await db.purchases.update(purchaseId, active);
  }
  if (op.type === "purchase.void") {
    const purchase = await db.purchases.get(root);
    if (purchase?.status === "voided")
      await db.purchases.update(root, {
        status: "active",
        voidedAt: undefined,
        voidReason: undefined,
        voidedBy: undefined,
      });
    if (withPayment) {
      const payment = await db.payments.get(`${root}:p`);
      if (payment?.status === "voided")
        await db.payments.update(payment.id, {
          status: "active",
          voidReason: undefined,
          voidedAt: undefined,
          voidedBy: undefined,
        });
    }
  }

  // A cancellation that did not happen: the sale is as it was.
  if (op.type === "sale.void") {
    if (withPayment) {
      const payment = await db.payments.get(`${root}:p`);
      if (payment?.status === "voided")
        await db.payments.update(payment.id, {
          status: "active",
          voidReason: undefined,
          voidedAt: undefined,
          voidedBy: undefined,
        });
    }
    // Its prescription is held again.
    const rx = await db.rxRecords.get(rxRecordId(root));
    if (rx?.voided) await db.rxRecords.update(rx.id, { voided: undefined });
    const sale = await db.sales.get(root);
    if (sale?.status === "voided")
      await db.sales.update(root, {
        status: "active",
        voidedAt: undefined,
        voidReason: undefined,
        voidedBy: undefined,
      });
  }
}

/**
 * The records an operation created on this device besides its own (`op.entityId` in
 * `op.collection`, which the caller already removes for a create): a medicine's pharmacy record,
 * the product a quick-add or a rebase made. When the server refuses or the person discards the
 * operation, those the server did not send back are removed too.
 */
export function createdRecords(
  op: Pick<OutboxOp, "type" | "payload">,
): Array<{ collection: "products" | "pharmacyProducts"; id: string }> {
  const p = op.payload as Record<string, unknown>;
  switch (op.type) {
    case "medicine.create": {
      const id = (p.product as { id: string }).id;
      return [
        { collection: "products", id },
        { collection: "pharmacyProducts", id: pharmacyProductId(id) },
      ];
    }
    case "medicine.quickAdd": {
      const id = p.id as string;
      return [
        { collection: "products", id },
        { collection: "pharmacyProducts", id: pharmacyProductId(id) },
      ];
    }
    case "medicine.update":
      // A product linked to the catalog by this edit: its new pharmacy record.
      return p.pharmacy && (p.phBaseVersion ?? 0) === 0
        ? [
            {
              collection: "pharmacyProducts",
              id: pharmacyProductId(p.id as string),
            },
          ]
        : [];
    case "product.rebase": {
      const id = (p.newProduct as { id: string }).id;
      return [
        { collection: "products", id },
        ...(p.pharmacy
          ? [
              {
                collection: "pharmacyProducts" as const,
                id: pharmacyProductId(id),
              },
            ]
          : []),
      ];
    }
    default:
      return [];
  }
}

/** Removes what {@link createdRecords} lists, except the records the server sent back (`kept`). */
export async function removeCreatedRecords(
  db: StoreDB,
  op: Pick<OutboxOp, "type" | "payload">,
  kept: ReadonlySet<string>,
): Promise<void> {
  for (const { collection, id } of createdRecords(op))
    if (!kept.has(`${collection}/${id}`)) await db.table(collection).delete(id);
}
